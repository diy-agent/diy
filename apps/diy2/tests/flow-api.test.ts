// flow-api.test.ts —— FlowService 的命令面带（2026-12-05）。
//
// 为什么不用真 bot：这些命令的契约是「状态怎么变」，不是「模型会不会写脚本」。
// 用 fake 的 sayAsBot 记录「有没有发指令、发给谁」，比跑一次真模型快 100 倍、也稳。
//
// 分层说明：这里测的是 **application service**（flow.*）；RoomActor 那层
// 「workflow meta 传到 bot 产出」由 entity-runtime 的 workflow-meta.test.ts 单独测。

import { describe, expect, it } from 'vitest';

import { openStore } from '@diy-agent/entity-runtime';

import { createFlowHost, type FlowHost } from '../server/flow';

interface Sent {
    botId: string;
    text: string;
    stepRunId?: string;
}

/** 一个只有内存库的 flow 宿主：sayAsBot 只记账，不真跑 */
function makeFlow(): {
    flow: FlowHost;
    sent: Sent[];
    said: string[];
    store: ReturnType<typeof openStore>;
} {
    const store = openStore(':memory:');
    store.upsertBotProfile({
        id: 'profile-task',
        type: 'task',
        name: '任务助手',
        color: '#a1a1aa',
        instructions: '',
        modelKey: null,
        reasoningEffort: null,
        createdAt: 1,
        updatedAt: 1,
    });
    // 一个项目（2026-12-05：项目也能起工作流，列表按归属查）
    store.saveProject({ id: 'proj:1', name: '项目', workspace: '/tmp' });
    store.saveTask({
        id: 'task:1',
        title: '任务',
        summary: '',
        body: '',
        projectId: null,
        workspace: '/tmp',
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    const sent: Sent[] = [];
    /** 人说过的话（`sayHuman`）：断言「启动时那句话真的落到任务对话里」 */
    const said: string[] = [];
    const flow = createFlowHost({
        store,
        actorOf: () => ({
            spec: { id: 'r', type: 'workflow', data: {}, members: [] },
            member: () => undefined,
            say: async () => undefined,
            update: () => undefined,
            cancel: () => undefined,
            busy: () => false,
        }) as never,
        newEntityId: () => `e${String(Date.now())}`,
        sayAsBot: async (_roomId, botId, text, meta) => {
            sent.push({ botId, text, ...(meta?.stepRunId === undefined ? {} : { stepRunId: meta.stepRunId }) });
        },
        saySystem: async () => undefined,
        sayHuman: async (_roomId, text) => {
            said.push(text);
        },
        updateRoomData: () => undefined,
        refreshRoom: () => undefined,
        isRoomBusy: () => false,
        cancelTurn: () => undefined,
    });
    return { flow, sent, said, store };
}

const START = {
    taskId: 'task:1',
    title: '测试流程',
    templateId: 'dev-review',
    doc: '要做什么',
    acceptance: ['能跑', '输出正确'],
};

describe('flow 命令面', () => {
    it('start：把 speech 落到任务对话（「为什么起这个工作流」要留痕）', async () => {
        const { flow, said } = makeFlow();
        // 2026-12-05 用户报：从任务页起的 run，任务对话里看不到那句需求 ——
        // 因为 app.ts 的 workflow.start 只把 doc 透下去，speech 丢了。
        await flow.start({ ...START, speech: '/workflow/dev-review 加个负载检查' });
        expect(said).toEqual(['/workflow/dev-review 加个负载检查']);
    });

    it('start：没有 speech 就不说话（别凭空造一句用户发言）', async () => {
        const { flow, said } = makeFlow();
        await flow.start(START);
        expect(said).toEqual([]);
    });

    it('start：一个 run + 模板阶段 + 发出第一条指令', async () => {
        const { flow, sent } = makeFlow();
        const { runId } = await flow.start(START);
        const snap = flow.status(runId)!;
        expect(snap.status).toBe('running');
        expect(snap.currentStage).toBe('dev');
        expect(snap.stages.map((s) => s.name)).toEqual(['实现', '评审', '验证', '结束']);
        expect(snap.stages[0]?.state).toBe('current');
        expect(sent).toHaveLength(1);
        expect(sent[0]?.botId).toContain(':dev');
    });

    it('人阶段（验证）不启动 bot，run 停在 pending(human_stage)', async () => {
        const { flow, sent } = makeFlow();
        const { runId } = await flow.start(START);
        // 直接把 run 挪到验证阶段（模拟前两步都通过）
        const run = flow.status(runId)!;
        await flow.report({
            roomId: run.roomId!,
            botId: 'bot:dev',
            verdict: 'pass',
            reason: '做完了',
        });
        await flow.report({ roomId: run.roomId!, botId: 'bot:review', verdict: 'pass', reason: '审过' });
        const snap = flow.status(runId)!;
        expect(snap.currentStage).toBe('verify');
        expect(snap.status).toBe('pending');
        expect(snap.reason).toBe('human_stage');
        // dev + review 各一条：dev 通过后 afterPass → moveTo(review) → tick 发了 review 的指令
        expect(sent.length).toBe(2);
    });

    it('bot 打回：回到上一个 bot 阶段并计轮次', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: 'ok' });
        await flow.report({ roomId, botId: 'bot:review', verdict: 'reject', reason: '不达标' });
        const snap = flow.status(runId)!;
        expect(snap.currentStage).toBe('dev');
        expect(snap.round).toBe(1);
    });

    it('back：作废目标及之后的执行记录（否则 tick 会立刻推回去）', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: 'ok' });
        await flow.report({ roomId, botId: 'bot:review', verdict: 'pass', reason: 'ok' });
        await flow.back(runId, 'dev', '重做');
        const snap = flow.status(runId)!;
        expect(snap.currentStage).toBe('dev');
        expect(snap.stepRuns.filter((s) => s.status === 'passed')).toHaveLength(0);
        expect(snap.stepRuns.some((s) => s.status === 'cancelled')).toBe(true);
    });

    it('back 只能回到之前的阶段', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await expect(flow.back(runId, 'verify')).rejects.toThrow('只能退回');
    });

    it('pause 真停：run=pending(manual)；激活重新发指令', async () => {
        const { flow, sent } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.pause(runId);
        let snap = flow.status(runId)!;
        expect(snap.status).toBe('pending');
        expect(snap.reason).toBe('manual');
        expect(snap.stepRuns.every((s) => s.status !== 'running')).toBe(true);
        await flow.retry(runId);   // 激活 = 唯一的恢复动作
        snap = flow.status(runId)!;
        expect(snap.status).toBe('running');
        expect(sent.length).toBeGreaterThanOrEqual(2);
    });

    it('干预中没有「激活/继续」——人直接和当前节点 bot 对话（2026-12-05 用户定）', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.pause(runId);
        const snap = flow.status(runId)!;
        expect(snap.actions).not.toContain('retry');
        expect(snap.actions).not.toContain('resume');
        // 被打断的记录是 cancelled，不是 failed
        expect(snap.stepRuns.every((step) => step.status !== 'failed')).toBe(true);
    });

    it('真失败才给「重试」', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        const steps = store.listFlowStepRuns(runId);
        store.saveFlowStepRun({ ...steps[steps.length - 1]!, status: 'failed' });
        store.saveFlowRun({ ...run, status: 'pending', reason: 'failed' });
        expect(flow.status(runId)!.actions).toContain('retry');
    });

    it('retry 复用 queued 记录并重新发指令（不再留两条）', async () => {
        const { flow, sent, store } = makeFlow();
        const { runId } = await flow.start(START);
        // 造一次「真失败」：pause 现在标的是 cancelled（人接管），retry 只认 failed
        const run = store.flowRunOf(runId)!;
        const steps = store.listFlowStepRuns(runId);
        store.saveFlowStepRun({ ...steps[steps.length - 1]!, status: 'failed' });
        store.saveFlowRun({ ...run, status: 'pending', reason: 'failed' });
        const before = flow.status(runId)!.stepRuns.length;
        await flow.retry(runId);
        const snap = flow.status(runId)!;
        expect(snap.status).toBe('running');
        // 复用同一条记录（不变多），且它是 running
        expect(snap.stepRuns.filter((s) => s.stage === 'dev' && s.status === 'running')).toHaveLength(1);
        expect(snap.stepRuns.length).toBe(before);
        expect(sent[sent.length - 1]?.stepRunId).toBeTruthy();
    });

    it('手动挡：bot 交结论也不推进，停在 pending(manual)（2026-12-05 实测踩到）', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.setGear(runId, 'manual');
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: '做完了' });
        const snap = flow.status(runId)!;
        expect(snap.currentStage).toBe('dev');   // 没有进评审
        expect(snap.status).toBe('pending');
        expect(snap.reason).toBe('manual');
        // 结论仍然记下来了
        expect(snap.stepRuns.some((step) => step.status === 'passed')).toBe(true);
    });

    it('advance 走过最后一段 = completed', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: 'ok' });
        await flow.report({ roomId, botId: 'bot:review', verdict: 'pass', reason: 'ok' });
        await flow.advance(runId); // verify → （最后一段）completed
        const snap = flow.status(runId)!;
        expect(snap.status).toBe('completed');
        expect(snap.stages.every((s) => s.state === 'done')).toBe(true);
    });

    it('cancel：终态，之后 tick 不再启动', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.cancel(runId);
        expect(flow.status(runId)!.status).toBe('cancelled');
    });

    it('终态没有任何动作：已取消的 run 上不该再出现重试 / 取消（2026-12-05 实测踩到）', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.cancel(runId);
        const snap = flow.status(runId)!;
        expect(snap.status).toBe('cancelled');
        expect(snap.actions).toEqual([]);
        expect(snap.stuck).toBeUndefined();
    });

    it('终态之后命令一律无效（cancel / advance / retry 都不改状态）', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.cancel(runId);
        await flow.advance(runId);
        await flow.retry(runId);
        await flow.cancel(runId);
        expect(flow.status(runId)!.status).toBe('cancelled');
        expect(flow.status(runId)!.stepRuns.every((step) => step.status !== 'running')).toBe(true);
    });

    it('文档与验收项：setDoc / toggle / add / export', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        flow.setDoc(runId, '新文档');
        const itemId = flow.status(runId)!.acceptance[0]!.id;
        flow.toggleAcceptance(runId, itemId, 'humanDone');
        flow.addAcceptance(runId, '第三条');
        const snap = flow.status(runId)!;
        expect(snap.doc).toBe('新文档');
        expect(snap.acceptance[0]?.humanDone).toBe(true);
        expect(snap.acceptance).toHaveLength(3);
        expect(flow.exportDoc(runId)).toContain('## 验收项');
    });
});

