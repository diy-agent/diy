import type { Migration, MigrationRuntime } from './types.js';

/**
 * 委派收为 C1 薄叠加（2026-12-29，Work #256 u1）：
 *
 *   `work_worker_leases` = 执行事实（Work 级锁）；`work_delegations` = 挂在 lease 上的可选评审/回执叠加。
 *   关系允许 **Lease 1:N Delegation**（不给 lease_id 加唯一约束）；幂等键改 `UNIQUE(lease_id, request_id)`。
 *
 * 做四件事（幂等）：
 *   1. 重建 `work_delegations`：
 *      · 删重复/空列：`parent_task_id`（= lease.work_id）、`child_task_id`（= lease.session_id，旧语义残留）、
 *        `parent_batch_id` / `child_batch_id`（批模型已退役，全 NULL）、`summary`（全 NULL、无读方）；
 *      · 留：`id` / `lease_id`（NOT NULL）/ `parent_workitem_id` / `request_id` / `revision` / `attempt` /
 *        `created_at` / `updated_at`，新增评审态 `review_state`（值域 CHECK）；
 *      · 唯一约束 `(lease_id, request_id)`；索引 `work_delegations_lease(lease_id, created_at)`。
 *      父 Work / 子 session 从此按 lease 关联投影（不落重复列）。
 *   2. `status`（creating/active/settled/failed/stopped，执行态投影）→ `review_state`（评审态投影）：
 *      不再与 lease 状态互抄。映射规则（按当前 attempt 的事件 seq 顺序喂，与
 *      @diy-agent/delegation 的 reviewStateTransition 同一份规则；migration 包零领域依赖，故就地实现）：
 *        · review-request → pending；review-approved → approved；reject → rejected；merged → merged；
 *        · reclaimed → 还没结论（not_requested / pending）记 abandoned，已有 approved 等保留；回收后封口
 *          （迟到事件只落审计不改评审态）；merged / abandoned 终态短路；
 *        · 其它事件（blocked / settled / failed / stopped / merge-authorized）不改评审态。
 *   3. 数据修正（22 条历史 active 里的死记录等，逐条按「事件 + 交付 + 租约终态」核查，不机械标 abandoned）：
 *        · 有事件的按 §2 事件序列定（如 reject→review-approved = approved；reject→review-request = pending）；
 *        · **0 事件 + 租约终态（非 active）+ 无交付** → abandoned（worker 从没回过任何回执的死的 active）；
 *        · **0 事件 + 租约终态 + 有交付** → not_requested（交付了但评审从没发起；显式映射，不标 abandoned）；
 *        · **租约 active** → 保持 not_requested。
 *      「有交付」判据：该委派 `parent_workitem_id` 指向的 WorkItem 的 `deliverable` 非空且不是
 *      迁移 153 的历史回填占位（`（历史回填）…`）。
 *   4. `work_delegation_events` 原样保留（append-only 审计历史，121 行真实回执不动）。
 *
 * 不动其余表；幂等：重跑先看新列在不在，在就跳过。
 */
type ReviewState = 'not_requested' | 'pending' | 'approved' | 'rejected' | 'merged' | 'abandoned';

const TERMINAL: ReadonlySet<ReviewState> = new Set(['merged', 'abandoned']);
const BACKFILL_PREFIX = '（历史回填）';

/** 与 @diy-agent/delegation 的 reviewStateTransition 同规则（纯函数；就地一份避免领域依赖） */
function nextReviewState(current: ReviewState, kind: string, sealed: boolean): ReviewState {
    if (TERMINAL.has(current)) return current;
    if (sealed) return current;
    switch (kind) {
        case 'review-request':
            return 'pending';
        case 'review-approved':
            return 'approved';
        case 'reject':
            return 'rejected';
        case 'merged':
            return 'merged';
        case 'reclaimed':
            return current === 'not_requested' || current === 'pending' ? 'abandoned' : current;
        default:
            return current;
    }
}

