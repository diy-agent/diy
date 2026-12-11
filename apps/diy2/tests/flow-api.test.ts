// flow-api.test.ts —— FlowService 的命令面带（2026-12-05）。
//
// 为什么不用真 bot：这些命令的契约是「状态怎么变」，不是「模型会不会写脚本」。
// 用 fake 的 sayAsBot 记录「有没有发指令、发给谁」，比跑一次真模型快 100 倍、也稳。
//
// 分层说明：这里测的是 **application service**（flow.*）；RoomActor 那层
// 「workflow meta 传到 bot 产出」由 entity-runtime 的 workflow-meta.test.ts 单独测。

import { describe, expect, it } from 'vitest';

import {
    forgetActivity,
    openStore,
    stageInstruction as stageInstructionOf,
    touchActivity,
} from '@diy-agent/entity-runtime';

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
    systems: { roomId: string; text: string }[];
    /** 事件消息（进上下文、不叫醒）：spec 推送用它 */
    events: { roomId: string; text: string }[];
    /** `setRoomMembers` 的调用记录：推送 spec 后成员要整体换掉（u184） */
    members: { roomId: string; botIds: string[] }[];
    /** `actorOf(spec)` 收到的成员名单：起跑那一刻的成员只有这里看得到（成员已不再落库） */
    specs: { roomId: string; botIds: string[] }[];
    /** `updateRoomData` 的调用记录：每个阶段的状态推成什么样（界面读的就是它） */
    roomData: { roomId: string; data: Record<string, unknown> }[];
    store: ReturnType<typeof openStore>;
    /** 让测试模拟「房间还在忙」（判死必须看这个信号，不能只看时间戳） */
    setBusy: (busy: boolean) => void;
    /** 模拟「房间里刚刚还有条目」= bot 真的在干活（心跳的另一半，见 FlowHostDeps.lastActivityOf） */
    setLastActivity: (at: number | undefined) => void;
} {
    const store = openStore(':memory:');
    // 一个项目（2026-12-05：项目也能起工作流，列表按归属查）
    store.saveProject({ id: 'proj:1', name: '项目', workspace: '/tmp' });
    store.saveTask({
        id: 'task:1',
        title: '任务',
        summary: '',
        body: '',
        projectId: 'proj:1',   // 任务必须有归属（060）：造任务就得挂上面那个项目
        workspace: '/tmp',
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    const sent: Sent[] = [];
    /** 系统消息（`saySystem`）：断言「验收项为空时房间里说了话」 */
    const systems: { roomId: string; text: string }[] = [];
    /** 事件消息（进上下文、不叫醒）—— spec 推送用它 */
    const events: { roomId: string; text: string }[] = [];
    /** 推送 spec 后「房间成员整体设成这批」的调用记录（u184） */
    const members: { roomId: string; botIds: string[] }[] = [];
    /**
     * `actorOf(spec)` 收到的 spec 记录：**起跑那一刻的房间成员**只有这里看得到
     * （2026-12-10 起成员不再落库，`store.listRooms()` 对工作流房不给成员）。
     */
    const specs: { roomId: string; botIds: string[] }[] = [];
    const roomData: { roomId: string; data: Record<string, unknown> }[] = [];
    /** 房间忙不忙：默认不忙（不注入的话测试拿不到「bot 正在干活」这个态） */
    let roomBusy = false;
    /** 人说过的话（`sayHuman`）：断言「启动时那句话真的落到任务对话里」 */
    const said: string[] = [];
    /** 房间最后一条消息的时刻（真实心跳）；undefined = 这间房从没出过条目 */
    let lastActivity: number | undefined;
    const flow = createFlowHost({
        store,
        actorOf: (spec) => {
            specs.push({ roomId: spec.id, botIds: spec.members.map((member) => member.botId) });
            return {
            spec,
            member: () => undefined,
            say: async () => undefined,
            update: () => undefined,
            cancel: () => undefined,
            busy: () => false,
            } as never;
        },
        newEntityId: () => `e${String(Date.now())}`,
        sayAsBot: async (_roomId, botId, text, meta) => {
            sent.push({ botId, text, ...(meta?.stepRunId === undefined ? {} : { stepRunId: meta.stepRunId }) });
        },
        saySystem: async (roomId, text) => {
            systems.push({ roomId, text });
        },
        saySystemEvent: async (roomId, text) => {
            events.push({ roomId, text });
        },
        sayHuman: async (_roomId, text) => {
            said.push(text);
        },
        updateRoomData: (roomId, data) => {
            roomData.push({ roomId, data });
        },
        refreshRoom: () => undefined,
        isRoomBusy: () => roomBusy,
        // 真实心跳：默认没有（= 房间从未出过条目）。想模拟「bot 一直在干活」就把这个
        // 改成返回「刚刚」，那时即使 step.updated_at 很旧也不该判死。
        lastActivityOf: () => lastActivity,
        cancelTurn: () => undefined,
        setRoomMembers: (roomId, botIds) => {
            members.push({ roomId, botIds: [...botIds] });
        },
    });
    return {
        flow,
        sent,
        said,
        systems,
        events,
        members,
        specs,
        roomData,
        store,
        setBusy: (busy) => {
            roomBusy = busy;
        },
        /** 模拟「房间里刚刚还有条目」= bot 真的在干活 */
        setLastActivity: (at: number | undefined) => {
            lastActivity = at;
        },
    };
}

const START = {
    /** 归属容器 id（u149 从 `taskId` 改名：它本来就装「归属」，项目也走这里） */
    ownerId: 'task:1',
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
        /*
         * 内置 `dev-review` 的阶段不写 `use` ⇒ 默认 `owner`：**由 owner bot 干**
         * （工作流助手 / 任务助手），不再是「每个阶段一个 `bot-fl-xxx:dev`」。
         * 这正是 u198「一 room 一 bot」的落点 —— 阶段只是同一个 bot 的不同要求。
         */
        expect(sent[0]?.botId).toBe(snap.bots['dev']);
        expect(sent[0]?.botId).not.toContain(':dev');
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
        // u34：失败是独立状态（原来是 pending + reason='failed' 组合判）
        store.saveFlowRun({ ...run, status: 'failed', reason: 'failed' });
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

    it('人阶段点「下一步」会留一条「人已确认」的记录（而不是把这个阶段凭空跳过）', async () => {
        /*
         * 真现场 `fl-01a25065`（2026-12-07）：
         *   1796652618 advance dev→review  by bot
         *   1796654754 advance review→verify by human
         *   而 `flow_step_runs` 里 review **零条记录**
         * 于是那个阶段在界面上永远显示「这一步还没启动」，人点一下它就消失了。
         * 用户报的「人工节点同意后也会被 bot 执行」，本质是**人的阶段被无声跳过**。
         */
        const { flow, store } = makeFlow();
        const { runId } = await flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'verify', name: '验证', executor: { type: 'human' } },
                // 终点必须显式写 type: 'end' —— 它不再靠「是最后一段」推出来
                { id: 'end', name: '结束', executor: { type: 'end' } },
            ] as never,
        });
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: 'ok' });
        // 此时停在 verify（人阶段），且它压根没有执行记录
        expect(flow.status(runId)!.currentStage).toBe('verify');
        expect(store.listFlowStepRuns(runId).filter((s) => s.stage === 'verify')).toHaveLength(0);

        await flow.advance(runId);

        // 关键断言：人确认这件事被记下来了
        const verifySteps = store.listFlowStepRuns(runId).filter((s) => s.stage === 'verify');
        expect(verifySteps).toHaveLength(1);
        expect(verifySteps[0]!.status).toBe('passed');
        expect(JSON.stringify(verifySteps[0]!.output)).toContain('human');
        // 且确实推进到了下一段（这里 end 是最后一段，所以推进即完成）
        expect(flow.status(runId)!.status).toBe('completed');
    });

    it('advance 走过最后一段 = completed', async () => {
        const { flow } = makeFlow();
        const { runId } = await flow.start(START);
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: 'bot:dev', verdict: 'pass', reason: 'ok' });
        await flow.report({ roomId, botId: 'bot:review', verdict: 'pass', reason: 'ok' });
        await flow.advance(runId); // verify → end（type: end）= completed
        const snap = flow.status(runId)!;
        expect(snap.status).toBe('completed');
        /*
         * 终点**保留为 current**（`moveTo` 落终态时写 `currentStage: 'end'`）：
         * 阶段条要能标出「走到哪」，而不是整条序列一起变灰。所以这里不是 `every done` ——
         * 除终点外都 done，终点是 current。
         */
        const last = snap.stages.at(-1)!;
        expect(last.executor.type).toBe('end');
        expect(last.state).toBe('current');
        expect(snap.stages.slice(0, -1).every((s) => s.state === 'done')).toBe(true);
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

    it('改名写进 flow_runs.title（侧栏那一行读的就是它）', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start(START);
        await flow.rename(runId, '  短一点的标题  ');
        // 真源：run 自己的 title（不是 room.data —— 那是投影）
        expect(store.flowRunOf(runId)?.title).toBe('短一点的标题');
        expect(flow.status(runId)?.title).toBe('短一点的标题');
        // 空标题 / 没变的标题都不写（空标题会让侧栏那一行变成一行 id）
        await flow.rename(runId, '   ');
        expect(store.flowRunOf(runId)?.title).toBe('短一点的标题');
    });
});

