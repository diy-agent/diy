// workflow-host.test.ts —— 工作流宿主的状态机回归（2026-12-04 简化后重写）。
//
// 模型只有一张平铺的表：**每个工作项按顺序走完模板的每个节点**。
// 不起 app、不起 WS：直接构造宿主 + 内存库，按「引擎会怎么调」调它 —— 断言的
// 是推进之后的**可观察结果**（cursor / 执行记录 / run 状态），不是内部实现。

import { describe, expect, it } from 'vitest';

import { listStepRuns, openStore, saveStepRun, type RoomActor } from '@diy-agent/entity-runtime';
import { seedSampleRooms } from '../server/sample-rooms';

import { workflowHost } from '../server/workflow';

const DEV_REVIEW_STEPS = [
    { id: 'dev', instruction: '实现。' },
    { id: 'review', instruction: '评审。' },
];

function makeHost() {
    const store = openStore(':memory:');
    const said: { roomId: string; text: string; botId?: string }[] = [];
    /** 房间「有 bot 在跑一轮」—— 超时判死的判据之一（2026-12-04 起） */
    const roomBusy = { value: false };
    /** 房间 actor 只要够 start 用：本测试不真的跑 bot，所以给一个空壳 */
    const actorStub = {
        say: async () => undefined,
        busy: () => false,
    } as unknown as RoomActor;
    const host = workflowHost({
        store,
        actorOf: () => actorStub,
        newEntityId: (() => {
            let n = 0;
            return () => `e-${String((n += 1))}`;
        })(),
        sayAsBot: async (roomId, botId, text) => {
            said.push({ roomId, botId, text });
        },
        saySystem: async (roomId, text) => {
            said.push({ roomId, text });
        },
        sayHuman: async () => undefined,
        updateRoomData: () => undefined,
        refreshRoom: () => undefined,
        isRoomBusy: () => roomBusy.value,
    });
    return { store, host, said, roomBusy };
}

/**
 * 一个能起工作流的任务：用 `seedSampleRooms` 的 fixture（它顺带补 bot 角色）——
 * 手工 `saveTask` 不够：`ensureStepBots` 要求任务自己已经有 bot，那是由建房路径建的。
 */
function seedTask(store: ReturnType<typeof openStore>): string {
    seedSampleRooms(store);
    store.saveWorkflowTemplate({ id: 'test-dev-review', name: '两步开发', steps: DEV_REVIEW_STEPS });
    return 'task:t-001';
}

/** 该 bot 交一次结论（botId 从 run 的 stepBots 取） */
async function report(
    host: ReturnType<typeof makeHost>['host'],
    store: ReturnType<typeof openStore>,
    roomId: string,
    node: string,
    verdict: 'pass' | 'reject' = 'pass',
): Promise<void> {
    const run = store.workflowRunByRoom(roomId);
    const botId = run?.stepBots[node] ?? '';
    await host.onReport.step({ roomId, botId, verdict, reason: verdict === 'pass' ? 'ok' : '不行' });
}

