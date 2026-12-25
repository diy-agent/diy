// flow-loop-adapter.ts —— 组合根适配：把 @diy-agent/flow-loop 的读端口 / 动作端口接到 diy2 的账本与运行时上。
//
// 分工（对齐 Q3「规则吃纯快照输入，组合根注入读端口」）：
//   · 规则 / 监督器在 @diy-agent/flow-loop（纯逻辑，不 import entity-runtime / app）；
//   · 本文件把 AsyncStore 的只读查询拼成 FlowLoopTaskSnapshot（纯数据），并实现自动挡 accept 的
//     「再重读一次 + CAS 比对 + 落 store.acceptBatch」；
//   · 通知通道 / 授权检查 / 事件订阅留在 app.ts（那里才拿得到 actor / subagent / 审批挡）。
import {
    recheckAccept,
    type FlowLoopAcceptOutcome,
    type FlowLoopActionPort,
    type FlowLoopContextSnapshot,
    type FlowLoopLoopEndSnapshot,
    type FlowLoopReaderPort,
    type FlowLoopTaskSnapshot,
} from '@diy-agent/flow-loop';
import type { ApprovalMode, BatchFlowState, BatchStatus, FlowCatalog } from '@diy-agent/protocol';

/** 读端口要的最小账本行（结构类型：AsyncStore 的返回原样传得进来） */
export interface FlowLoopTaskRow {
    id: string;
    title: string;
    flowId?: string | null;
    approvalMode?: ApprovalMode | null;
    status: string;
    closedAt: number | null;
}

export interface FlowLoopBatchRow {
    id: string;
    title: string;
    flow: BatchFlowState | null;
    requirements: readonly string[];
    notes: readonly { id: string; text: string; state: 'todo' | 'check' | 'done' }[];
    status: BatchStatus;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
    closedReason: string | null;
}

