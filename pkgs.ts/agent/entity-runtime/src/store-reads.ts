// store-reads.ts —— **只读查询函数的注册表**（u11）：AsyncStore 的「读」口。
//
// 为什么要有这一层（2026-12-22 用户选「Store 整进程托管 + AsyncStore 门面」）：
//   · history.ts / usage.ts / turn-requests.ts 是**同步**函数（`db.prepare(...).get()`），
//     几十处语句散在 3000 行里；把它们逐条改成 async 端口要动 3000 行 + 70 处测试调用。
//   · 它们只是「读」—— 挂到 Store 所在的执行域上整段跑完最划算：
//       · inline：主进程里直接跑（与今天等价）；
//       · isolated：**在 store-worker 子进程里**跑（用 worker 握着的那条 sync 连接），
//         一条 IPC 往返带回整个结果 —— 慢查询卡的是 worker 不是主线程。
//   · 界面上的调用点只多一个 `await store.reads.historySearch(input)`。
//
// 注册表是「一份实现、两处用」：inline 与 worker 都调 `createStoreReads(db)`。
// 新增只读查询 = 在这里加一个方法（worker 按方法名通用分发，不需要改协议）。

import type { DbReader } from '@diy-agent/sqlite';

import {
    historyGet,
    historyMessages,
    historyOverview,
    historyRawMessages,
    historyRelated,
    historySearch,
    historySessionHistory,
    historyTimeline,
    type HistoryGetInput,
    type HistoryGetResult,
    type HistoryMessagesInput,
    type HistoryMessagesResult,
    type HistoryOverviewInput,
    type HistoryOverviewResult,
    type HistoryRawMessagesInput,
    type HistoryRawMessagesResult,
    type HistoryRelatedInput,
    type HistoryRelatedResult,
    type HistorySearchInput,
    type HistorySearchResult,
    type HistorySessionHistoryInput,
    type HistorySessionHistoryResult,
    type HistoryTimelineInput,
    type HistoryTimelineResult,
} from './history';
import {
    readCompactionRecallMetrics,
    readContextCompactions,
    type CompactionRecallQuery,
    type CompactionRecallReport,
    type ContextCompactionRow,
    type ContextCompactionsQuery,
} from './context-compactions';
import { readTurnRequests, type TurnRequestRow, type TurnRequestsQuery } from './turn-requests';
import { usageSummary, type UsageQuery, type UsageSummary } from './usage';

/** 只读查询集合（同步实现；绑定一条已开好的连接） */
export interface StoreReads {
    historyOverview(input: HistoryOverviewInput): HistoryOverviewResult;
    historySearch(input: HistorySearchInput, options?: { limitCap?: number }): HistorySearchResult;
    historyGet(input: HistoryGetInput, options?: { home?: string }): HistoryGetResult;
    historyRelated(input: HistoryRelatedInput): HistoryRelatedResult;
    historyMessages(input: HistoryMessagesInput): HistoryMessagesResult;
    historyRawMessages(input: HistoryRawMessagesInput): HistoryRawMessagesResult;
    historyTimeline(input: HistoryTimelineInput, options?: { home?: string }): HistoryTimelineResult;
    historySessionHistory(input: HistorySessionHistoryInput): HistorySessionHistoryResult;
    usageSummary(query?: UsageQuery): UsageSummary;
    turnRequests(query: TurnRequestsQuery): TurnRequestRow[];
    /** 压缩结算账（每次压缩一行；按 chat / bot / context 过滤） */
    contextCompactions(query?: ContextCompactionsQuery): ContextCompactionRow[];
    /** 压缩后召回指标（压缩后 N 轮内是否调了 history.timeline / messages） */
    compactionRecall(query?: CompactionRecallQuery): CompactionRecallReport;
}

/** 建一份绑定到某条同步连接的只读查询器（worker 用 `store.db`；inline 同进程也用它） */
export function createStoreReads(db: DbReader): StoreReads {
    return {
        historyOverview: (input) => historyOverview(db, input),
        historySearch: (input, options) => historySearch(db, input, options),
        historyGet: (input, options) => historyGet(db, input, options),
        historyRelated: (input) => historyRelated(db, input),
        historyMessages: (input) => historyMessages(db, input),
        historyRawMessages: (input) => historyRawMessages(db, input),
        historyTimeline: (input, options) => historyTimeline(db, input, options),
        historySessionHistory: (input) => historySessionHistory(db, input),
        usageSummary: (query) => usageSummary(db, query),
        turnRequests: (query) => readTurnRequests(db, query),
        contextCompactions: (query) => readContextCompactions(db, query ?? {}),
        compactionRecall: (query) => readCompactionRecallMetrics(db, query ?? {}),
    };
}

/** 异步门面的读口：每个方法返回 Promise（isolated 时跨 IPC） */
export type AsyncStoreReads = {
    [K in keyof StoreReads]: (...args: Parameters<StoreReads[K]>) => Promise<Awaited<ReturnType<StoreReads[K]>>>;
};
