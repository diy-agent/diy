// store.ts —— 委派记录 + 回执的持久化端口（上层数据：work_delegations / work_delegation_events）。
//
// 模型（2026-12-29 u1 / C1 薄叠加）：
//   · `work_worker_leases` = 执行事实（Work 级锁：谁在做、TTL、fencing token）；
//   · `work_delegations`  = 可选评审/回执叠加：挂在 lease 上（**Lease 1:N Delegation** ——
//     一张 Work 级租约可覆盖多条 WorkItem 的委派评审，不给 lease_id 加唯一约束）；
//   · 幂等键 `(leaseId, requestId)`（落库唯一约束）；requestId 留在这里，不挪到 lease；
//   · `review_state` 是评审态投影（not_requested / pending / approved / rejected / merged / abandoned），
//     不再与 lease 状态互抄；`work_delegation_events` 是审计历史（每次状态变化与事件同事务落库）。
//
// 依赖倒置：这里只定义「要存什么、怎么查」的接口与纯类型；SQL 实现由宿主
// （entity-runtime/db.ts 的 Store）提供，组合根（apps/diy）装配。
// 父 Work（parentTaskId）与子 session（childTaskId）不落 work_delegations 列 ——
// 一律由持久化实现按 lease_id 关联 `work_worker_leases`（lease.work_id / lease.session_id）投影出来。

/** 可等待值：端口方法允许同步实现（测试用内存 store）或异步实现（宿主 AsyncStore） */
export type MaybePromise<T> = T | Promise<T>;

/**
 * 评审态（投影，当前值；不是 lease 执行状态）：
 *   · not_requested —— 还没发起评审（含刚建 / 直接交付没请审）
 *   · pending       —— 子交了可审版本，等父复核
 *   · approved      —— 父复核通过（最新一版）
 *   · rejected      —— 父打回（等子返工后重新请审）
 *   · merged        —— 子回报已按授权合入（评审周期完成）
 *   · abandoned     —— 评审没走完就收口（父回收且无最终结论 / 历史死记录数据修正）
 */
export type DelegationReviewState = 'not_requested' | 'pending' | 'approved' | 'rejected' | 'merged' | 'abandoned';

export const DELEGATION_REVIEW_STATES: readonly DelegationReviewState[] = [
    'not_requested',
    'pending',
    'approved',
    'rejected',
    'merged',
    'abandoned',
];

/** 租约状态（只读投影：来自 work_worker_leases.status —— 执行事实，不归委派写） */
export type DelegationLeaseStatus = 'active' | 'released' | 'expired' | 'revoked';

/**
 * 一条委派记录（挂在执行租约上的评审/回执叠加）。
 *
 * `parentTaskId` / `childTaskId` / `leaseStatus` 是**只读投影**（不是 work_delegations 的列）：
 * 由持久化实现按 `lease_id` 关联 `work_worker_leases` 得出（lease.work_id / lease.session_id / lease.status）。
 */
export interface DelegationRow {
    id: string;
    /** 执行租约 id（`work_worker_leases.id`；NOT NULL） */
    leaseId: string;
    /** 只读投影：lease.work_id（父 Work） */
    parentTaskId: string;
    /** 只读投影：lease.session_id（worker session；历史/异常行可为 null） */
    childTaskId: string | null;
    /** 只读投影：lease.status（执行事实；评审不因它终态而拒绝迟到评审） */
    leaseStatus: DelegationLeaseStatus | null;
    parentWorkItemId: string | null;
    requestId: string;
    /** CAS 并发版本（每次评审态 / attempt 变更 +1；与 artifactVersion 不是一回事） */
    revision: number;
    /** 执行尝试代号（= 该 Work 的租约 fencing token；重派一次 +1） */
    attempt: number;
    /** 评审态（投影，当前值） */
    reviewState: DelegationReviewState;
    createdAt: number;
    updatedAt: number;
}

/** 一条回执 / inbox 事件（子 → 父回执 + 父 → 子指令都落这张 append-only 表；eventId 唯一 → 重复事件幂等） */
export interface DelegationEventRow {
    seq: number;
    eventId: string;
    delegationId: string;
    parentTaskId: string;
    /** 回执：`review-request` / `blocked` / `settled` / `failed` / `stopped` / `merged`；指令：`review-approved` / `reject` / `merge-authorized` / `reclaimed` */
    kind: string;
    replyTo: string | null;
    /** 实际复核的产物版本（与 revision 不混用） */
    artifactVersion: number | null;
    attempt: number;
    at: number;
    data: Record<string, unknown> | null;
}