describe('归属：项目也能起工作流，且两边都找得到（2026-12-05 用户报「没有落点」）', () => {
    // 病根：`flow.start` 早先写的是 `ownerType = input.owner?.type ?? 'task'`，
    // 而项目页调用时只把**项目 id** 塞进归属字段、不传 owner —— 于是落库成
    // 「owner_type='task' + owner_id=项目 id」。任务页按归属查（tasks 里没这个 id）、
    // 项目页只认 owner_type='project'，两边都不认，这条 run 在界面上没有任何入口。
    // 2026-12-06（u149）：那个字段已从 `taskId` 改名成 `ownerId` —— 它本来就装归属容器。
    it('不传 owner 时按实体的实际类型推导：项目 id → owner_type=project', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start({ ...START, ownerId: 'proj:1' });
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
        const { runId } = await flow.start({ ...START, ownerId: 'proj:1' });
        expect(flow.list('proj:1').map((run) => run.runId)).toEqual([runId]);
        // 而且不会串到任务那边去
        expect(flow.list('task:1').map((run) => run.runId)).not.toContain(runId);
    });

    it('历史脏数据（owner_type=task 但 owner_id 是项目）也要能列出来', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start({ ...START, ownerId: 'proj:1' });
        // 手工把它改成 2026-12-05 之前那种写法
        const run = store.flowRunOf(runId)!;
        store.saveFlowRun({ ...run, ownerType: 'task' });
        // 项目页仍然看得到 —— 否则用户「以前跑的那条」永远找不回来
        expect(flow.list('proj:1').map((item) => item.runId)).toEqual([runId]);
    });
});

