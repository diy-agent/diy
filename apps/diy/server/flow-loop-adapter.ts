// flow-loop-adapter.ts —— 组合根适配：把 @diy-agent/flow-loop 的读端口 / 动作端口接到 diy 的账本与运行时上。
//
// 分工（对齐 Q3「规则吃纯快照输入，组合根注入读端口」）：
//   · 规则 / 监督器在 @diy-agent/flow-loop（纯逻辑，不 import entity-runtime / app）；
//   · 本文件把 AsyncStore 的只读查询拼成 FlowLoopWorkSnapshot（纯数据），并实现自动挡验收的
//     「再重读一次 + CAS 比对 + 落 store.acceptDoneWorkItems」；
//   · 通知通道 / 授权检查 / 事件订阅留在 app.ts。
//
// 2026-12-28 批（work_batches）退役：flow 游标在 Work 级（`work_works.flow_current`）——
// 快照只有 task + workItems + delegations，不再有 batches。
import {
    recheckAccept,
    recheckClose,
    type FlowLoopAcceptOutcome,
    type FlowLoopActionPort,
    type FlowLoopCloseOutcome,
    type FlowLoopContextSnapshot,
    type FlowLoopReaderPort,
    type FlowLoopWorkSnapshot,
} from '@diy-agent/flow-loop';
import { needsAttentionOutcome, type ApprovalMode, type BotOutcome, type FlowCatalog } from '@diy-agent/protocol';

/** 读端口要的最小账本行（结构类型：AsyncStore 的返回原样传得进来） */
export interface FlowLoopWorkRow {
    id: string;
    title: string;
    flowId?: string | null;
    flowCurrent?: string | null;
    approvalMode?: ApprovalMode | null;
    status: string;
    closedAt: number | null;
    /** 执行者（2026-12-30 执行者建模 v3：executor = worker_bot_id ?? owner_bot_id）；session 由 bot 反查（2026-12-31） */
    workerBotId?: string | null;
    ownerBotId?: string | null;
    reviewState?: string;
    updatedAt?: number;
}