export interface DelegationInsertInput {
    id: string;
    /** 执行租约 id（必填；父 Work / 子 session 从租约投影） */
    leaseId: string;
    parentWorkItemId?: string | null;
    requestId: string;
    /** 默认 = 该租约的 fencing token（执行尝试号） */
    attempt?: number;
    createdAt?: number;
}

export interface DelegationEventInput {
    eventId: string;
    delegationId: string;
    parentTaskId: string;
    kind: string;
    replyTo?: string | null;
    artifactVersion?: number | null;
    attempt: number;
    at: number;
    data?: Record<string, unknown> | null;
    /**
     * 本次事件要落到委派行的下一个评审态（与事件**同一事务**写；事件幂等命中 / created=false 时不改）。
     * 不给 = 这次事件不改评审态（如 settled / failed / blocked / merge-authorized）。
     */
    reviewState?: DelegationReviewState;
}

export interface DelegationListFilter {
    /** 按 lease.work_id 筛（父 Work） */
    parentTaskId?: string;
    /** 按 lease.session_id 筛（子 session） */
    childTaskId?: string;
    leaseId?: string;
    reviewState?: DelegationReviewState;
}

export interface DelegationEventListFilter {
    parentTaskId?: string;
    delegationId?: string;
    /** 只取 seq > sinceSeq 的（inbox 增量） */
    sinceSeq?: number;
    limit?: number;
}

/** 持久化端口（宿主实现；所有方法可同步可异步） */
export interface DelegationStorePort {
    /** 插入一行；唯一键 `(leaseId, requestId)` 冲突时返回已存在的那行（created=false） */
    insertDelegation(input: DelegationInsertInput): MaybePromise<{ row: DelegationRow; created: boolean }>;
    delegationOf(id: string): MaybePromise<DelegationRow | undefined>;
    /** 按 (父 Work, requestId) 查最新一条（按 created_at 倒序；经 lease 关联出 Work） */
    delegationByRequest(parentTaskId: string, requestId: string): MaybePromise<DelegationRow | undefined>;
    /** 按 created_at 正序 */
    listDelegations(filter?: DelegationListFilter): MaybePromise<DelegationRow[]>;
    /**
     * 追加回执（event_id 唯一：已存在返回已存在那行，created=false，不改评审态）；
     * 新建且带 `reviewState` 时，同一事务里同时更新 work_delegations.review_state（+revision/updated_at）。
     */
    appendDelegationEvent(input: DelegationEventInput): MaybePromise<{ row: DelegationEventRow; created: boolean }>;
    /** 按 seq 正序 */
    listDelegationEvents(filter?: DelegationEventListFilter): MaybePromise<DelegationEventRow[]>;
}

/** 内存快照：委派服务的「同步读」视图（上下文贡献 / 目标解析是同步端口，必须 sync 答） */
export interface DelegationSnapshot {
    rows(): readonly DelegationRow[];
    replace(rows: readonly DelegationRow[]): void;
    upsert(row: DelegationRow): void;
    /** 子 session → 最新一条委派（按 createdAt / attempt 取最新） */
    byChild(childTaskId: string): DelegationRow | undefined;
    /** 父 Work → 它的全部子委派（按 createdAt 正序） */
    childrenOf(parentTaskId: string): DelegationRow[];
}

export function createDelegationSnapshot(): DelegationSnapshot {
    let list: DelegationRow[] = [];
    const latestOf = (items: readonly DelegationRow[]): DelegationRow | undefined => {
        if (items.length === 0) return undefined;
        return [...items].sort((a, b) => a.createdAt - b.createdAt || a.attempt - b.attempt).at(-1);
    };
    return {
        rows: () => list,
        replace: (rows) => {
            list = [...rows];
        },
        upsert: (row) => {
            const index = list.findIndex((item) => item.id === row.id);
            if (index < 0) list.push(row);
            else list[index] = row;
        },
        byChild: (childTaskId) => latestOf(list.filter((row) => row.childTaskId === childTaskId)),
        childrenOf: (parentTaskId) =>
            list.filter((row) => row.parentTaskId === parentTaskId).sort((a, b) => a.createdAt - b.createdAt),
    };
}