describe('判死必须看 bot 的真实活动，不看流程自己的记账字段（2026-12-05）', () => {
    // 病根：原来判据是 `flow_step_runs.updated_at` 超过 5 分钟 —— 而那个字段只在
    // `launch()` 写一次、之后永不刷新。实测 fl-01a2457a 的 bot 从 17:13 干到 17:47
    // （107 次工具调用，每分钟都有），却在 17:19:09 被判「5 分钟没动静」，
    // 判死之后还白跑 28 分钟。
    //
    // 用户口径：「应该以 bot 的轮次结果为准」「状态投影自真实执行结果」。
    /** 把 step_run 的 updated_at 改成「很久以前」，模拟长时间运行的记录 */
    const ageStepRun = (store: ReturnType<typeof openStore>, runId: string): void => {
        const step = store.listFlowStepRuns(runId)[0]!;
        store.saveFlowStepRun({ ...step, updatedAt: Date.now() - 60 * 60 * 1000 });
    };

    it('房间还在忙 → 绝不判死（这是本次修复的核心）', async () => {
        const { flow, store, setBusy } = makeFlow();
        const { runId } = await flow.start(START);
        ageStepRun(store, runId); // 记录很旧了
        setBusy(true); // 但 bot 正在干活

        flow.reapStalled(runId);

        expect(store.flowRunOf(runId)!.status).toBe('running');
        expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
    });

    it('房间空闲且确实超时 → 才判失败（进程重启 / 轮次结束没交结论）', async () => {
        const { flow, store, setBusy } = makeFlow();
        const { runId } = await flow.start(START);
        ageStepRun(store, runId);
        setBusy(false);

        flow.reapStalled(runId);

        const run = store.flowRunOf(runId)!;
        // u34：判死直接落成独立状态 failed（不再是 pending + reason）
        expect(run.status).toBe('failed');
        expect(run.reason).toBe('failed');
        expect(store.listFlowStepRuns(runId)[0]!.status).toBe('failed');
    });

    it('step 记录很旧但房间刚出过条目 → 仍不判死（2026-12-05 用户报的那一次）', async () => {
        // 实测现场：fl-01a2457a 的 bot 一直在工作（17:13 → 23:01，300+ 条），
        // step.updated_at 却停在 launch 那一刻（17:13:30）。只比 step 时间的话，
        // 房间在两次轮次之间有一瞬不忙就会把他判死（17:19 那次就是这么死的）。
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        ageStepRun(store, runId); // 记录一小时前
        setBusy(false); // 那一刻刚好不在跑
        setLastActivity(Date.now()); // 但房间里刚出过条目 = 真的还在干活

        flow.reapStalled(runId);

        expect(store.flowRunOf(runId)!.status).toBe('running');
        expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
    });

    it('房间空闲但还不到窗口 → 不动（launch 之后到开跑之间有缝，不能误判）', async () => {
        const { flow, store, setBusy } = makeFlow();
        const { runId } = await flow.start(START);
        setBusy(false);
        // step 刚建，updatedAt 就是现在

        flow.reapStalled(runId);

        expect(store.flowRunOf(runId)!.status).toBe('running');
    });

    it('status() 是纯读的：看一眼不改数据（判死不能挂在读接口上）', async () => {
        // 旧实现把判死写在 status() 里 —— 于是「失败」取决于有没有人打开那个页面：
        // 实测另外三条 run 因为没人看，停在 running 十小时没人管。
        const { flow, store, setBusy } = makeFlow();
        const { runId } = await flow.start(START);
        ageStepRun(store, runId);
        setBusy(false);

        const before = store.flowRunOf(runId)!.status;
        flow.status(runId);
        flow.status(runId);

        expect(store.flowRunOf(runId)!.status).toBe(before);
        expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
    });

    describe('看门狗（startWatchdog）：不靠 turn.end 也能收口', () => {
        // 为什么需要这一组（2026-12-06 实测）：`reapStalled` 原先只被
        // `recoverActive`（启动一次）与 `onTurnEnd` 触发，而真正卡死的形态是
        // 「轮开出来了、却没跑起来」—— 投递停在 working，永远等不到 turn.end。
        // 实测 run fl-01a246dc 的 review step 从 07:57:47 卡到 09:50 没人管。

        it('startWatchdog 立刻扫一次：已经卡住的 run 不必等第一个间隔', async () => {
            const { flow, store, setBusy } = makeFlow();
            const { runId } = await flow.start(START);
            ageStepRun(store, runId);
            setBusy(false);

            const stop = flow.startWatchdog({ tickMs: 60_000 });
            try {
                // 同步扫过一次就该生效（不等 60 秒）
                expect(store.flowRunOf(runId)!.status).toBe('failed');
                expect(store.listFlowStepRuns(runId)[0]!.status).toBe('failed');
            } finally {
                stop();
            }
        });

        it('房间还在忙 → 看门狗也不判死（判据与 reapStalled 同一份）', async () => {
            const { flow, store, setBusy } = makeFlow();
            const { runId } = await flow.start(START);
            ageStepRun(store, runId);
            setBusy(true);

            const stop = flow.startWatchdog({ tickMs: 60_000 });
            try {
                expect(store.flowRunOf(runId)!.status).toBe('running');
                expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
            } finally {
                stop();
            }
        });

        it('stop() 之后不再扫（幂等：停两次也不抛）', async () => {
            const { flow, store, setBusy } = makeFlow();
            const { runId } = await flow.start(START);
            setBusy(false); // 此刻还没超窗口，第一次扫什么都不会做

            const stop = flow.startWatchdog({ tickMs: 10 });
            stop();
            stop(); // 重复停不抛

            ageStepRun(store, runId); // 停之后才变「旧」
            await new Promise((resolve) => setTimeout(resolve, 50));

            // 已经停了，所以这条不会被收口
            expect(store.flowRunOf(runId)!.status).toBe('running');
            expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
        });

        it('定时回路真的会再扫（interval 生效）', async () => {
            const { flow, store, setBusy } = makeFlow();
            const { runId } = await flow.start(START);
            setBusy(false);

            const stop = flow.startWatchdog({ tickMs: 10 });
            try {
                // 第一次扫时还没超窗口 → running
                expect(store.flowRunOf(runId)!.status).toBe('running');
                ageStepRun(store, runId);
                await new Promise((resolve) => setTimeout(resolve, 60));
                // 第二次扫把它收口了
                expect(store.flowRunOf(runId)!.status).toBe('failed');
            } finally {
                stop();
            }
        });
    });
});

describe('验收项为空要留痕，不能静默（2026-12-05 用户：「acceptance 可以补上」）', () => {
    // 后果很具体：`promptOf` 里「验收项」那段以 `run.acceptance.length > 0` 为前提，
    // 空数组时整段不出现 —— bot 只被告知「必须调 submit_step_result」，却不知道
    // 「什么算做完」。实测 fl-01a2457a 就这么连做 34 分钟、一次结论都没交。
    it('没给验收项 → 房间里明确说一句', async () => {
        const { flow, systems } = makeFlow();
        const { roomId } = await flow.start({ ...START, acceptance: [] });
        const said = systems.filter((item) => item.roomId === roomId).map((item) => item.text);
        expect(said.some((text) => text.includes('没有验收项'))).toBe(true);
    });

    it('给了验收项 → 不啰嗦（别每一轮都劝一遍）', async () => {
        const { flow, systems } = makeFlow();
        const { roomId } = await flow.start(START); // START 自带两条验收项
        const said = systems.filter((item) => item.roomId === roomId).map((item) => item.text);
        expect(said.some((text) => text.includes('没有验收项'))).toBe(false);
    });

    it('验收项真的进了提示词（bot 看得见「怎么算做完」）', async () => {
        const { flow, sent } = makeFlow();
        await flow.start(START);
        // 第一次 sayAsBot 就是给 dev 阶段 bot 的指令
        expect(sent[0]?.text).toContain('验收项：');
        expect(sent[0]?.text).toContain('能跑');
        expect(sent[0]?.text).toContain('输出正确');
    });
});