describe('单工作项（dev → review）', () => {
    it('start 之后 dev 交结论 → 轮到 review；review 交 → run completed', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);

        const started = await host.start({ taskId, speech: '跑一下', templateId: 'test-dev-review' });
        expect(started.stepId).toBe('dev');
        expect(store.workflowRunOf(started.runId)?.items.map((item) => item.title)).toEqual(['跑一下']);

        await report(host, store, started.roomId, 'dev');
        const afterDev = store.workflowRunByRoom(started.roomId);
        expect(afterDev?.cursor).toBe('review');
        expect(afterDev?.status).toBe('running');

        await report(host, store, started.roomId, 'review');
        expect(store.workflowRunOf(started.runId)?.status).toBe('completed');
    });

    it('每步一条执行记录（详情有内容）：dev 交完 → dev 那条 completed、review 那条 running', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '记录', templateId: 'test-dev-review' });

        const first = listStepRuns(store.db, started.runId);
        expect(first).toHaveLength(1);
        expect(first[0]?.nodeId).toBe('dev');
        expect(first[0]?.unitId).toBe('w1');
        expect(first[0]?.status).toBe('running');
        expect(first[0]?.input).toBeTruthy();

        await report(host, store, started.roomId, 'dev');
        const after = listStepRuns(store.db, started.runId);
        const dev = after.filter((stepRun) => stepRun.nodeId === 'dev');
        expect(dev.at(-1)?.status).toBe('completed');
        expect((dev.at(-1)?.output as { value?: { verdict?: string } } | null)?.value?.verdict).toBe('pass');
        const review = after.filter((stepRun) => stepRun.nodeId === 'review');
        expect(review).toHaveLength(1);
        expect(review[0]?.status).toBe('running');
    });

    it('打回 → 回第一个节点并计一轮（控制流，不是失败）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '打回', templateId: 'test-dev-review' });

        await report(host, store, started.roomId, 'dev');
        await report(host, store, started.roomId, 'review', 'reject');
        const after = store.workflowRunByRoom(started.roomId);
        expect(after?.status).toBe('running');
        expect(after?.round).toBe(1);
        expect(after?.cursor).toBe('dev');
        // 新一条 dev 执行被派下去
        const devRuns = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.nodeId === 'dev');
        expect(devRuns.at(-1)?.status).toBe('running');
    });

    it('打回撞熔断（round=20）→ paused，等人继续', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '熔断', templateId: 'test-dev-review' });
        // 先让 dev 过，好让 review 有一条 running 记录；再把轮次推到 19，下一次打回就该停
        await report(host, store, started.roomId, 'dev');
        const run = store.workflowRunOf(started.runId)!;
        store.saveWorkflowRun({
            id: run.id,
            taskId: run.taskId,
            goalId: run.goalId,
            speech: run.speech,
            templateId: run.templateId,
            steps: run.steps,
            stepBots: run.stepBots,
            cursor: 'review',
            round: 19,
            status: 'running',
            roomId: run.roomId,
            items: run.items,
            startedAt: run.startedAt,
        });
        await report(host, store, started.roomId, 'review', 'reject');
        expect(store.workflowRunOf(started.runId)?.status).toBe('paused');
        expect(store.workflowRunOf(started.runId)?.round).toBe(20);
    });

    it('长轮不被误判超时：房间还在跑 → running 记录续命，不判失败', async () => {
        const { store, host, roomBusy } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '长轮', templateId: 'test-dev-review' });
        const first = listStepRuns(store.db, started.runId)[0]!;
        // 把启动时刻改到 6 分钟前（模拟一轮跑很久）
        store.db
            .prepare('UPDATE step_runs SET updated_at = ? WHERE id = ?')
            .run(Date.now() - 6 * 60 * 1000, first.id);

        roomBusy.value = true;
        await host.control.resume(started.runId === '' ? '' : started.runId).catch(() => undefined);
        // resume 只对 paused/blocked 生效——这里直接触发 tick 的路径：再交一次不成立，
        // 用「暂停→继续」走一遍 tick
        await host.control.pause(started.runId).catch(() => undefined);
        await host.control.resume(started.runId).catch(() => undefined);
        const after = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.nodeId === 'dev');
        expect(after.every((stepRun) => stepRun.status !== 'failed')).toBe(true);
        expect(store.workflowRunOf(started.runId)?.status).toBe('running');
    });

    it('推进时写回 updated_at（界面靠它判断「还在动」）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '时间戳', templateId: 'test-dev-review' });
        const before = store.workflowRunOf(started.runId)?.updatedAt ?? 0;

        await new Promise((resolve) => setTimeout(resolve, 5));
        await report(host, store, started.roomId, 'dev');
        const after = store.workflowRunOf(started.runId)?.updatedAt ?? 0;
        expect(after).toBeGreaterThan(before);
    });
});

