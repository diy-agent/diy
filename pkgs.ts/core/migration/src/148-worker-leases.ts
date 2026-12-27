import type { Migration, MigrationRuntime } from './types.js';

/**
 * worker 租约（批 11 / u42；2026-12-27；设计 docs/plans/2026-12-27-worker-lease.md §2）。
 *
 * 把「谁在替谁做哪条 WorkItem」做成显式租约：
 *   · 新表 `work_worker_leases` —— work_id / workitem_id / parent_bot_id / worker_bot_id /
 *     session_id / fencing_token / status / heartbeat_at / expires_at；
 *     唯一 active 索引 `work_worker_leases_active(work_id, workitem_id) WHERE status = 'active'`
 *     （同一 WorkItem 同时只有一张 active 租约，并发兜底）。键带 `work_id`：work_items 的 id
 *     (`u1`/`u2`…) 只在同一 task 内唯一，不同 task 的同名条目不是同一条（设计文档 §2.1 已备注）。
 *   · `work_items` 加 3 列（加法，默认空）：
 *       assignee_bot_id TEXT（NULL = 未指派，= active 租约的 worker_bot_id）
 *       deliverable TEXT NOT NULL DEFAULT ''（worker 的交付正文）
 *       receipt     TEXT NOT NULL DEFAULT ''（worker 的回执：做了什么 + 证据）
 *
 * 幂等：建表 / 建索引都 IF NOT EXISTS；加列先看列在不在；重跑不覆盖已有值。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'worker-leases',
    title: 'worker 租约：work_worker_leases（唯一 active）+ work_items.assignee_bot_id / deliverable / receipt',
    plan: {
        from: '只有 work_delegations（父子 task 委派）；work_items 没有 assignee / deliverable / receipt',
        to: 'work_worker_leases + work_worker_leases_active（partial unique）+ work_items 三列',
        note: '只建表 / 索引 / 加列（幂等）；不动 work_delegations 与存量数据',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_worker_leases')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_worker_leases').get() as { n: number }).n
                : 0,
    },
    done: (rt) =>
        rt.hasTable('work_worker_leases') &&
        hasColumn(rt, 'work_worker_leases', 'fencing_token') &&
        hasColumn(rt, 'work_worker_leases', 'session_id') &&
        hasColumn(rt, 'work_items', 'assignee_bot_id') &&
        hasColumn(rt, 'work_items', 'deliverable') &&
        hasColumn(rt, 'work_items', 'receipt'),
    up: (rt) => {
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS work_worker_leases (
                    id            TEXT PRIMARY KEY,
                    work_id       TEXT NOT NULL,
                    workitem_id   TEXT NOT NULL,
                    parent_bot_id TEXT NOT NULL,
                    worker_bot_id TEXT NOT NULL,
                    session_id    TEXT NOT NULL,
                    fencing_token INTEGER NOT NULL,
                    status        TEXT NOT NULL DEFAULT 'active',
                    heartbeat_at  INTEGER NOT NULL,
                    expires_at    INTEGER NOT NULL,
                    created_at    INTEGER NOT NULL,
                    updated_at    INTEGER NOT NULL,
                    ended_at      INTEGER
                );
                CREATE UNIQUE INDEX IF NOT EXISTS work_worker_leases_active
                    ON work_worker_leases(work_id, workitem_id) WHERE status = 'active';
                CREATE INDEX IF NOT EXISTS work_worker_leases_work ON work_worker_leases(work_id, status);
                CREATE INDEX IF NOT EXISTS work_worker_leases_worker ON work_worker_leases(worker_bot_id);
                CREATE INDEX IF NOT EXISTS work_worker_leases_parent ON work_worker_leases(parent_bot_id, status);
            `);
            for (const [column, ddl] of [
                ['assignee_bot_id', 'ALTER TABLE work_items ADD COLUMN assignee_bot_id TEXT'],
                ['deliverable', "ALTER TABLE work_items ADD COLUMN deliverable TEXT NOT NULL DEFAULT ''"],
                ['receipt', "ALTER TABLE work_items ADD COLUMN receipt TEXT NOT NULL DEFAULT ''"],
            ] as const) {
                if (rt.hasTable('work_items') && !hasColumn(rt, 'work_items', column)) {
                    rt.db.exec(ddl);
                }
            }
            rt.log('worker-leases：建 work_worker_leases（唯一 active）+ work_items 三列（assignee_bot_id / deliverable / receipt）');
        });
    },
};