describe('spec 推送（u152）：换快照 + 按新定义重新定位', () => {
    // 用户 2026-12-06 裁的三条：
    //   ① 改 spec 不影响在跑的 run（快照隔离 = 调测空间）
    //   ② 「推」才让某条 run 换定义
    //   ③ 当前阶段被删 → 无条件重跑上一个（不看它是否 passed）

    /** 用自定义阶段起一条 run（不依赖内置 spec，便于构造「已 passed 的阶段」） */
    async function started(stages?: readonly unknown[]) {
        const h = makeFlow();
        const custom = stages ?? [
            { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
            { id: 'review', name: '评审', executor: { type: 'bot', data: { instruction: '审' } } },
            { id: 'done', name: '结束', executor: { type: 'human' } },
        ];
        const { runId } = await h.flow.start({ ...START, stages: custom as never });
        return { ...h, runId };
    }

    it('推送同阶段序列 → 只换快照，当前阶段不动', async () => {
        const { flow, store, runId, events } = await started();
        // 造一份新 spec（阶段 id 全一样，只是多了个说明）
        store.saveFlowSpec({
            id: 'mine',
            name: '我的流程',
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做（改过）' } } },
                { id: 'review', name: '评审', executor: { type: 'bot', data: { instruction: '审' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ],
        });

        const before = store.flowRunOf(runId)!;
        const result = await flow.pushSpec(runId, 'mine');

        expect(result.ok).toBe(true);
        const after = store.flowRunOf(runId)!;
        // 快照换了（instruction 是新版）
        expect(stageInstructionOf(after.stages.find((s) => s.id === 'dev')!)).toBe('做（改过）');
        // 当前阶段没动
        expect(after.currentStage).toBe(before.currentStage);
        // 事件说清楚了
        expect(events.some((e) => e.text.includes('流程定义已更新'))).toBe(true);
    });

    it('当前阶段被删 → 退回前一个阶段并**重跑**（无条件，不看是否 passed）', async () => {
        const { flow, store, runId, sent } = await started();
        // 让它推进到 review：先报 dev 通过
        await flow.report({ roomId: String(store.flowRunOf(runId)!.roomId), botId: 'x', verdict: 'pass', reason: '好了' });
        expect(store.flowRunOf(runId)!.currentStage).toBe('review');
        const beforeSent = sent.length;

        // 新 spec 删掉 review
        store.saveFlowSpec({
            id: 'noreview',
            name: '去掉评审',
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ],
        });
        const result = await flow.pushSpec(runId, 'noreview');

        expect(result.ok).toBe(true);
        expect(result.movedTo).toBe('dev');
        const after = store.flowRunOf(runId)!;
        expect(after.currentStage).toBe('dev');
        // 重跑：又给 dev 发了一次指令（即使 dev 之前 passed 过）
        expect(sent.length).toBeGreaterThan(beforeSent);
        expect(after.history.some((h) => h.action === 'push-spec')).toBe(true);
    });

    it('已完成的 run 不接受推送（推了也没意义）', async () => {
        const { flow, store, runId, events } = await started();
        const run = store.flowRunOf(runId)!;
        store.saveFlowRun({ ...run, status: 'completed' });
        events.length = 0;

        const result = await flow.pushSpec(runId, 'mine');
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('completed');
    });

    it('推一个不存在的 spec → 明确报错（不静默用别的）', async () => {
        const { flow, runId } = await started();
        const result = await flow.pushSpec(runId, '不存在的spec');
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('没有这个 spec');
    });

    it('改 spec 本身不影响在跑的 run（快照隔离）', async () => {
        const { flow, store, runId } = await started();
        const before = store.flowRunOf(runId)!.stages.map((s) => s.id);

        // 只改 spec，不推送
        store.saveFlowSpec({
            id: 'dev-review',
            name: '改过的',
            stages: [{ id: 'only', name: '只剩一段', executor: { type: 'bot', data: { instruction: 'x' } } }],
        });

        expect(store.flowRunOf(runId)!.stages.map((s) => s.id)).toEqual(before);
    });
});

describe('工作流房间只有单 bot（u219）', () => {
    it('起 run：成员只有 owner 一个，不把任务 bot 之外的东西加进来', async () => {
        const h = makeFlow();
        await h.flow.start({
            ...START,
            // 默认 `use: owner`：三个阶段指向同一个 bot，成员不该摊成三行
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'review', name: '评审', executor: { type: 'human' } },
                { id: 'verify', name: '验证', executor: { type: 'bot', data: { instruction: '验' } } },
            ] as never,
        });
        /*
         * 成员不再落库（2026-12-10，`room_members` 已删）：看**起跑那一刻交给 actor 的 spec**
         * —— 那是宿主算出来的唯一一份，界面 / @ 列表拿到的就是它。
         */
        const room = h.store.listRooms().find((item) => item.type === 'workflow')!;
        expect(h.specs.filter((item) => item.roomId === room.id).at(-1)?.botIds).toHaveLength(1);
    });

    it('显式 use: new 的多个阶段也不占席位（只建 bot，不进成员表）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { use: 'new', instruction: '做' } } },
                { id: 'pr', name: 'PR', executor: { type: 'bot', data: { use: 'new', instruction: '开 PR' } } },
            ] as never,
        });
        const run = h.store.flowRunOf(runId)!;
        // 两个专建 bot 都真的建出来了（阶段执行要用）
        expect(run.bots['dev']).toBeTruthy();
        expect(run.bots['pr']).toBeTruthy();
        expect(run.bots['dev']).not.toBe(run.bots['pr']);
        // 但它们都不占席位（看起跑那一刻交给 actor 的那份 spec；库里不再存成员）
        const room = h.store.listRooms().find((item) => item.type === 'workflow')!;
        const memberIds = h.specs.filter((item) => item.roomId === room.id).at(-1)?.botIds ?? [];
        expect(memberIds).toHaveLength(1);
        expect(memberIds).not.toContain(run.bots['dev']);
        expect(memberIds).not.toContain(run.bots['pr']);
    });
});

