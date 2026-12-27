// fixtures.ts —— flow-loop 单测的快照夹具（纯数据，不带 IO）。
import { defaultFlowCatalog, type FlowCatalog } from '@diy-agent/protocol';
import type {
    FlowLoopBatchSnapshot,
    FlowLoopContextSnapshot,
    FlowLoopDelegationSnapshot,
    FlowLoopWorkItemSnapshot,
    FlowLoopTaskSnapshot,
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

export const batch = (overrides: Partial<FlowLoopBatchSnapshot> = {}): FlowLoopBatchSnapshot => ({
    id: 'b1',
    title: '批一',
    closedAt: null,
    closedReason: null,
    flow: { current: 'dev' },
    workItems: ['u1'],
    notes: [],
    status: 'in_progress',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
});

export const delegation = (
    overrides: Partial<FlowLoopDelegationSnapshot> = {},
): FlowLoopDelegationSnapshot => ({
    id: 'd1',
    childTaskId: 'child-1',
    status: 'active',
    updatedAt: 1_000,
    ...overrides,
});

export const taskSnapshot = (overrides: Partial<FlowLoopTaskSnapshot> = {}): FlowLoopTaskSnapshot => ({
    task: {
        id: 'task:t-001',
        title: '任务一',
        flowId: 'dev',
        approvalMode: null,
        closed: false,
    },
    batches: [batch()],
    workItems: [req('u1', 'open')],
    delegations: [],
    activity: { lastItemAt: 900_000, lastLedgerAt: 900_000 },
    ...overrides,
});

/** 把批推到「已达收批条件」：flow 走完（current null）+ WorkItem done + 无未收修改要求 */
export const readyBatch = (overrides: Partial<FlowLoopBatchSnapshot> = {}): FlowLoopBatchSnapshot =>
    batch({ flow: { current: null }, workItems: ['u1'], ...overrides });

export const readySnapshot = (overrides: Partial<FlowLoopTaskSnapshot> = {}): FlowLoopTaskSnapshot =>
    taskSnapshot({
        batches: [readyBatch()],
        workItems: [req('u1', 'done')],
        ...overrides,
    });

export const STALE = 30 * 60 * 1000;
