// store.ts —— 委派记录 + 回执的持久化端口（上层数据：work_delegations / work_delegation_events）。
//
// 依赖倒置：这里只定义「要存什么、怎么查」的接口与纯类型；SQL 实现由宿主
// （entity-runtime/db.ts 的 Store）提供，组合根（apps/diy）装配。
// 幂等键 `(parentTaskId, requestId)` 的唯一约束由持久化实现保证（落库，不是内存判重）。

/** 可等待值：端口方法允许同步实现（测试用内存 store）或异步实现（宿主 AsyncStore） */
export type MaybePromise<T> = T | Promise<T>;

export type DelegationStatus = 'creating' | 'active' | 'settled' | 'failed' | 'stopped';

/** 一条委派记录（父任务 + 父批 + 父WorkItem ↔ 子任务 + 子交付批） */
export interface DelegationRow {
    id: string;
    parentTaskId: string;
    parentBatchId: string | null;
    parentWorkItemId: string | null;
    childTaskId: string | null;
    childBatchId: string | null;
    requestId: string;
    /** CAS 并发版本（每次写 +1；与 artifactVersion 不是一回事） */
    revision: number;
    /** 执行尝试代号（失败重试 +1） */
    attempt: number;
    status: DelegationStatus;
    summary: string | null;
    createdAt: number;
    updatedAt: number;
    /**
     * 执行租约 id（`work_worker_leases.id`；批 11 / u42 PR-B）：新委派挂 worker 租约；
     * null/缺省 = 旧 child task 委派（历史 15 条只读保留）。可选：旧测试假对象不用凑齐它。
     */
    leaseId?: string | null;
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
    parentTaskId: string;
    parentBatchId?: string | null;
    parentWorkItemId?: string | null;
    childTaskId?: string | null;
    childBatchId?: string | null;
    requestId: string;
    attempt?: number;
    createdAt?: number;
}

export interface DelegationPatchInput {
    childTaskId?: string | null;
    childBatchId?: string | null;
    status?: DelegationStatus;
    summary?: string | null;
    /** attempt += n（失败重试时用） */
    attemptDelta?: number;
    updatedAt?: number;
    /** 挂到执行租约（PR-B）：spawn 成功后由宿主回写；null = 不挂 */
    leaseId?: string | null;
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
}

export interface DelegationListFilter {
    parentTaskId?: string;
    childTaskId?: string;
    status?: DelegationStatus;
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
    /** 插入一行；唯一键 `(parentTaskId, requestId)` 冲突时返回已存在的那行（created=false） */
    insertDelegation(input: DelegationInsertInput): MaybePromise<{ row: DelegationRow; created: boolean }>;
    delegationOf(id: string): MaybePromise<DelegationRow | undefined>;
    delegationByRequest(parentTaskId: string, requestId: string): MaybePromise<DelegationRow | undefined>;
    /** 按 created_at 正序 */
    listDelegations(filter?: DelegationListFilter): MaybePromise<DelegationRow[]>;
    /** CAS 更新：revison 不匹配（或 expectedRevision 给了但对不上）返回 undefined；成功则 revision+1 */
    updateDelegation(
        id: string,
        patch: DelegationPatchInput,
        expectedRevision?: number,
    ): MaybePromise<DelegationRow | undefined>;
    /** 追加回执：eventId 已存在返回已存在那行（created=false，幂等） */
    appendDelegationEvent(input: DelegationEventInput): MaybePromise<{ row: DelegationEventRow; created: boolean }>;
    /** 按 seq 正序 */
    listDelegationEvents(filter?: DelegationEventListFilter): MaybePromise<DelegationEventRow[]>;
}

/** 内存快照：委派服务的「同步读」视图（上下文贡献 / 目标解析是同步端口，必须 sync 答） */
export interface DelegationSnapshot {
    rows(): readonly DelegationRow[];
    replace(rows: readonly DelegationRow[]): void;
    upsert(row: DelegationRow): void;
    /** 子任务 → 最新一条委派（按 createdAt / attempt 取最新） */
    byChild(childTaskId: string): DelegationRow | undefined;
    /** 父任务 → 它的全部直接子委派（按 createdAt 正序） */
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