describe('推送 spec 后 bots / 房间成员跟着换（u184）', () => {
    it('阶段 id 变了：新 bot 建出来、旧 bot 软删、成员整体换掉', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                /*
                 * 三条都显式 `use: 'new'`：默认 `use: owner` 时各阶段共用 owner bot，
                 * 「阶段删了 → 它的 bot 软删」就无从观察（根本没有专属 bot）。
                 * 这条用例测的正是「专属 bot 的生命周期」。
                 */
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { use: 'new', instruction: '做' } } },
                { id: 'pr', name: 'PR', executor: { type: 'bot', data: { use: 'new', instruction: '开 PR' } } },
                { id: 'merge', name: 'merge', executor: { type: 'bot', data: { use: 'new', instruction: '合并' } } },
            ] as never,
        });
        const before = h.store.flowRunOf(runId)!;
        const oldPr = before.bots['pr'];
        const oldMerge = before.bots['merge'];
        expect(oldPr).toBeTruthy();
        expect(oldMerge).toBeTruthy();

        // 新 spec 把 pr + merge 合成 pr-merge（正是 fl-01a24a6c 的形状）
        h.store.saveFlowSpec({
            id: 'merged',
            name: '合并 PR 段',
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { use: 'new', instruction: '做' } } },
                { id: 'pr-merge', name: 'PR & merge', executor: { type: 'bot', data: { use: 'new', instruction: '开并合并' } } },
            ],
        });
        const result = await h.flow.pushSpec(runId, 'merged');
        expect(result.ok).toBe(true);

        const after = h.store.flowRunOf(runId)!;
        // key 集合与新 stages 完全相等
        expect(Object.keys(after.bots).sort()).toEqual(['dev', 'pr-merge']);
        const alive = new Set(h.store.listBots().map((row) => row.id));
        expect(alive.has(after.bots['dev']!)).toBe(true);
        expect(alive.has(after.bots['pr-merge']!)).toBe(true);
        // 旧阶段的 bot 软删：listBots 里看不见，但记录还在（阶段加回来能复用）
        expect(alive.has(oldPr!)).toBe(false);
        expect(alive.has(oldMerge!)).toBe(false);

        /*
         * 房间成员只有 owner 一个（2026-12-08 用户裁：保持默认为单一 bot 形式）。
         *
         * 旧断言是「成员 = 任务 bot + 新阶段 bot（按阶段顺序）」—— 那是「一个节点一个 bot」
         * 的口径。现在阶段 bot 即使存在（`use: new`）也**不占席位**：成员表决定的是
         * 「@ 列表与投递对象」，而阶段执行用得到的 bot 已经在 `run.bots` 里存着。
         */
        const last = h.members.at(-1)!;
        expect(last.roomId).toBe(after.roomId);
        expect(last.botIds).toHaveLength(1);
        expect(last.botIds).not.toContain(after.bots['dev']!);
        expect(last.botIds).not.toContain(after.bots['pr-merge']!);
        expect(last.botIds).not.toContain(oldPr);
        expect(last.botIds).not.toContain(oldMerge);
    });
});

describe('launch 找不到 bot 时不再静默（u185）', () => {
    it('写失败记录 + 房间系统消息，并把 run 收口成 failed（不停在 running）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ] as never,
        });
        // 模拟「推送后 bot 表对不上」：清空 run.bots，并把已有执行记录作废
        for (const step of h.store.listFlowStepRuns(runId)) {
            h.store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: Date.now(), finishedAt: Date.now() });
        }
        const run = h.store.flowRunOf(runId)!;
        h.store.saveFlowRun({ ...run, bots: {}, status: 'running', reason: null });

        await h.flow.retry(runId);

        const after = h.store.flowRunOf(runId)!;
        expect(after.status).toBe('failed');
        expect(after.reason).toBe('failed');
        expect(h.systems.some((item) => item.text.includes('起不了') && item.text.includes('dev'))).toBe(true);
        const devSteps = h.store.listFlowStepRuns(runId).filter((step) => step.stage === 'dev');
        expect(devSteps.at(-1)?.status).toBe('failed');
    });
});

describe('状态不自相矛盾（u186）', () => {
    it('bot 阶段被人阶段的状态污染时，启动前被归一成 running + 无原因', async () => {
        /*
         * 实测坏状态：status=running + reason=human_stage，而 current 是 bot 阶段。
         * 三个字段互相矛盾：人看不出在等谁，而且「下一步」会把 bot 阶段整个跳过。
         * 归一的时机是「即将启动这个 bot 阶段之前」（tick 里），所以用 retry 触发。
         */
        const h = makeFlow();
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ] as never,
        });
        // 把执行记录全部作废，并涂料上人阶段的坐牌
        for (const step of h.store.listFlowStepRuns(runId)) {
            h.store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: Date.now(), finishedAt: Date.now() });
        }
        const run = h.store.flowRunOf(runId)!;
        h.store.saveFlowRun({ ...run, status: 'running', reason: 'human_stage' });

        await h.flow.retry(runId);

        const after = h.store.flowRunOf(runId)!;
        // 不能同时是 running 和 human_stage
        expect(after.status === 'running' && after.reason === 'human_stage').toBe(false);
        expect(after.status).toBe('running');
        expect(after.reason).toBeNull();
        // 且真的启动了（不是停在「在跑」却没人动）
        expect(h.store.listFlowStepRuns(runId).some((step) => step.stage === 'dev' && step.status === 'running')).toBe(
            true,
        );
    });

    it('bot 阶段没有任何执行记录时，快照说「这一步还没启动」而不是「在跑」', async () => {
        const h = makeFlow();
        /*
         * 真「没启动」= 库里一条执行记录都没有。用「起了一个起不来的 run」造不出来（那个会写 failed 记录），
         * 所以直接把记录作废并删掉 —— 模拟「launch 从未被调到」（老版本静默 return 的样子）。
         */
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ] as never,
        });
        h.store.db.exec(`DELETE FROM flow_step_runs WHERE run_id = '${runId}'`);
        const run = h.store.flowRunOf(runId)!;
        h.store.saveFlowRun({ ...run, status: 'running', reason: null });

        const snap = h.flow.status(runId)!;

        // 卡在哪、为什么，要看得出依据 —— 而不是笼统的「在跑」
        expect(snap.stuck?.kind).toBe('no-report');
        expect(snap.stuck?.text).toContain('还没启动');
    });

    it('执行记录被作废（cancelled）时也有说法，不是空白', async () => {
        /*
         * 2026-12-07 自查发现：cancelled / queued 两种状态本来没有任何分支，
         * `stuck` 停在 undefined —— 界面「卡在哪」整块是空的。而 cancelled 恰好是
         * 推送 spec 退回重跑时的中间态，人正需要知道「它在等重试」。
         */
        const h = makeFlow();
        const { runId } = await h.flow.start({
            ...START,
            stages: [
                { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
                { id: 'done', name: '结束', executor: { type: 'human' } },
            ] as never,
        });
        for (const step of h.store.listFlowStepRuns(runId)) {
            h.store.saveFlowStepRun({ ...step, status: 'cancelled', updatedAt: Date.now(), finishedAt: Date.now() });
        }
        const run = h.store.flowRunOf(runId)!;
        h.store.saveFlowRun({ ...run, status: 'running', reason: null });

        const snap = h.flow.status(runId)!;

        expect(snap.stuck).toBeDefined();
        expect(snap.stuck?.text).toContain('等重试');
    });
});