export interface FlowLoopRequirementRow {
    id: string;
    requirement: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

export interface FlowLoopDelegationRow {
    id: string;
    childTaskId: string | null;
    status: string;
    updatedAt: number;
}

/** 宿主端口（app.ts 把 AsyncStore 的方法逐个透传进来；测试可给内存实现） */
export interface FlowLoopStorePort {
    listTasks(): Promise<readonly FlowLoopTaskRow[]>;
    taskOf(taskId: string): Promise<FlowLoopTaskRow | undefined>;
    listBatches(taskId: string): Promise<readonly FlowLoopBatchRow[]>;
    listRequirements(taskId: string): Promise<readonly FlowLoopRequirementRow[]>;
    listDelegations(filter: { parentTaskId: string }): Promise<readonly FlowLoopDelegationRow[]>;
    lastItemAtByChat(chatIds?: readonly string[]): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    queuedByChat(): Promise<Record<string, number>>;
    acceptBatch(
        taskId: string,
        batchId: string,
        flow: { catalog: FlowCatalog | null | undefined; taskFlowId: string | null | undefined },
    ): Promise<{ batch: unknown; closed: string[] }>;
}

export interface FlowLoopReaderDeps {
    store: FlowLoopStorePort;
    /** 现取的全局上下文（flow 目录 + 全局审批挡默认）—— thunk，改完立刻生效 */
    context: () => FlowLoopContextSnapshot;
    /**
     * 有未收批的任务 id（可选；组合根给一条轻 SQL 时只监督这些 + 绑了 flow 的任务）。
     * 不给 = 监督全部未关任务（可能扫到很多不相干的房间）—— 事件触发频繁时建议给。
     */
    openBatchTaskIds?: () => Promise<readonly string[]>;
    /** 内存侧信号（不懒建房间，只看已激活 actor）：有轮在跑 */
    runningOf?: (taskId: string) => boolean;
    /** 最近一次 loop 退出事实（app.ts 在 emit 里采集） */
    lastLoopEndOf?: (taskId: string) => FlowLoopLoopEndSnapshot | undefined;
}

const maxOf = (values: readonly number[]): number => values.reduce((max, value) => (value > max ? value : max), 0);

export function createFlowLoopReader(deps: FlowLoopReaderDeps): FlowLoopReaderPort {
    const { store } = deps;
    return {
        listTaskIds: async () => {
            const tasks = await store.listTasks();
            const open = tasks.filter((task) => task.status !== 'closed' && task.closedAt === null);
            if (deps.openBatchTaskIds === undefined) return open.map((task) => task.id);
            const openIds = new Set(open.map((task) => task.id));
            const targeted = new Set<string>();
            for (const id of await deps.openBatchTaskIds()) {
                if (openIds.has(id)) targeted.add(id);
            }
            // 绑了 flow 但没在办批的任务也要监督（模板失效 / 待评估要报给责任人）
            for (const task of open) {
                if ((task.flowId ?? null) !== null) targeted.add(task.id);
            }
            return [...targeted];
        },

        readTask: async (taskId): Promise<FlowLoopTaskSnapshot | undefined> => {
            const task = await store.taskOf(taskId);
            if (task === undefined) return undefined;
            const [batches, requirements, delegations, lastItem, pendingAsks, queued] = await Promise.all([
                store.listBatches(taskId),
                store.listRequirements(taskId),
                store.listDelegations({ parentTaskId: taskId }),
                store.lastItemAtByChat([taskId]),
                store.pendingAsksByChat(),
                store.queuedByChat(),
            ]);
            const lastItemAt = lastItem[taskId];
            const askCount = pendingAsks[taskId]?.length ?? 0;
            const queuedCount = queued[taskId] ?? 0;
            const lastLedgerAt = maxOf([
                ...batches.map((batch) => batch.updatedAt),
                ...requirements.map((item) => item.updatedAt),
                ...delegations.map((row) => row.updatedAt),
            ]);
            const lastLoopEnd = deps.lastLoopEndOf?.(taskId);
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
                    approvalMode: task.approvalMode ?? null,
                    closed: task.status === 'closed' || task.closedAt !== null,
                },
                batches: batches.map((batch) => ({
                    id: batch.id,
                    title: batch.title,
                    closedAt: batch.closedAt,
                    closedReason: batch.closedReason,
                    flow: batch.flow,
                    requirements: [...batch.requirements],
                    notes: batch.notes.map((note) => ({ id: note.id, text: note.text, state: note.state })),
                    status: batch.status,
                    createdAt: batch.createdAt,
                    updatedAt: batch.updatedAt,
                })),
                requirements: requirements.map((item) => ({
                    id: item.id,
                    requirement: item.requirement,
                    status: item.status,
                    updatedAt: item.updatedAt,
                })),
                delegations: delegations.map((row) => ({
                    id: row.id,
                    childTaskId: row.childTaskId,
                    status: row.status,
                    updatedAt: row.updatedAt,
                })),
                activity,
                ...(lastLoopEnd === undefined ? {} : { lastLoopEnd }),
            };
        },

        readContext: async () => deps.context(),
    };
}

/**
 * 自动挡动作端口：**落库前再重读一次 + 比 expectedCas**（CAS），才调 store.acceptBatch。
 * 重读不通过（already-closed / cas-mismatch / ineligible）一律不写，把结果原样报回监督器。
 */
export function createFlowLoopAcceptAction(deps: {
    store: FlowLoopStorePort;
    reader: FlowLoopReaderPort;
    context: () => FlowLoopContextSnapshot;
}): FlowLoopActionPort {
    return {
        accept: async ({ taskId, batchId, expectedCas }): Promise<FlowLoopAcceptOutcome> => {
            const fresh = await deps.reader.readTask(taskId);
            if (fresh === undefined) return { state: 'ineligible', reason: '任务不存在' };
            const context = deps.context();
            const recheck = recheckAccept({ snapshot: fresh, context, batchId, expectedCas });
            if (recheck.state === 'already-closed') return { state: 'already-closed' };
            if (recheck.state === 'not-found') return { state: 'ineligible', reason: recheck.reason };
            if (recheck.state === 'cas-mismatch') return { state: 'cas-mismatch', reason: recheck.reason };
            if (recheck.state === 'ineligible') return { state: 'ineligible', reason: recheck.reason };
            try {
                const result = await deps.store.acceptBatch(taskId, batchId, {
                    catalog: context.catalog,
                    taskFlowId: fresh.task.flowId,
                });
                return { state: 'accepted', closed: result.closed };
            } catch (cause) {
                return { state: 'error', reason: cause instanceof Error ? cause.message : String(cause) };
            }
        },
    };
}
