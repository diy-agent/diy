// workflow-host.test.ts —— 工作流宿主的状态机回归（2026-12-03）。
//
// 锁住的是一条**已经被踩过两次**的坑：单线模板（dev-review，没有 split）的 run
// 曾经永远停在 `running` —— `onStepReport` / `onTurnEnd` 拿 `run.items.length > 0`
// 选路，而「启动即建根项」让它恒真，于是被送进 unit 分支、找不到 running stepRun 就
// 静默 return；`tick` 用的又是另一个判据（unitNodes 为空就返回）。
//
// 这里不起 app、不起 WS：直接构造宿主 + 内存库，按「引擎会怎么调」调它 —— 断言的
// 是选路之后的**可观察结果**（cursor 前进 / status 收口），不是内部实现。

import { describe, expect, it } from 'vitest';

import { listStepRuns, openStore, saveStepRun, type RoomActor } from '@diy-agent/entity-runtime';
import { seedSampleRooms } from '../server/sample-rooms';
import type { Room } from '@diy-agent/protocol';

import { workflowHost } from '../server/workflow';

/** 单元级模板（plan 拆分 → 逐项 dev/review → 汇总） */
function seedTaskWithSplit(
    store: ReturnType<typeof openStore>,
    templateId: string,
    steps: { id: string; instruction: string; abilities?: Record<string, unknown> }[],
): void {
    // 房间 / bot 角色是 fixture（与 seedTask 共用）：只种模板不够，start 要任务和它的 bot
    seedSampleRooms(store);
    store.saveWorkflowTemplate({ id: templateId, name: '拆分开发', steps });
}

const DEV_REVIEW_STEPS = [
    { id: 'dev', instruction: '实现。', abilities: {} },
    { id: 'review', instruction: '评审。', abilities: {} },
];

function makeHost() {
    const store = openStore(':memory:');
    const said: { roomId: string; text: string; botId?: string }[] = [];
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
        isRoomBusy: () => false,
    });
    return { store, host, said };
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