/** 从该委派当前 attempt 的事件投影评审态；返回 { state, eventCount } */
function projectFromEvents(
    events: ReadonlyArray<{ kind: string; attempt: number; seq: number }>,
    attempt: number,
): { state: ReviewState; eventCount: number } {
    const relevant = events
        .filter((event) => event.attempt === attempt)
        .slice()
        .sort((a, b) => a.seq - b.seq);
    let state: ReviewState = 'not_requested';
    let sealed = false;
    for (const event of relevant) {
        state = nextReviewState(state, event.kind, sealed);
        if (TERMINAL.has(state)) break;
        if (event.kind === 'reclaimed') sealed = true;
    }
    return { state, eventCount: relevant.length };
}

export const migration: Migration = {
    id: 'delegation-review-state',
    title: '委派收为 C1 薄叠加：Lease 1:N · 删重复/空列 · review_state 评审态（+ 历史死记录数据修正）',
    plan: {
        from: 'work_delegations（parent_task_id / child_task_id / parent_batch_id / child_batch_id / summary + status + 唯一 (parent_task_id, request_id)）',
        to: 'work_delegations（lease_id NOT NULL · parent_workitem_id · request_id · attempt · review_state）· 唯一 (lease_id, request_id) · Lease 1:N',
        note: '重建表搬行 + 按事件/交付/租约终态修正 review_state；work_delegation_events 原样保留（审计历史）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_delegations')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_delegations').get() as { n: number }).n
                : 0,
    },
    done: (rt) => {
        if (!rt.hasTable('work_delegations')) return false;
        const cols = rt.columns('work_delegations');
        return (
            cols.has('review_state') &&
            cols.has('lease_id') &&
            !cols.has('parent_task_id') &&
            !cols.has('child_task_id') &&
            !cols.has('parent_batch_id') &&
            !cols.has('child_batch_id') &&
            !cols.has('summary')
        );
    },
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_delegations')) return;
            const cols = rt.columns('work_delegations');
            if (cols.has('review_state') && !cols.has('parent_task_id')) return;
            if (!cols.has('parent_task_id') || !cols.has('child_task_id')) {
                throw new Error('work_delegations 结构不符（缺旧列）：迁移 154 期望 145/149/153 之后的旧形态');
            }

            const rows = rt.db
                .prepare(
                    'SELECT d.*, l.status AS lease_status, l.work_id AS lease_work_id, l.session_id AS lease_session_id ' +
                        'FROM work_delegations d LEFT JOIN work_worker_leases l ON l.id = d.lease_id ' +
                        'ORDER BY d.rowid ASC',
                )
                .all() as Array<Record<string, unknown>>;

            const eventsOf = rt.db.prepare(
                'SELECT seq, kind, attempt FROM work_delegation_events WHERE delegation_id = ? ORDER BY seq ASC',
            );
            const deliveryOf = rt.db.prepare('SELECT deliverable FROM work_items WHERE task_id = ? AND id = ?');

            type NewRow = {
                id: string;
                lease_id: string;
                parent_workitem_id: string | null;
                request_id: string;
                revision: number;
                attempt: number;
                review_state: ReviewState;
                created_at: number;
                updated_at: number;
            };
            const next: NewRow[] = [];
            const stats: Record<ReviewState, number> = {
                not_requested: 0,
                pending: 0,
                approved: 0,
                rejected: 0,
                merged: 0,
                abandoned: 0,
            };

            for (const row of rows) {
                const id = String(row['id']);
                const leaseId =
                    row['lease_id'] === null || row['lease_id'] === undefined ? '' : String(row['lease_id']);
                if (leaseId === '' || row['lease_work_id'] === null || row['lease_work_id'] === undefined) {
                    throw new Error(
                        `work_delegations ${id} 没有可用 lease（lease_id=${leaseId}）：先跑 153 legacy-work-migrate 补齐租约`,
                    );
                }
                const attempt = Number(row['attempt'] ?? 1);
                const events = eventsOf.all(id) as Array<{ seq: number; kind: string; attempt: number }>;
                const projected = projectFromEvents(events, attempt);
                let reviewState = projected.state;
                if (projected.eventCount === 0) {
                    // 历史 status=active 的死记录修正：0 事件 + 租约终态 + 无交付 → abandoned；
                    // 0 事件 + 租约终态 + 有交付 → not_requested（交付存在但评审从没发起，显式映射）；
                    // 租约 active → not_requested。
                    const leaseStatus =
                        row['lease_status'] === null || row['lease_status'] === undefined
                            ? ''
                            : String(row['lease_status']);
                    if (leaseStatus !== '' && leaseStatus !== 'active') {
                        const wi = row['parent_workitem_id'];
                        let hasDelivery = false;
                        if (wi !== null && wi !== undefined && String(wi) !== '') {
                            const item = deliveryOf.get(String(row['lease_work_id']), String(wi)) as
                                | { deliverable?: string | null }
                                | undefined;
                            const text = (item?.deliverable ?? '').trim();
                            hasDelivery = text !== '' && !text.startsWith(BACKFILL_PREFIX);
                        }
                        reviewState = hasDelivery ? 'not_requested' : 'abandoned';
                    }
                }
                const parentWi = row['parent_workitem_id'];
                next.push({
                    id,
                    lease_id: leaseId,
                    parent_workitem_id:
                        parentWi === null || parentWi === undefined || String(parentWi) === ''
                            ? null
                            : String(parentWi),
                    request_id: String(row['request_id']),
                    revision: Number(row['revision'] ?? 1),
                    attempt,
                    review_state: reviewState,
                    created_at: Number(row['created_at'] ?? 0),
                    updated_at: Number(row['updated_at'] ?? 0),
                });
                stats[reviewState] += 1;
            }

            // 重建表：删重复/空列 + 加 review_state + 唯一键改 (lease_id, request_id)（Lease 1:N）
            rt.db.exec(`
                DROP TABLE IF EXISTS work_delegations_v2;
                CREATE TABLE work_delegations_v2 (
                    id                 TEXT PRIMARY KEY,
                    lease_id           TEXT NOT NULL,
                    parent_workitem_id TEXT,
                    request_id         TEXT NOT NULL,
                    revision           INTEGER NOT NULL DEFAULT 1,
                    attempt            INTEGER NOT NULL DEFAULT 1,
                    review_state       TEXT NOT NULL DEFAULT 'not_requested'
                        CHECK (review_state IN ('not_requested','pending','approved','rejected','merged','abandoned')),
                    created_at         INTEGER NOT NULL,
                    updated_at         INTEGER NOT NULL,
                    UNIQUE (lease_id, request_id)
                );
            `);
            const insert = rt.db.prepare(
                'INSERT INTO work_delegations_v2 ' +
                    '(id, lease_id, parent_workitem_id, request_id, revision, attempt, review_state, created_at, updated_at) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?)',
            );
            for (const row of next) {
                insert.run(
                    row.id,
                    row.lease_id,
                    row.parent_workitem_id,
                    row.request_id,
                    row.revision,
                    row.attempt,
                    row.review_state,
                    row.created_at,
                    row.updated_at,
                );
            }
            rt.db.exec(`
                DROP TABLE work_delegations;
                ALTER TABLE work_delegations_v2 RENAME TO work_delegations;
                DROP INDEX IF EXISTS work_delegations_parent;
                DROP INDEX IF EXISTS work_delegations_child;
                CREATE INDEX IF NOT EXISTS work_delegations_lease ON work_delegations(lease_id, created_at);
            `);
            rt.log(
                `delegation-review-state：重建 work_delegations（${String(next.length)} 行）· 唯一 (lease_id, request_id) · ` +
                    `review_state 修正：not_requested=${String(stats.not_requested)} pending=${String(stats.pending)} ` +
                    `approved=${String(stats.approved)} rejected=${String(stats.rejected)} merged=${String(stats.merged)} ` +
                    `abandoned=${String(stats.abandoned)}`,
            );
        });
    },
};
