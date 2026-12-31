// flow-loop-adapter.test.ts —— 组合根适配层的行为测试（2026-12-30 执行者建模 v3 / Work #305）。
//
// 钉（review 打回的两个缺口）：
//   ① 执行者会话 activity 的 broken 必须从上一轮结局按 needsAttentionOutcome 算
//      （failed → broken=true → flow-loop rules 的 isFailedWorker/异常判据真实触发；interrupted 不算）；
//   ② 执行者会话 running/queued 要并入评估快照：跑长轮时 Work 房间 activity 没动静也不得误报 stalled。

import { describe, expect, it } from 'vitest';

import { evaluateWork, type FlowLoopWorkSnapshot } from '@diy-agent/flow-loop';
import { defaultFlowCatalog, needsAttentionOutcome, type BotOutcome } from '@diy-agent/protocol';

import {
    buildExecutorActivity,
    createFlowLoopReader,
    type FlowLoopStorePort,
    type FlowLoopWorkRow,
} from '../server/flow-loop-adapter';

const NOW = 10_000_000;
const STALE = 1_000;

const work: FlowLoopWorkRow = {
    id: 'w1',
    title: '执行者适配任务',
    flowId: null,
    flowCurrent: null,
    approvalMode: null,
    status: 'open',
    closedAt: null,
    ownerBotId: 'owner-bot',
    workerBotId: 'worker-bot',
    reviewState: 'not_requested',
    updatedAt: 1_000,
};

const store: FlowLoopStorePort = {
    listWorks: async () => [work],
    workOf: async (id) => (id === work.id ? work : undefined),
    // session 由 worker bot 反查（2026-12-31 合并 worker_session_id）
    sessionOfBot: async (botId) => (botId === 'worker-bot' ? 'sess-exec' : null),
    listWorkItems: async () => [{ id: 'u1', workitem: '做点事', status: 'open', updatedAt: 1_000 }],
    lastItemAtByChat: async () => ({ w1: 1_000 }),
    pendingAsksByChat: async () => ({}),
    queuedByChat: async () => ({}),
    acceptDoneWorkItems: async () => [],
    closeWork: async () => false,
};

function readerWith(activity: { running: boolean; queued: number; broken: boolean }): ReturnType<
    typeof createFlowLoopReader
> {
    return createFlowLoopReader({
        store,
        context: () => ({ catalog: defaultFlowCatalog(), approvalMode: 'auto' }),
        executorActivityOf: async () => activity,
    });
}

const evaluate = (snapshot: FlowLoopWorkSnapshot) =>
    evaluateWork({
        snapshot,
        context: { catalog: defaultFlowCatalog(), approvalMode: 'auto' },
        now: NOW,
        staleAfterMs: STALE,
    });

describe('flow-loop adapter：执行者会话 activity 接线（v3）', () => {
    it('① broken 按上一轮结局算（needsAttentionOutcome）：failed → abnormal；interrupted 不算', () => {
        expect(needsAttentionOutcome('failed')).toBe(true);
        expect(needsAttentionOutcome('interrupted')).toBe(false);

        const failedActivity = buildExecutorActivity({
            running: false,
            queued: 0,
            outcome: 'failed' satisfies BotOutcome,
        });
        expect(failedActivity).toEqual({ running: false, queued: 0, broken: true });

        const interruptedActivity = buildExecutorActivity({
            running: false,
            queued: 0,
            outcome: 'interrupted' satisfies BotOutcome,
        });
        expect(interruptedActivity).toEqual({ running: false, queued: 0, broken: false });
    });

    it('① 适配层读出的快照带 broken → rules 报 stalled blockedBy=abnormal（异常判据真实触发）', async () => {
        const reader = readerWith({ running: false, queued: 0, broken: true });
        const snapshot = await reader.readWork('w1');
        expect(snapshot?.worker).toMatchObject({
            botId: 'worker-bot',
            kind: 'worker',
            sessionId: 'sess-exec',
            broken: true,
        });
        const findings = evaluate(snapshot as FlowLoopWorkSnapshot);
        const stalled = findings.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('abnormal');
        expect(stalled?.blockedBy?.reason).toContain('执行者会话异常');
    });

    it('① broken=false（interrupted / done）→ 不归 abnormal', async () => {
        const reader = readerWith({ running: false, queued: 0, broken: false });
        const snapshot = await reader.readWork('w1');
        expect(snapshot?.worker?.broken).toBeUndefined();
        const findings = evaluate(snapshot as FlowLoopWorkSnapshot);
        const stalled = findings.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('no-progress');
    });

    it('② 执行者会话 running 并入 busy：Work 房间 activity 没动静也不误报 stalled', async () => {
        const reader = readerWith({ running: true, queued: 0, broken: false });
        const snapshot = await reader.readWork('w1');
        expect(snapshot?.worker?.running).toBe(true);
        // Work 房间（deps.runningOf 未给）activity.running 没设，但 worker.running 仍算 busy
        expect(snapshot?.activity.running).toBeUndefined();
        expect(evaluate(snapshot as FlowLoopWorkSnapshot).some((item) => item.kind === 'stalled')).toBe(false);
    });

    it('② 执行者会话 queued 并入 busy：排队中不误报 stalled；空闲才报', async () => {
        const queuedReader = readerWith({ running: false, queued: 2, broken: false });
        const queuedSnapshot = await queuedReader.readWork('w1');
        expect(queuedSnapshot?.worker?.queued).toBe(2);
        expect(evaluate(queuedSnapshot as FlowLoopWorkSnapshot).some((item) => item.kind === 'stalled')).toBe(false);

        const idleReader = readerWith({ running: false, queued: 0, broken: false });
        const idleSnapshot = await idleReader.readWork('w1');
        expect(evaluate(idleSnapshot as FlowLoopWorkSnapshot).some((item) => item.kind === 'stalled')).toBe(true);
    });
});