describe('单线模板（无逐项节点）的 run', () => {
    it('start 之后 dev 交结论 → cursor 前进到 review；review 交 → run completed', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);

        const started = await host.start({ taskId, speech: '跑一下', templateId: 'test-dev-review' });
        expect(started.stepId).toBe('dev');

        const run = store.workflowRunOf(started.runId);
        expect(run?.status).toBe('running');
        expect(run?.cursor).toBe('dev');

        // dev 交结论：走的是「按 cursor 推进」那条路（items 非空但模板没有逐项节点）
        await host.onReport.step({ roomId: started.roomId, botId: started.botId, verdict: 'pass', reason: '做完了' });
        const afterDev = store.workflowRunByRoom(started.roomId);
        expect(afterDev?.cursor).toBe('review');
        expect(afterDev?.status).toBe('running');

        // review 交结论：全部步骤走完 → completed
        const reviewBot = afterDev?.stepBots['review'] ?? '';
        expect(reviewBot).not.toBe('');
        await host.onReport.step({ roomId: started.roomId, botId: reviewBot, verdict: 'pass', reason: '通过' });
        const afterReview = store.workflowRunByRoom(started.roomId);
        expect(afterReview?.status).toBe('completed');
    });

    it('一步一条执行记录（详情有内容）：dev 交完 → dev 那条 completed、review 那条 running', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '记录', templateId: 'test-dev-review' });

        const first = listStepRuns(store.db, started.runId);
        expect(first).toHaveLength(1);
        expect(first[0]?.nodeId).toBe('dev');
        expect(first[0]?.status).toBe('running');
        expect(first[0]?.input).toBeTruthy();

        await host.onReport.step({ roomId: started.roomId, botId: started.botId, verdict: 'pass', reason: '做完了' });
        const after = listStepRuns(store.db, started.runId);
        const dev = after.filter((stepRun) => stepRun.nodeId === 'dev');
        expect(dev.at(-1)?.status).toBe('completed');
        expect((dev.at(-1)?.output as { value?: { verdict?: string } } | null)?.value?.verdict).toBe('pass');
        const review = after.filter((stepRun) => stepRun.nodeId === 'review');
        expect(review).toHaveLength(1);
        expect(review[0]?.status).toBe('running');
    });

    it('汇总节点停在 queued 时，「继续」会把它启动（2026-12-03 用户报「点继续也没用」）', async () => {
        const { store, host } = makeHost();
        seedTaskWithSplit(store, 'test-unit-split', [
            { id: 'plan', instruction: '拆成两项', abilities: { split: true } },
            { id: 'dev', instruction: '实现', abilities: {} },
            { id: 'review', instruction: '评审', abilities: {} },
            { id: 'agg', instruction: '汇总', abilities: { join: true } },
        ]);
        const started = await host.start({ taskId: 'task:t-001', speech: '拆分', templateId: 'test-unit-split' });

        // plan 拆出两项 → 两个单元各跑 dev/review
        await host.onReport.units({
            roomId: started.roomId,
            units: [
                { id: 'w1', title: '甲', instruction: '做甲' },
                { id: 'w2', title: '乙', instruction: '做乙' },
            ],
        });
        for (const node of ['dev', 'review', 'dev', 'review']) {
            const run = store.workflowRunByRoom(started.roomId);
            const botId = run?.stepBots[node] ?? '';
            await host.onReport.step({ roomId: started.roomId, botId, verdict: 'pass', reason: 'ok' });
        }

        // 汇总节点此时已被启动（running）—— 把它改成 queued，模拟「continue 把 failed 重置」后的状态
        const aggRun = listStepRuns(store.db, started.runId)
            .filter((stepRun) => stepRun.nodeId === 'agg')
            .at(-1);
        expect(aggRun?.status).toBe('running');
        saveStepRun(store.db, {
            id: aggRun!.id,
            runId: started.runId,
            nodeId: 'agg',
            unitId: null,
            status: 'queued',
        });

        await host.control.pause(started.runId);
        await host.control.resume(started.runId);

        const after = listStepRuns(store.db, started.runId)
            .filter((stepRun) => stepRun.nodeId === 'agg')
            .at(-1);
        expect(after?.status).toBe('running');
        expect(after?.input).toBeTruthy();
    });

    it('打回汇总节点 = 重做它（不是「记一笔然后没人动」）', async () => {
        const { store, host } = makeHost();
        seedTaskWithSplit(store, 'test-unit-split-approval', [
            { id: 'plan', instruction: '拆成两项', abilities: { split: true } },
            { id: 'dev', instruction: '实现', abilities: {} },
            { id: 'review', instruction: '评审', abilities: {} },
            { id: 'agg', instruction: '汇总', abilities: { join: true, approval: true } },
        ]);
        const started = await host.start({
            taskId: 'task:t-001',
            speech: '拆分+审批',
            templateId: 'test-unit-split-approval',
        });
        await host.onReport.units({
            roomId: started.roomId,
            units: [
                { id: 'w1', title: '甲', instruction: '做甲' },
                { id: 'w2', title: '乙', instruction: '做乙' },
            ],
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
        // 汇总节点交结论 → 因为 abilities.approval 停在 waiting
        const aggBot = store.workflowRunByRoom(started.roomId)?.stepBots['agg'] ?? '';
        await host.onReport.step({ roomId: started.roomId, botId: aggBot, verdict: 'pass', reason: '汇总好了' });
        const waiting = listStepRuns(store.db, started.runId)
            .filter((stepRun) => stepRun.nodeId === 'agg')
            .at(-1);
        expect(waiting?.status).toBe('waiting');

        // 打回 → 应该重置成 queued 并由 tick 立刻启动（running）
        await host.control.approve({ runId: started.runId, stepRunId: waiting!.id, verdict: 'reject' });
        const after = listStepRuns(store.db, started.runId)
            .filter((stepRun) => stepRun.nodeId === 'agg')
            .at(-1);
        expect(after?.status).toBe('running');
    });

    it('审批通过最后一个汇总节点 → run 变 completed（不再「停在人审」）', async () => {
        const { store, host } = makeHost();
        seedTaskWithSplit(store, 'test-split-approve', [
            { id: 'plan', instruction: '拆成两项', abilities: { split: true } },
            { id: 'dev', instruction: '实现', abilities: {} },
            { id: 'review', instruction: '评审', abilities: {} },
            { id: 'agg', instruction: '汇总', abilities: { join: true, approval: true } },
        ]);
        const started = await host.start({
            taskId: 'task:t-001',
            speech: '审批通过',
            templateId: 'test-split-approve',
        });
        await host.onReport.units({
            roomId: started.roomId,
            units: [
                { id: 'w1', title: '甲', instruction: '做甲' },
                { id: 'w2', title: '乙', instruction: '做乙' },
            ],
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
        const aggBot = store.workflowRunByRoom(started.roomId)?.stepBots['agg'] ?? '';
        await host.onReport.step({ roomId: started.roomId, botId: aggBot, verdict: 'pass', reason: '汇总好了' });
        const waiting = listStepRuns(store.db, started.runId)
            .filter((stepRun) => stepRun.nodeId === 'agg')
            .at(-1);
        expect(waiting?.status).toBe('waiting');

        await host.control.approve({ runId: started.runId, stepRunId: waiting!.id, verdict: 'pass' });
        expect(store.workflowRunOf(started.runId)?.status).toBe('completed');
    });

    it('推进时写回 updated_at（界面靠它判断「还在动」）', async () => {
        const { store, host } = makeHost();
        const taskId = seedTask(store);
        const started = await host.start({ taskId, speech: '时间戳', templateId: 'test-dev-review' });
        const before = store.workflowRunOf(started.runId)?.updatedAt ?? 0;

        await new Promise((resolve) => setTimeout(resolve, 5));
        await host.onReport.step({ roomId: started.roomId, botId: started.botId, verdict: 'pass', reason: 'ok' });
        const after = store.workflowRunOf(started.runId)?.updatedAt ?? 0;
        expect(after).toBeGreaterThan(before);
    });
});