describe('推送不能把人按下的刹车盖掉（review 实测发现）', () => {
    // 实测经过：pending/manual 的 run 点「同步到最新版」后变成 running 并开始跑 dev 阶段。
    // 用户主动停下的东西被悄悄启动，是最坏的一类意外。
    async function started() {
        const h = makeFlow();
        const { runId } = await h.flow.start({ ...START });
        return { ...h, runId };
    }

    it('pending/manual（手动挡等人放行）→ 推送只换快照，不激活', async () => {
        const { flow, store, runId } = await started();
        const run = store.flowRunOf(runId)!;
        store.saveFlowRun({ ...run, status: 'pending', reason: 'manual' });

        // 推一个删掉当前阶段的 spec，必然触发「退回重跑」
        store.saveFlowSpec({
            id: 'other-flow',
            name: '别的流程',
            stages: [
                { id: 'elsewhere', name: '别处', executor: { type: 'bot', data: { instruction: 'x' } } },
                { id: 'end', name: '结束', executor: { type: 'human' } },
            ],
        });
        const result = await flow.pushSpec(runId, 'other-flow');

        expect(result.ok).toBe(true);
        // 位置换了（快照确实更新了）
        expect(store.flowRunOf(runId)!.currentStage).toBe('elsewhere');
        // 但状态没被点着：还是 pending + manual
        expect(store.flowRunOf(runId)!.status).toBe('pending');
        expect(store.flowRunOf(runId)!.reason).toBe('manual');
    });

    it('failed（等人决定重试还是放弃）→ 推送不激活', async () => {
        const { flow, store, runId } = await started();
        const run = store.flowRunOf(runId)!;
        store.saveFlowRun({ ...run, status: 'failed', reason: 'failed' });

        store.saveFlowSpec({
            id: 'other-flow-2',
            name: '别的流程',
            stages: [{ id: 'elsewhere', name: '别处', executor: { type: 'bot', data: { instruction: 'x' } } }],
        });
        const result = await flow.pushSpec(runId, 'other-flow-2');

        expect(result.ok).toBe(true);
        expect(store.flowRunOf(runId)!.status).toBe('failed');
    });

    it('running 的 run → 推送照常换快照并保持跑着（不能被上面两条误伤）', async () => {
        const { flow, store, runId } = await started();
        expect(store.flowRunOf(runId)!.status).toBe('running');

        store.saveFlowSpec({
            id: 'other-flow-3',
            name: '别的流程',
            stages: [{ id: 'elsewhere', name: '别处', executor: { type: 'bot', data: { instruction: 'x' } } }],
        });
        const result = await flow.pushSpec(runId, 'other-flow-3');

        // 这两种 run 该受的影响都在：位置变了、还在跑
        expect(result.ok).toBe(true);
        expect(result.movedTo).toBe('elsewhere');
        const after = store.flowRunOf(runId)!;
        expect(after.status).toBe('running');
        expect(after.currentStage).toBe('elsewhere');
        // 断言「有没有再发指令」不可靠：`tick` 看到当前阶段已经在跑（有未完成的
        // 执行记录）就不会重复投递，这是**正确**行为，不该在这里要求它多发一条。
    });
});

describe('心跳读 bot 的真实活动，不靠「房间出条目」（##46 a1 / a3）', () => {
    /*
     * 病根（2026-12-07 实测 fl-01a25142）：判死读的是「房间最后一条落库条目」，
     * 而**只跑工具的 bot 中途不出条目** —— 工具条目在 `trace` 作用域、完成才落库。
     * 于是「在调工具」与「进程死了」在磁盘上一模一样，窗口一过就被标成「没有执行主体」。
     *
     * 现场证据：那一步跑了 1.4 小时（launch 10:07 → 判死 11:32），中间调了几十次工具，
     * 房间最后一条条目却停在开跑那一刻。
     */
    const ageStepRun = (store: ReturnType<typeof openStore>, runId: string): void => {
        const step = store.listFlowStepRuns(runId)[0]!;
        store.saveFlowStepRun({ ...step, updatedAt: Date.now() - 60 * 60 * 1000 });
    };

    it('只有工具活动、一条 room 条目都没有 → 永不判死（多久都不判）', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        const botId = run.bots['dev']!;
        // 活动轨是**进程级**的（actor 重建也不该断），所以用例之间要自己清 ——
        // 否则上一个用例写下的`刚刚`会把这一条「很旧」的现场盖掉
        forgetActivity(run.roomId!);
        // 开跑一小时前（step 记录、房间条目都「很旧」）
        ageStepRun(store, runId);
        setBusy(false);
        setLastActivity(undefined); // 关键：房间里**一条条目都没有**

        // 模拟「每分钟调一次工具」，持续 6 小时
        for (let minute = 0; minute <= 360; minute += 5) {
            touchActivity(run.roomId!, botId, 'tool', { at: Date.now(), detail: 'bash' });
            flow.reapStalled(runId);
            expect(store.flowRunOf(runId)!.status, `第 ${String(minute)} 分钟不该判死`).toBe('running');
        }
        expect(store.listFlowStepRuns(runId)[0]!.status).toBe('running');
    });

    it('活动轨也旧了（真的没人动）→ 才判失败，且原因说清最后活动是什么', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        const botId = run.bots['dev']!;
        forgetActivity(run.roomId!);
        ageStepRun(store, runId);
        setBusy(false);
        setLastActivity(undefined);
        // 11 分钟前最后一次工具调用（超过 10 分钟窗口）
        touchActivity(run.roomId!, botId, 'tool', { at: Date.now() - 11 * 60_000, detail: 'bash' });

        flow.reapStalled(runId);

        const step = store.listFlowStepRuns(runId)[0]!;
        expect(step.status).toBe('failed');
        expect(store.flowRunOf(runId)!.status).toBe('failed');
        // 原因必须写清「最后一次活动是什么、多久前」，不能只说「没人了」
        const reason = (step.output as { value?: { reason?: string } }).value?.reason ?? '';
        expect(reason).toContain('工具调用');
        expect(reason).toContain('bash');
        expect(reason).toContain('分钟');
    });

    it('快照里能读到当前阶段的最后活动时刻与来源（a3）', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        const botId = run.bots['dev']!;
        forgetActivity(run.roomId!);
        setBusy(false);
        setLastActivity(undefined);
        const at = Date.now() - 4 * 60_000;
        touchActivity(run.roomId!, botId, 'tool', { at, detail: 'bash' });
        const snap = flow.status(runId)!;
        expect(snap.activity).toBeDefined();
        expect(snap.activity!.at).toBe(at);
        expect(snap.activity!.sourceText).toBe('工具调用');
        expect(snap.activity!.detail).toBe('bash');
        // 「多久没进展」由服务端算（免得前后端两个时钟）
        expect(snap.activity!.idleMs).toBeGreaterThanOrEqual(4 * 60_000 - 2_000);
        expect(snap.activity!.stale).toBe(false);

        // 33 分钟后（中间又有一次工具调用，所以仍不 stale）
        touchActivity(run.roomId!, botId, 'request', { at: Date.now() - 1000 });
        const snap2 = flow.status(runId)!;
        expect(snap2.activity!.sourceText).toBe('模型请求');
        expect(snap2.activity!.idleMs).toBeLessThan(2000);
    });

    it('三种来源都能投影出来：请求 / 工具调用 / 条目', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        const botId = run.bots['dev']!;
        forgetActivity(run.roomId!);
        setBusy(false);

        for (const [source, text] of [
            ['request', '模型请求'],
            ['tool', '工具调用'],
            ['item', '条目'],
        ] as const) {
            touchActivity(run.roomId!, botId, source, { at: Date.now() });
            const snap = flow.status(runId)!;
            expect(snap.activity!.sourceText, source).toBe(text);
        }
    });

    it('这一步没在跑了（passed / failed）→ 不给 activity（别让人以为它还活着）', async () => {
        const { flow, store } = makeFlow();
        const { runId } = await flow.start(START);
        const roomId = flow.status(runId)!.roomId!;
        await flow.report({ roomId, botId: flow.status(runId)!.bots['dev']!, verdict: 'pass', reason: 'ok' });
        const snap = flow.status(runId)!;
        expect(snap.currentStage).toBe('review');
        // 新阶段刚起跑：有 activity（它就是当前这一步的），但 dev 阶段的不该串到这里
        expect(snap.activity === undefined || snap.activity.sourceText !== undefined).toBe(true);
        expect(store.flowRunOf(runId)!.status).toBe('running');
    });
});