describe('需求批次：需求全满足 → 待人验收', () => {
    it('两个工作项各自 pass 后，run 进 awaiting（不是直接 completed）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({
            taskId,
            title: '加两个显示',
            templateId: 'test-dev-review',
            units: [
                { title: '加总数', instruction: '显示总数', covers: ['r1'] },
                { title: '加完成数', instruction: '显示完成数', covers: ['r2'] },
            ],
            brief: {
                objective: '工作流页一眼看出进度',
                requirements: [
                    { id: 'r1', title: '显示总数', accept: '能看到 total' },
                    { id: 'r2', title: '显示完成数', accept: '数字随状态变' },
                ],
            },
        });
        for (const node of ['dev', 'review', 'dev', 'review']) {
            const run = store.workflowRunByRoom(started.roomId);
            await host.onReport.step({
                roomId: started.roomId,
                botId: run?.stepBots[node] ?? '',
                verdict: 'pass',
                reason: 'ok',
            });
        }
        expect(store.workflowRunOf(started.runId)?.status).toBe('awaiting');
    });
});

describe('人对着需求清单验收', () => {
    /** 起一个 run 并把两个工作项都跑完（进 awaiting） */
    async function runToAwaiting() {
        const ctx = makeHost();
        const taskId = seedTask(ctx.store);
        const started = await ctx.host.start({
            taskId,
            title: '加两个显示',
            templateId: 'test-dev-review',
            units: [
                { title: '加总数', instruction: '显示总数', covers: ['r1'] },
                { title: '加完成数', instruction: '显示完成数', covers: ['r2'] },
            ],
            brief: {
                objective: '工作流页一眼看出进度',
                requirements: [
                    { id: 'r1', title: '显示总数', accept: '能看到 total' },
                    { id: 'r2', title: '显示完成数', accept: '数字随状态变' },
                ],
            },
        });
        for (const node of ['dev', 'review', 'dev', 'review']) {
            const run = ctx.store.workflowRunByRoom(started.roomId);
            await ctx.host.onReport.step({
                roomId: started.roomId,
                botId: run?.stepBots[node] ?? '',
                verdict: 'pass',
                reason: 'ok',
            });
        }
        return { ...ctx, started };
    }

    it('两条需求都通过 → run completed', async () => {
        const { store, host, started } = await runToAwaiting();
        expect(store.workflowRunOf(started.runId)?.status).toBe('awaiting');
        await host.control.accept({
            runId: started.runId,
            results: [
                { needId: 'r1', verdict: 'pass' },
                { needId: 'r2', verdict: 'pass' },
            ],
        });
        expect(store.workflowRunOf(started.runId)?.status).toBe('completed');
    });

    it('打回一条 → 只有覆盖它的工作项重做，run 回 running', async () => {
        const { store, host, started } = await runToAwaiting();
        await host.control.accept({
            runId: started.runId,
            results: [{ needId: 'r1', verdict: 'reject', reason: '总数还是写死的' }],
        });
        const run = store.workflowRunOf(started.runId);
        expect(run?.status).toBe('running');
        const runs = listStepRuns(store.db, started.runId);
        // w1（覆盖 r1）的节点被重置成 queued 并已重新启动；w2 不动
        const w1 = runs.filter((stepRun) => stepRun.unitId === 'w1');
        expect(w1.some((stepRun) => stepRun.status === 'running')).toBe(true);
        const w2 = runs.filter((stepRun) => stepRun.unitId === 'w2');
        expect(w2.every((stepRun) => stepRun.status === 'completed')).toBe(true);
    });
});

describe('多工作项（启动时手给 N 条）', () => {
    it('串行：w1.dev → w1.review → w2.dev → w2.review → completed', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({
            taskId,
            units: ['做甲', '做乙'],
            templateId: 'test-dev-review',
        });
        const run0 = store.workflowRunOf(started.runId);
        expect(run0?.items.map((item) => item.id)).toEqual(['w1', 'w2']);

        const sequence: string[] = [];
        for (let i = 0; i < 4; i += 1) {
            const running = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.status === 'running').at(-1);
            expect(running).toBeDefined();
            sequence.push(`${running?.unitId}.${running?.nodeId}`);
            await report(host, store, started.roomId, running!.nodeId);
        }
        expect(sequence).toEqual(['w1.dev', 'w1.review', 'w2.dev', 'w2.review']);
        expect(store.workflowRunOf(started.runId)?.status).toBe('completed');
    });

    it('speech 多行也拆成多个工作项', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '甲\n乙\n丙', templateId: 'test-dev-review' });
        expect(store.workflowRunOf(started.runId)?.items.map((item) => item.title)).toEqual(['甲', '乙', '丙']);
    });

    it('不同输入不会被静默塞进同一个 run（复用判据 = 同一组工作项）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const a = await host.start({ taskId, units: ['甲'], templateId: 'test-dev-review' });
        const b = await host.start({ taskId, units: ['乙'], templateId: 'test-dev-review' });
        expect(a.runId).not.toBe(b.runId);
    });
});

