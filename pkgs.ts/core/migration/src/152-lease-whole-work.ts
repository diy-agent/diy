import type { Migration, MigrationRuntime } from './types.js';

/**
 * worker-work 租约（u78；2026-12-28）：租约可以领**整个 Work**（不只单条 WorkItem）。
 *
 * 两件事：
 *   1. `work_worker_leases.workitem_id` 改**可空**（NULL = 整 Work 租约）。SQLite 改不了列约束 →
 *      重建表 + 原样搬行，再补回索引。
 *   2. 唯一 active 约束拆成两条 partial unique：
 *        · `work_worker_leases_active(work_id, workitem_id) WHERE status='active' AND workitem_id IS NOT NULL`
 *          —— 同一条 WorkItem 同时只有一张 active 租约；
 *        · `work_worker_leases_active_work(work_id) WHERE status='active' AND workitem_id IS NULL`
 *          —— 同一 Work 同时只有一张 active 整-Work 租约。
 *
 * 幂等：workitem_id 已可空且指标存在就跳过（done 覆盖）；重跑不覆盖已有值。
 */
function workitemIdNullable(rt: MigrationRuntime): boolean {
    if (!rt.hasTable('work_worker_leases')) return false;
    const cols = rt.db.prepare('PRAGMA table_info(work_worker_leases)').all() as Array<{
        name?: string;
        notnull?: number;
    }>;
    const col = cols.find((item) => item.name === 'workitem_id');
    return col !== undefined && Number(col.notnull ?? 1) === 0;
}

function hasIndex(rt: MigrationRuntime, name: string): boolean {
    if (!rt.hasTable('work_worker_leases')) return false;
    const row = rt.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(name) as { name?: string } | undefined;
    return row?.name === name;
}

export const migration: Migration = {
    id: 'lease-whole-work',
    title: 'worker 租约可领整 Work：work_worker_leases.workitem_id 可空 + 唯一 active 拆两条索引',
    plan: {
        from: 'work_worker_leases.workitem_id NOT NULL；唯一 active index (work_id, workitem_id)',
        to: 'workitem_id 可空（NULL = 整 Work 租约）；+ work_worker_leases_active_work(work_id) WHERE active AND workitem_id IS NULL',
        note: '重建表搬原行（不改数据；空串 workitem_id 归一为 NULL）；索引重建',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_worker_leases')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_worker_leases').get() as { n: number }).n
                : 0,
    },
    done: (rt) => workitemIdNullable(rt) && hasIndex(rt, 'work_worker_leases_active_work'),
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_worker_leases')) return;
            if (!workitemIdNullable(rt)) {
                rt.db.exec(`
                    CREATE TABLE work_worker_leases_v2 (
                        id            TEXT PRIMARY KEY,
                        work_id       TEXT NOT NULL,
                        workitem_id   TEXT,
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
                    INSERT INTO work_worker_leases_v2
                        (id, work_id, workitem_id, parent_bot_id, worker_bot_id, session_id, fencing_token,
                         status, heartbeat_at, expires_at, created_at, updated_at, ended_at)
                        SELECT id, work_id, NULLIF(workitem_id, ''), parent_bot_id, worker_bot_id, session_id,
                               fencing_token, status, heartbeat_at, expires_at, created_at, updated_at, ended_at
                        FROM work_worker_leases;
                    DROP TABLE work_worker_leases;
                    ALTER TABLE work_worker_leases_v2 RENAME TO work_worker_leases;
                `);
            }
            // active 之前的老唯一索引可能定义在 (work_id, workitem_id) WHERE status='active'，先删再建
            rt.db.exec('DROP INDEX IF EXISTS work_worker_leases_active; DROP INDEX IF EXISTS work_worker_leases_active_work;');
            rt.db.exec(`
                CREATE UNIQUE INDEX work_worker_leases_active
                    ON work_worker_leases(work_id, workitem_id) WHERE status = 'active' AND workitem_id IS NOT NULL;
                CREATE UNIQUE INDEX work_worker_leases_active_work
                    ON work_worker_leases(work_id) WHERE status = 'active' AND workitem_id IS NULL;
                CREATE INDEX IF NOT EXISTS work_worker_leases_work ON work_worker_leases(work_id, status);
                CREATE INDEX IF NOT EXISTS work_worker_leases_worker ON work_worker_leases(worker_bot_id);
                CREATE INDEX IF NOT EXISTS work_worker_leases_parent ON work_worker_leases(parent_bot_id, status);
            `);
            rt.log('lease-whole-work：work_worker_leases.workitem_id 可空（NULL=整 Work）+ active_work 唯一索引');
        });
    },
};