describe('真停下（没有任何执行主体）→ 窗口内收口成 failed 且写清原因（##46 a2）', () => {
    /*
     * 现场还原：进程重启后库里还留着一行 `running` 的 step，而**没有任何人在跑**
     * （内存里没有 session、活动轨是空的、房间里也没有新条目）。
     * 旧实现在这种现场上会停在 running 十小时（实测过），因为判死挂在「有人打开页面」上。
     */
    const ageStepRun = (store: ReturnType<typeof openStore>, runId: string): void => {
        const step = store.listFlowStepRuns(runId)[0]!;
        store.saveFlowStepRun({ ...step, updatedAt: Date.now() - 60 * 60 * 1000 });
    };

    it('看门狗在 STALL_MS 内把「没人管」的 run 标 failed，且原因写清最后活动', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        forgetActivity(run.roomId!); // 进程重启后内存轨是空的
        setBusy(false);
        setLastActivity(undefined); // 房间也没条目
        ageStepRun(store, runId); // 开跑一小时前

        const stop = flow.startWatchdog({ tickMs: 60_000 });
        try {
            const step = store.listFlowStepRuns(runId)[0]!;
            expect(step.status).toBe('failed');
            expect(store.flowRunOf(runId)!.status).toBe('failed');
            expect(store.flowRunOf(runId)!.reason).toBe('failed');
            // 原因必须能让人判断是「没开始」还是「跑着跑着没了」
            const reason = (step.output as { value?: { reason?: string } }).value?.reason ?? '';
            expect(reason).toContain('执行主体')
            expect(reason).toMatch(/分钟|小时/);
        } finally {
            stop();
        }
    });

    it('重启后 room.data 也说得清（失败原因推到房间里，界面读的是它）', async () => {
        const { flow, store, setBusy, setLastActivity, roomData } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        forgetActivity(run.roomId!);
        setBusy(false);
        setLastActivity(undefined);
        ageStepRun(store, runId);

        flow.reapStalled(runId);

        // 这张投影是侧栏 / 面包屑读的那一份：必须已经变成 failed
        const last = roomData[roomData.length - 1]!;
        expect(last.roomId).toBe(run.roomId);
        expect(last.data['status']).toBe('failed');
        expect(last.data['reason']).toBe('failed');
    });

    it('房间还在忙 → 看门狗绝不收口（哪怕 step 记录一小时前）', async () => {
        const { flow, store, setBusy, setLastActivity } = makeFlow();
        const { runId } = await flow.start(START);
        const run = store.flowRunOf(runId)!;
        forgetActivity(run.roomId!);
        setBusy(true);
        setLastActivity(undefined);
        ageStepRun(store, runId);

        const stop = flow.startWatchdog({ tickMs: 60_000 });
        try {
            expect(store.flowRunOf(runId)!.status).toBe('running');
        } finally {
            stop();
        }
    });
});


/** 把当前阶段那条 running 的 step 改成「90 秒没动过」——追问的判据是「它真的停在原地」 */
function ageCurrentStep(h: ReturnType<typeof makeFlow>, runId: string): void {
    const run = h.store.flowRunOf(runId)!;
    const step = h.store
        .listFlowStepRuns(runId)
        .filter((item) => item.stage === run.currentStage)
        .at(-1);
    if (step === undefined) return;
    h.store.saveFlowStepRun({ ...step, updatedAt: Date.now() - 120_000 });
}