describe('归属：项目也能起工作流，且两边都找得到（2026-12-05 用户报「没有落点」）', () => {
    // 病根：`flow.start` 早先写的是 `ownerType = input.owner?.type ?? 'task'`，
    // 而项目页调用时只把**项目 id** 塞进 taskId、不传 owner —— 于是落库成
    // 「owner_type='task' + owner_id=项目 id」。任务页按 task_id 查（tasks 里没这个 id）、
    // 项目页只认 owner_type='project'，两边都不认，这条 run 在界面上没有任何入口。
    it('不传 owner 时按实体的实际类型推导：项目 id → owner_type=project', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start({ ...START, taskId: 'proj:1' });
        const run = store.flowRunOf(runId)!;
        expect(run.ownerType).toBe('project');
        expect(run.ownerId).toBe('proj:1');
    });

    it('任务 id 仍然推成 task（不能为了项目把它反过来弄坏）', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start(START);
        expect(store.flowRunOf(runId)!.ownerType).toBe('task');
    });

    it('项目页的 list 查得到自己发起的 run', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start({ ...START, taskId: 'proj:1' });
        expect(flow.list('proj:1').map((run) => run.runId)).toEqual([runId]);
        // 而且不会串到任务那边去
        expect(flow.list('task:1').map((run) => run.runId)).not.toContain(runId);
    });

    it('历史脏数据（owner_type=task 但 owner_id 是项目）也要能列出来', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start({ ...START, taskId: 'proj:1' });
        // 手工把它改成 2026-12-05 之前那种写法
        const run = store.flowRunOf(runId)!;
        store.saveFlowRun({ ...run, ownerType: 'task' });
        // 项目页仍然看得到 —— 否则用户「以前跑的那条」永远找不回来
        expect(flow.list('proj:1').map((item) => item.runId)).toEqual([runId]);
    });
});
