// flow-loop-adapter.ts —— 组合根适配：把 @diy-agent/flow-loop 的读端口 / 动作端口接到 diy 的账本与运行时上。
//
// 分工（对齐 Q3「规则吃纯快照输入，组合根注入读端口」）：
//   · 规则 / 监督器在 @diy-agent/flow-loop（纯逻辑，不 import entity-runtime / app）；
//   · 本文件把 AsyncStore 的只读查询拼成 FlowLoopTaskSnapshot（纯数据），并实现自动挡验收的
//     「再重读一次 + CAS 比对 + 落 store.acceptDoneWorkItems」；
//   · 通知通道 / 授权检查 / 事件订阅留在 app.ts。
//
// 2026-12-28 批（work_batches）退役：flow 游标在 Work 级（`work_tasks.flow_current`）——
// 快照只有 task + workItems + delegations，不再有 batches。
import {
    recheckAccept,
    recheckClose,
    type FlowLoopAcceptOutcome,
    type FlowLoopActionPort,
    type FlowLoopCloseOutcome,
    type FlowLoopContextSnapshot,
    type FlowLoopReaderPort,
    type FlowLoopTaskSnapshot,
} from '@diy-agent/flow-loop';
import type { ApprovalMode, FlowCatalog } from '@diy-agent/protocol';

/** 读端口要的最小账本行（结构类型：AsyncStore 的返回原样传得进来） */
export interface FlowLoopTaskRow {
    id: string;
    title: string;
    flowId?: string | null;
    flowCurrent?: string | null;
    approvalMode?: ApprovalMode | null;
    status: string;
    closedAt: number | null;
}