describe('没交结论 / 卡住 / 继续', () => {
    it('turn 结束但没有 submit_step_result → 判失败并进 blocked', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '不交结论', templateId: 'test-dev-review' });
        const run = store.workflowRunByRoom(started.roomId)!;
        await host.onTurnEnd({
            roomId: started.roomId,
            botId: run.stepBots['dev'] ?? '',
            turnId: 't-1',
            reasonType: 'completed',
        });
        const after = store.workflowRunOf(started.runId);
        expect(after?.status).toBe('blocked');
        const failed = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.status === 'failed');
        expect(failed).toHaveLength(1);
        expect(failed[0]?.attempts.at(-1)?.reason).toContain('submit_step_result');
    });

    it('「继续」把 failed 重置并重新启动（轮次归零）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '继续', templateId: 'test-dev-review' });
        const run = store.workflowRunByRoom(started.roomId)!;
        await host.onTurnEnd({
            roomId: started.roomId,
            botId: run.stepBots['dev'] ?? '',
            turnId: 't-1',
            reasonType: 'error',
        });
        await host.control.resume(started.runId);
        const after = store.workflowRunOf(started.runId);
        expect(after?.status).toBe('running');
        expect(after?.round).toBe(0);
        const running = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.status === 'running');
        expect(running.at(-1)?.nodeId).toBe('dev');
    });

    it('暂停中仍然收尾当前步，但不再派下一步', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '暂停收尾', templateId: 'test-dev-review' });
        await host.control.pause(started.runId);
        await report(host, store, started.roomId, 'dev');
        const after = store.workflowRunOf(started.runId);
        expect(after?.status).toBe('paused');
        // dev 那条已收尾，没有新的 review running
        const runs = listStepRuns(store.db, started.runId);
        expect(runs.filter((stepRun) => stepRun.nodeId === 'review')).toHaveLength(0);
    });
});

describe('丢弃一项后继续做其余的', () => {
    it('drop → 该项不再进入调度，其余照常跑完', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, units: ['甲', '乙'], templateId: 'test-dev-review' });
        const run = store.workflowRunByRoom(started.roomId)!;
        // 让 w1.dev 失败 → blocked
        await host.onTurnEnd({
            roomId: started.roomId,
            botId: run.stepBots['dev'] ?? '',
            turnId: 't-1',
            reasonType: 'completed',
        });
        expect(store.workflowRunOf(started.runId)?.status).toBe('blocked');
        await host.control.resolveBlocked({ runId: started.runId, unitId: 'w1', action: 'drop' });
        expect(store.workflowRunOf(started.runId)?.items.find((item) => item.id === 'w1')?.dropped).toBe(true);
        const running = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.status === 'running').at(-1);
        expect(running?.unitId).toBe('w2');
    });

    it('saveStepRun 直接写 queued 时「继续」会把它启动（继续的语义）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: 'queued', templateId: 'test-dev-review' });
        const run = store.workflowRunByRoom(started.roomId)!;
        const first = listStepRuns(store.db, started.runId)[0]!;
        saveStepRun(store.db, {
            id: first.id,
            runId: started.runId,
            nodeId: 'dev',
            unitId: first.unitId,
            status: 'queued',
        });
        await host.control.pause(started.runId);
        await host.control.resume(started.runId);
        const running = listStepRuns(store.db, started.runId).filter((stepRun) => stepRun.status === 'running');
        expect(running.at(-1)?.nodeId).toBe('dev');
        expect(running.at(-1)?.input).toBeTruthy();
        void run;
    });
});
