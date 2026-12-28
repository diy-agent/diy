import type { Migration, MigrationRuntime } from './types.js';

/**
 * worker 租约改 Work 级（u78；2026-12-28）：**租约不再有 workitem_id**。
 *
 * 用户口径：不需要兼容 workitem_id，直接删列；worker 一律领整个 Work（Work 级租约）。
 *
 * 四件事（幂等）：
 *   1. `work_worker_leases` 去掉 `workitem_id` 列（重建表原样搬行：id / work_id / parent_bot_id /
 *      worker_bot_id / session_id / fencing_token / status / heartbeat_at / expires_at /
 *      created_at / updated_at / ended_at 全保留；不删任何 lease / worker bot / session）。
 *   2. 同 Work 多条 active 的防御处理（旧 item 级租约可能留下）：只保留最新（created_at 大、
 *      rowid 大）那条 active，其余标 revoked + ended_at（不删除，历史仍在）。
 *   3. 唯一 active 改为 `work_worker_leases_active (work_id) WHERE status='active'`；
 *      旧 `(work_id, workitem_id)` 索引删掉；重建 work / worker / parent 索引。
 *   4. `work_counters` 种 `lease:<workId>` = max(fencing_token)+1（新 acquire 的 token 不与旧行撞；
 *      u78 起 token 按 Work 递增）。
 *
 * 不动其它表（chat_entries / agent_session_messages / work_items 均不动）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function hasIndex(rt: MigrationRuntime, name: string): boolean {
    if (!rt.hasTable('work_worker_leases')) return false;
    const row = rt.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(name) as { name?: string } | undefined;
    return row?.name === name;
}

/** 唯一 active 索引是不是已经是 work_id 单列（而不是旧的 (work_id, workitem_id)） */
function activeIndexIsWorkLevel(rt: MigrationRuntime): boolean {
    if (!rt.hasTable('work_worker_leases')) return false;
    const row = rt.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'work_worker_leases_active'")
        .get() as { sql?: string | null } | undefined;
    const sql = row?.sql ?? '';
    return sql.includes('(work_id)') && !sql.includes('workitem_id');
}

export const migration: Migration = {
    id: 'lease-work-level',
    title: 'worker 租约改 Work 级：删 work_worker_leases.workitem_id + 唯一 active 按 work_id',
    plan: {
        from: 'work_worker_leases.workitem_id（单条 WorkItem 租约）；唯一 active (work_id, workitem_id)',
        to: 'work_worker_leases 无 workitem_id；唯一 active (work_id) WHERE active；lease:<workId> 计数器种到 max(token)+1',
        note: '不删 lease / worker bot / session（行全保留）；同 Work 多条 active 时只留最新一条、其余标 revoked',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_worker_leases')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_worker_leases').get() as { n: number }).n
                : 0,
    },
    done: (rt) =>
        rt.hasTable('work_worker_leases') &&
        !hasColumn(rt, 'work_worker_leases', 'workitem_id') &&
        hasIndex(rt, 'work_worker_leases_active') &&
        activeIndexIsWorkLevel(rt),
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_worker_leases')) return;
            const now = Date.now();
            if (hasColumn(rt, 'work_worker_leases', 'workitem_id')) {
                // 1) 重建表（去掉 workitem_id）
                rt.db.exec(`
                    CREATE TABLE work_worker_leases_v3 (
                        id            TEXT PRIMARY KEY,
                        work_id       TEXT NOT NULL,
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
                    INSERT INTO work_worker_leases_v3
                        (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token,
                         status, heartbeat_at, expires_at, created_at, updated_at, ended_at)
                        SELECT id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token,
                               status, heartbeat_at, expires_at, created_at, updated_at, ended_at
                        FROM work_worker_leases;
                    DROP TABLE work_worker_leases;
                    ALTER TABLE work_worker_leases_v3 RENAME TO work_worker_leases;
                `);
            }
            // 2) 同一 Work 多条 active → 只保留最新（created_at 最大 / rowid 最大），其余标 revoked（行不删）
            const dupes = rt.db
                .prepare(
                    `SELECT id FROM (
                         SELECT id, ROW_NUMBER() OVER (
                             PARTITION BY work_id ORDER BY created_at DESC, rowid DESC
                         ) AS rn
                         FROM work_worker_leases WHERE status = 'active'
                     ) WHERE rn > 1`,
                )
                .all() as Array<{ id: string }>;
            if (dupes.length > 0) {
                const demote = rt.db.prepare(
                    "UPDATE work_worker_leases SET status = 'revoked', ended_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
                );
                for (const row of dupes) demote.run(now, now, row.id);
            }
            // 3) 索引：唯一 active 改 work_id 单列
            rt.db.exec(`
                DROP INDEX IF EXISTS work_worker_leases_active;
                CREATE UNIQUE INDEX work_worker_leases_active
                    ON work_worker_leases(work_id) WHERE status = 'active';
                CREATE INDEX IF NOT EXISTS work_worker_leases_work ON work_worker_leases(work_id, status);
                CREATE INDEX IF NOT EXISTS work_worker_leases_worker ON work_worker_leases(worker_bot_id);
                CREATE INDEX IF NOT EXISTS work_worker_leases_parent ON work_worker_leases(parent_bot_id, status);
            `);
            // 4) 种 lease:<workId> 计数器（max(fencing_token)+1；幂等取 max）
            if (rt.hasTable('work_counters')) {
                const rows = rt.db
                    .prepare(
                        "SELECT work_id, MAX(fencing_token) AS max_token FROM work_worker_leases GROUP BY work_id",
                    )
                    .all() as Array<{ work_id: string; max_token: number }>;
                const seed = rt.db.prepare(
                    'INSERT INTO work_counters (scope, next) VALUES (?, ?) ' +
                        'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next, excluded.next)',
                );
                for (const row of rows) seed.run(`lease:${row.work_id}`, Number(row.max_token) + 1);
            }
            rt.log('lease-work-level：删 work_worker_leases.workitem_id；active 唯一改 work_id；种 lease:<workId> 计数器');
        });
    },
};