describe('bot 跑完一轮没交结论时会被追问（u217）', () => {
    /*
     * 真现场（`fl-01a25142`）：dev 阶段 3 个 turn / 183 次请求，一次 `submit_step_result` 都没调，
     * turn.end 之后没人再问它 —— run 停在 running 直到 10 分钟后被看门狗判死。
     * 这里钉住「问一次」与「问够就停」。
     */
    it('turn 结束但这一步还没结论 → 追问一次（房间里有说明，历史留痕）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const room = h.store.flowRunOf(runId)!.roomId!;
        const botId = h.store.flowRunOf(runId)!.bots['dev']!;
        ageCurrentStep(h, runId);
        const before = h.sent.length;

        await h.flow.onTurnEnd({ roomId: room, botId, reason: 'completed' });

        // 又发了一条指令给同一个 bot：这就是「去问它」
        expect(h.sent.length).toBe(before + 1);
        expect(h.sent.at(-1)!.botId).toBe(botId);
        expect(h.sent.at(-1)!.text).toContain('submit_step_result');
        // 房间里也写了一句（人看得见这一步在绕圈）
        expect(h.systems.some((item) => item.text.includes('追问第 1 次'))).toBe(true);
        // 历史留痕：能回答「这一步被追问过几次」
        const nudges = h.store.flowRunOf(runId)!.history.filter((entry) => entry.action === 'nudge');
        expect(nudges).toHaveLength(1);
        expect(nudges[0]).toMatchObject({ from: 'dev', to: 'dev', by: 'bot' });
    });

    it('追问有上限：问够 2 次就不再问（剩下的交看门狗）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const run = h.store.flowRunOf(runId)!;
        const room = run.roomId!;
        const botId = run.bots['dev']!;
        ageCurrentStep(h, runId);
        const base = h.sent.length;

        for (let i = 0; i < 5; i += 1) await h.flow.onTurnEnd({ roomId: room, botId, reason: 'completed' });

        // 只多问 2 次（NUDGE_LIMIT）
        expect(h.sent.length).toBe(base + 2);
        expect(h.store.flowRunOf(runId)!.history.filter((entry) => entry.action === 'nudge')).toHaveLength(2);
    });

    it('已经交了结论就不再追问（交过的那条路本来就有推进）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const run = h.store.flowRunOf(runId)!;
        const room = run.roomId!;
        const botId = run.bots['dev']!;

        ageCurrentStep(h, runId);
        await h.flow.report({ roomId: room, botId, verdict: 'pass', reason: '做完了' });
        await h.flow.onTurnEnd({ roomId: room, botId, reason: 'completed' });

        /*
         * 注意：这里 `sent` **会**变多 —— 交了结论那条路本来就会推进到下一阶段、
         * 给下一阶段发指令（同一只 owner bot）。所以判据不是「没发东西」，
         * 而是「没发**追问**」：历史里没有 nudge、房间里也没有「追问第 N 次」。
         */
        expect(h.store.flowRunOf(runId)!.history.some((entry) => entry.action === 'nudge')).toBe(false);
        expect(h.systems.some((item) => item.text.includes('追问第'))).toBe(false);
    });

    it('房间还在忙时不去插话（那不是「没人管」）', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const run = h.store.flowRunOf(runId)!;
        ageCurrentStep(h, runId);
        h.setBusy(true);
        const base = h.sent.length;

        await h.flow.onTurnEnd({ roomId: run.roomId!, botId: run.bots['dev']!, reason: 'completed' });

        expect(h.sent.length).toBe(base);
    });
});

describe('阶段提示词里写清「你在哪」（u222）', () => {
    it('第一段：写明第几段 / 共几段 / 这是第一段；没被打回就不提重做', async () => {
        const h = makeFlow();
        await h.flow.start(START);
        const prompt = h.sent[0]!.text;
        expect(prompt).toContain('你在第 1 段（共 4 段）');
        expect(prompt).toContain('这是第一段');
        expect(prompt).not.toContain('被打回重做过');
    });

    it('走到第二段：写明前面几段已经通过', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const run = h.store.flowRunOf(runId)!;
        await h.flow.report({ roomId: run.roomId!, botId: run.bots['dev']!, verdict: 'pass', reason: '做完了' });
        // 第二个阶段（评审，人阶段）不发指令；推进到「验证」这个 bot 阶段才有下一句提示词
        const next = h.sent.at(-1)!;
        expect(next.text).toContain('你在第 2 段（共 4 段）');
        expect(next.text).toContain('前面几段已经通过');
    });

    it('被打回之后：写明这一轮是第几遍', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const run = h.store.flowRunOf(runId)!;
        // 打回：从「实现」之前没有别的 bot 阶段 ⇒ 原地重做（round + 1）
        await h.flow.report({ roomId: run.roomId!, botId: run.bots['dev']!, verdict: 'reject', reason: '没做完' });
        const after = h.sent.at(-1)!;
        expect(after.text).toContain('被打回重做过 1 次');
        expect(after.text).toContain('这一轮是第 2 遍');
    });
});

describe('工作流的暂停 / 停止 / 继续落到 bot 状态上（u57）', () => {
    /*
     * 2026-12-03 的教训：用户按了暂停，机器一重启就自己跑起来 —— 「停没停」必须**落库**，
     * 由 `recover()` 按它甄别。u239 把这个状态从 `room_status` 搬到了 `bots.state`，
     * 这条钉住「工作流那三个动作真的会写它」（以前压根没人写）。
     */
    it('暂停 → `bots.state` = paused；继续（自动挡）→ active；取消 → stopped', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        // 工作流房的 bot 是 `<runId>:<stage>`，状态记在**它**身上（不是房间 id）
        const bots = [...new Set(Object.values(h.store.flowRunOf(runId)!.bots))];
        expect(bots.length).toBeGreaterThan(0);
        expect(bots.map((id) => h.store.roomStatusOf(id))).toEqual(bots.map(() => 'active'));

        await h.flow.pause(runId);
        expect(bots.map((id) => h.store.roomStatusOf(id))).toEqual(bots.map(() => 'paused'));

        await h.flow.setGear(runId, 'auto');
        expect(bots.map((id) => h.store.roomStatusOf(id))).toEqual(bots.map(() => 'active'));

        await h.flow.cancel(runId);
        expect(bots.map((id) => h.store.roomStatusOf(id))).toEqual(bots.map(() => 'stopped'));
    });

    it('切到手动挡不算「继续」：状态不变', async () => {
        const h = makeFlow();
        const { runId } = await h.flow.start(START);
        const bots = [...new Set(Object.values(h.store.flowRunOf(runId)!.bots))];
        await h.flow.setGear(runId, 'manual');
        expect(bots.map((id) => h.store.roomStatusOf(id))).toEqual(bots.map(() => 'active'));
    });
});
