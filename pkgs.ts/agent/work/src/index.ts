// index.ts — @diy-agent/work：高层应用逻辑（任务 / WorkItem账本 / 批次）。
//
// 2026-12-14（#73）从 `entity-runtime` 切出来的第一块域：它是**纯派生**（无 IO、无 store 调用），
// 所以能独立成包。切它的目的是让核心（对话循环 / 会话 / 上下文）**不认识** task / workitem / batch ——
// 核心要能 copy 出去当 lib，域不能跟着走。
export * from './workItems.js';
export * from './artifacts.js';
export * from './flows.js';
// 租约的纯类型 / 常量（实现 `createWorkerLeaseStore` 走 `./store` 子路径，同 WorkItem 账本）
export {
    WORKER_LEASE_STATUSES,
    WORKER_LEASE_TTL_MS,
    type WorkerLeaseStatus,
    type WorkerLeaseRecord,
    type WorkerLeaseAcquireInput,
    type WorkerLeaseListFilter,
    type WorkerLeaseWriteResult,
} from './leases.js';
