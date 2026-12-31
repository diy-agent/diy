// fixtures.ts —— flow-loop 单测的快照夹具（纯数据，不带 IO）。2026-12-28 批退役后 Work 级。
import { defaultFlowCatalog, type FlowCatalog } from '@diy-agent/protocol';
import type {
    FlowLoopContextSnapshot,
    FlowLoopWorkerSnapshot,
    FlowLoopWorkItemSnapshot,
    FlowLoopWorkSnapshot,
} from '../src/rules';

export const catalog: FlowCatalog = defaultFlowCatalog();

export const context = (overrides: Partial<FlowLoopContextSnapshot> = {}): FlowLoopContextSnapshot => ({
    catalog,
    approvalMode: 'auto',
    ...overrides,
});

export const req = (
    id: string,
    status: FlowLoopWorkItemSnapshot['status'] = 'done',
    updatedAt = 1_000,
): FlowLoopWorkItemSnapshot => ({ id, workitem: `WorkItem ${id}`, status, updatedAt });

export const worker = (overrides: Partial<FlowLoopWorkerSnapshot> = {}): FlowLoopWorkerSnapshot => ({
    botId: 'worker-1',
    kind: 'worker',
    sessionId: 'sess-worker-1',
    reviewState: 'not_requested',
    running: false,
    queued: 0,
    updatedAt: 1_000,
    ...overrides,
});

export const workSnapshot = (overrides: Partial<FlowLoopWorkSnapshot> = {}): FlowLoopWorkSnapshot => ({
    work: {
        id: 'task:t-001',
        title: '任务一',
        flowId: 'dev',
        flowCurrent: 'dev',
        approvalMode: null,
        closed: false,
    },
    workItems: [req('u1', 'open')],
    worker: null,
    activity: { lastItemAt: 900_000, lastLedgerAt: 900_000 },
    ...overrides,
});

/** 把 Work 推到「有 done 待验收」：flow 走完（flowCurrent null）+ WorkItem done */
export const readySnapshot = (overrides: Partial<FlowLoopWorkSnapshot> = {}): FlowLoopWorkSnapshot =>
    workSnapshot({
        work: {
            id: 'task:t-001',
            title: '任务一',
            flowId: 'dev',
            flowCurrent: null,
            approvalMode: null,
            closed: false,
        },
        workItems: [req('u1', 'done')],
        ...overrides,
    });

export const STALE = 30 * 60 * 1000;