export interface FlowLoopWorkItemRow {
    id: string;
    workitem: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

export interface FlowLoopDelegationRow {
    id: string;
    childTaskId: string | null;
    leaseStatus: 'active' | 'released' | 'expired' | 'revoked' | null;
    reviewState: string;
    updatedAt: number;
}

/** 宿主端口（app.ts 把 AsyncStore 的方法逐个透传进来；测试可给内存实现） */
export interface FlowLoopStorePort {
    listTasks(): Promise<readonly FlowLoopTaskRow[]>;
    taskOf(taskId: string): Promise<FlowLoopTaskRow | undefined>;
    listWorkItems(taskId: string): Promise<readonly FlowLoopWorkItemRow[]>;
    listDelegations(filter: { parentTaskId: string }): Promise<readonly FlowLoopDelegationRow[]>;
    lastItemAtByChat(chatIds?: readonly string[]): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    queuedByChat(): Promise<Record<string, number>>;
    /** 收掉这个 Work 下全部 done 的 WorkItem（返回被收掉的 id） */
    acceptDoneWorkItems(taskId: string): Promise<string[]>;
    /** Work 级归档（close）：status=closed + closedAt + 清 pin；返回是否本次关掉（false = 早已关 / 不存在） */
    closeTask(taskId: string): Promise<boolean>;
}

export interface FlowLoopReaderDeps {
    store: FlowLoopStorePort;
    /** 现取的全局上下文（flow 目录 + 全局审批挡默认）—— thunk，改完立刻生效 */
    context: () => FlowLoopContextSnapshot;
    /**
     * 有活的 Work 任务 id（可选；组合根给一条轻 SQL 时只监督这些 + 绑了 flow 的任务）。
     * 不给 = 监督全部未关任务。
     */
    activeTaskIds?: () => Promise<readonly string[]>;
    /** 内存侧信号（不懒建房间，只看已激活 actor）：有轮在跑 */
    runningOf?: (taskId: string) => boolean;
}

const maxOf = (values: readonly number[]): number => values.reduce((max, value) => (value > max ? value : max), 0);

export function createFlowLoopReader(deps: FlowLoopReaderDeps): FlowLoopReaderPort {
    const { store } = deps;
    return {
        listTaskIds: async () => {
            const tasks = await store.listTasks();
            const open = tasks.filter((task) => task.status !== 'closed' && task.closedAt === null);
            if (deps.activeTaskIds === undefined) return open.map((task) => task.id);
            const openIds = new Set(open.map((task) => task.id));
            const targeted = new Set<string>();
            for (const id of await deps.activeTaskIds()) {
                if (openIds.has(id)) targeted.add(id);
            }
            // 绑了 flow 的任务也要监督（模板失效 / 待评估要报给责任人）
            for (const task of open) {
                if ((task.flowId ?? null) !== null) targeted.add(task.id);
            }
            return [...targeted];
        },

        readTask: async (taskId): Promise<FlowLoopTaskSnapshot | undefined> => {
            const task = await store.taskOf(taskId);
            if (task === undefined) return undefined;
            const [workItems, delegations, lastItem, pendingAsks, queued] = await Promise.all([
                store.listWorkItems(taskId),
                store.listDelegations({ parentTaskId: taskId }),
                store.lastItemAtByChat([taskId]),
                store.pendingAsksByChat(),
                store.queuedByChat(),
            ]);
            const lastItemAt = lastItem[taskId];
            const askCount = pendingAsks[taskId]?.length ?? 0;
            const queuedCount = queued[taskId] ?? 0;
            const lastLedgerAt = maxOf([
                ...workItems.map((item) => item.updatedAt),
                ...delegations.map((row) => row.updatedAt),
            ]);
            const activity: FlowLoopTaskSnapshot['activity'] = {
                ...(lastItemAt === undefined ? {} : { lastItemAt }),
                ...(askCount > 0 ? { pendingAsks: askCount } : {}),
                ...(queuedCount > 0 ? { queued: queuedCount } : {}),
                ...(lastLedgerAt > 0 ? { lastLedgerAt } : {}),
                ...(deps.runningOf?.(taskId) === true ? { running: true } : {}),
            };
            return {
                task: {
                    id: task.id,
                    title: task.title,
                    flowId: task.flowId ?? null,
                    flowCurrent: task.flowCurrent ?? null,
                    approvalMode: task.approvalMode ?? null,
                    closed: task.status === 'closed' || task.closedAt !== null,
                },
                workItems: workItems.map((item) => ({
                    id: item.id,
                    workitem: item.workitem,
                    status: item.status,
                    updatedAt: item.updatedAt,
                })),
                delegations: delegations.map((row) => ({
                    id: row.id,
                    childTaskId: row.childTaskId,
                    leaseStatus: row.leaseStatus,
                    reviewState: row.reviewState,
                    updatedAt: row.updatedAt,
                })),
                activity,
            };
        },

        readContext: async () => deps.context(),
    };
}

/**
 * 自动挡动作端口：**落库前再重读一次 + 比 expectedCas**（CAS），才调 store.acceptDoneWorkItems。
 */
export function createFlowLoopAcceptAction(deps: {
    store: FlowLoopStorePort;
    reader: FlowLoopReaderPort;
    context: () => FlowLoopContextSnapshot;
}): FlowLoopActionPort {
    return {
        accept: async ({ taskId, expectedCas }): Promise<FlowLoopAcceptOutcome> => {
            const fresh = await deps.reader.readTask(taskId);
            if (fresh === undefined) return { state: 'ineligible', reason: '任务不存在' };
            const context = deps.context();
            const recheck = recheckAccept({ snapshot: fresh, context, expectedCas });
            if (recheck.state === 'already-closed') return { state: 'already-closed' };
            if (recheck.state === 'cas-mismatch') return { state: 'cas-mismatch', reason: recheck.reason };
            if (recheck.state === 'ineligible') return { state: 'ineligible', reason: recheck.reason };
            try {
                const closed = await deps.store.acceptDoneWorkItems(taskId);
                return { state: 'accepted', closed };
            } catch (cause) {
                return { state: 'error', reason: cause instanceof Error ? cause.message : String(cause) };
            }
        },
    };
}

/**
 * 自动挡归档动作端口（Work 级 close）：**落库前再重读一次 + 比 expectedCas**（CAS），才调 store.closeTask。
 */
export function createFlowLoopCloseAction(deps: {
    store: FlowLoopStorePort;
    reader: FlowLoopReaderPort;
    context: () => FlowLoopContextSnapshot;
}): NonNullable<FlowLoopActionPort['close']> {
    return async ({ taskId, expectedCas }): Promise<FlowLoopCloseOutcome> => {
        const fresh = await deps.reader.readTask(taskId);
        if (fresh === undefined) return { state: 'ineligible', reason: '任务不存在' };
        const context = deps.context();
        const recheck = recheckClose({ snapshot: fresh, context, expectedCas });
        if (recheck.state === 'already-closed') return { state: 'already-closed' };
        if (recheck.state === 'cas-mismatch') return { state: 'cas-mismatch', reason: recheck.reason };
        if (recheck.state === 'ineligible') return { state: 'ineligible', reason: recheck.reason };
        try {
            const closed = await deps.store.closeTask(taskId);
            if (!closed) return { state: 'already-closed' };
            return { state: 'closed-work' };
        } catch (cause) {
            return { state: 'error', reason: cause instanceof Error ? cause.message : String(cause) };
        }
    };
}