export interface FlowLoopWorkItemRow {
    id: string;
    workitem: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

/** 宿主端口（app.ts 把 AsyncStore 的方法逐个透传进来；测试可给内存实现） */
export interface FlowLoopStorePort {
    listWorks(): Promise<readonly FlowLoopWorkRow[]>;
    workOf(workId: string): Promise<FlowLoopWorkRow | undefined>;
    /** 执行者 bot 反查它的单 session（agent_bots.domain_id；2026-12-31 合并 worker_session_id 后不再存列） */
    sessionOfBot(botId: string): Promise<string | null> | string | null;
    listWorkItems(workId: string): Promise<readonly FlowLoopWorkItemRow[]>;
    lastItemAtByChat(chatIds?: readonly string[]): Promise<Record<string, number>>;
    pendingAsksByChat(): Promise<Record<string, string[]>>;
    queuedByChat(): Promise<Record<string, number>>;
    /** 收掉这个 Work 下全部 done 的 WorkItem（返回被收掉的 id） */
    acceptDoneWorkItems(workId: string): Promise<string[]>;
    /** Work 级归档（close）：status=closed + closedAt + 清 pin；返回是否本次关掉（false = 早已关 / 不存在） */
    closeWork(workId: string): Promise<boolean>;
}

/** 执行者会话 activity 的统一装配（running / queued / broken 三项同源；worker-activity 同口径） */
export function buildExecutorActivity(input: {
    running: boolean;
    queued: number;
    outcome: BotOutcome | undefined;
}): { running: boolean; queued: number; broken: boolean } {
    return { running: input.running, queued: input.queued, broken: needsAttentionOutcome(input.outcome) };
}

export interface FlowLoopReaderDeps {
    store: FlowLoopStorePort;
    /** 现取的全局上下文（flow 目录 + 全局审批挡默认）—— thunk，改完立刻生效 */
    context: () => FlowLoopContextSnapshot;
    /**
     * 有活的 Work 任务 id（可选；组合根给一条轻 SQL 时只监督这些 + 绑了 flow 的任务）。
     * 不给 = 监督全部未关任务。
     */
    activeWorkIds?: () => Promise<readonly string[]>;
    /** 内存侧信号（不懒建房间，只看已激活 actor）：有轮在跑 */
    runningOf?: (workId: string) => boolean;
    /** 执行者会话 activity（running / queued / broken）—— 派生「在办」判据用 */
    executorActivityOf?: (input: {
        sessionId: string;
        botId: string;
    }) => Promise<{ running: boolean; queued: number; broken: boolean }>;
}

const maxOf = (values: readonly number[]): number => values.reduce((max, value) => (value > max ? value : max), 0);

export function createFlowLoopReader(deps: FlowLoopReaderDeps): FlowLoopReaderPort {
    const { store } = deps;
    return {
        listWorkIds: async () => {
            const works = await store.listWorks();
            const open = works.filter((work) => work.status !== 'closed' && work.closedAt === null);
            if (deps.activeWorkIds === undefined) return open.map((work) => work.id);
            const openIds = new Set(open.map((work) => work.id));
            const targeted = new Set<string>();
            for (const id of await deps.activeWorkIds()) {
                if (openIds.has(id)) targeted.add(id);
            }
            // 绑了 flow 的任务也要监督（模板失效 / 待评估要报给责任人）
            for (const work of open) {
                if ((work.flowId ?? null) !== null) targeted.add(work.id);
            }
            return [...targeted];
        },

        readWork: async (workId): Promise<FlowLoopWorkSnapshot | undefined> => {
            const work = await store.workOf(workId);
            if (work === undefined) return undefined;
            const [workItems, lastItem, pendingAsks, queued] = await Promise.all([
                store.listWorkItems(workId),
                store.lastItemAtByChat([workId]),
                store.pendingAsksByChat(),
                store.queuedByChat(),
            ]);
            // 执行者读模型（v3）：executor = worker_bot_id ?? owner_bot_id（无「未分配」态）
            const workerBotId = work.workerBotId ?? null;
            const ownerBotId = work.ownerBotId ?? null;
            const executorBotId = workerBotId ?? ownerBotId;
            const executorKind: 'worker' | 'owner' = workerBotId === null ? 'owner' : 'worker';
            // 执行者会话由 worker bot 反查（owner 自做没有独立的 worker 会话）
            const executorSessionId =
                workerBotId === null ? null : ((await store.sessionOfBot(workerBotId)) ?? null);
            const liveActivity =
                executorBotId !== null && executorSessionId !== null && deps.executorActivityOf !== undefined
                    ? await deps.executorActivityOf({ sessionId: executorSessionId, botId: executorBotId })
                    : undefined;
            const worker =
                executorBotId === null
                    ? null
                    : {
                          botId: executorBotId,
                          kind: executorKind,
                          sessionId: executorSessionId,
                          reviewState: work.reviewState ?? 'not_requested',
                          ...(liveActivity === undefined ? {} : { running: liveActivity.running }),
                          ...(liveActivity === undefined ? {} : { queued: liveActivity.queued }),
                          ...(liveActivity?.broken === true ? { broken: true } : {}),
                          updatedAt: work.updatedAt ?? 0,
                      };
            const lastItemAt = lastItem[workId];
            const askCount = pendingAsks[workId]?.length ?? 0;
            const queuedCount = queued[workId] ?? 0;
            const lastLedgerAt = maxOf([
                ...workItems.map((item) => item.updatedAt),
                ...(work.updatedAt == null ? [] : [work.updatedAt]),
            ]);
            const activity: FlowLoopWorkSnapshot['activity'] = {
                ...(lastItemAt === undefined ? {} : { lastItemAt }),
                ...(askCount > 0 ? { pendingAsks: askCount } : {}),
                ...(queuedCount > 0 ? { queued: queuedCount } : {}),
                ...(lastLedgerAt > 0 ? { lastLedgerAt } : {}),
                ...(deps.runningOf?.(workId) === true ? { running: true } : {}),
            };
            return {
                work: {
                    id: work.id,
                    title: work.title,
                    flowId: work.flowId ?? null,
                    flowCurrent: work.flowCurrent ?? null,
                    approvalMode: work.approvalMode ?? null,
                    closed: work.status === 'closed' || work.closedAt !== null,
                },
                workItems: workItems.map((item) => ({
                    id: item.id,
                    workitem: item.workitem,
                    status: item.status,
                    updatedAt: item.updatedAt,
                })),
                worker,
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
        accept: async ({ workId, expectedCas }): Promise<FlowLoopAcceptOutcome> => {
            const fresh = await deps.reader.readWork(workId);
            if (fresh === undefined) return { state: 'ineligible', reason: '任务不存在' };
            const context = deps.context();
            const recheck = recheckAccept({ snapshot: fresh, context, expectedCas });
            if (recheck.state === 'already-closed') return { state: 'already-closed' };
            if (recheck.state === 'cas-mismatch') return { state: 'cas-mismatch', reason: recheck.reason };
            if (recheck.state === 'ineligible') return { state: 'ineligible', reason: recheck.reason };
            try {
                const closed = await deps.store.acceptDoneWorkItems(workId);
                return { state: 'accepted', closed };
            } catch (cause) {
                return { state: 'error', reason: cause instanceof Error ? cause.message : String(cause) };
            }
        },
    };
}

/**
 * 自动挡归档动作端口（Work 级 close）：**落库前再重读一次 + 比 expectedCas**（CAS），才调 store.closeWork。
 */
export function createFlowLoopCloseAction(deps: {
    store: FlowLoopStorePort;
    reader: FlowLoopReaderPort;
    context: () => FlowLoopContextSnapshot;
}): NonNullable<FlowLoopActionPort['close']> {
    return async ({ workId, expectedCas }): Promise<FlowLoopCloseOutcome> => {
        const fresh = await deps.reader.readWork(workId);
        if (fresh === undefined) return { state: 'ineligible', reason: '任务不存在' };
        const context = deps.context();
        const recheck = recheckClose({ snapshot: fresh, context, expectedCas });
        if (recheck.state === 'already-closed') return { state: 'already-closed' };
        if (recheck.state === 'cas-mismatch') return { state: 'cas-mismatch', reason: recheck.reason };
        if (recheck.state === 'ineligible') return { state: 'ineligible', reason: recheck.reason };
        try {
            const closed = await deps.store.closeWork(workId);
            if (!closed) return { state: 'already-closed' };
            return { state: 'closed-work' };
        } catch (cause) {
            return { state: 'error', reason: cause instanceof Error ? cause.message : String(cause) };
        }
    };
}
