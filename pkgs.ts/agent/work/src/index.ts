// index.ts — @diy-agent/work：高层应用逻辑（Work / WorkItem账本 / 事件 / 评审规则）。
//
// 2026-12-14（#73）从 `entity-runtime` 切出来的第一块域：它是**纯派生**（无 IO、无 store 调用），
// 所以能独立成包。切它的目的是让核心（对话循环 / 会话 / 上下文）**不认识** Work / workitem ——
// 核心要能 copy 出去当 lib，域不能跟着走。
//
// 2026-12-30 Work #281（Work 模型收敛）：没有 delegation / 独立租约表 —— 执行者是 Work 的属性（1:1），
// 关键节点变化统一落 `work_events`（类型见 `workEvents.ts`，持久化 `createWorkerStore` / `createWorkEventStore`
// 走 `./store` 子路径，同 WorkItem 账本）。
export * from './workItems.js';
export * from './artifacts.js';
export * from './flows.js';
export * from './steps.js';
export * from './stepSupervisor.js';
export * from './review.js';
export * from './watchRules.js';
export type {
    WorkEventRecord,
    WorkEventInput,
    WorkEventFilter,
    WorkReviewState,
} from './workEvents.js';
export { WORK_REVIEW_STATES, LEGACY_EXECUTOR_EVENT_KINDS, isExecutorEventKind } from './workEvents.js';
export type {
    ExecutorRecord,
    WorkerRecord,
    WorkerAssignInput,
    WorkerAssignResult,
    WorkerListFilter,
    WorkerWriteResult,
} from './worker.js';
