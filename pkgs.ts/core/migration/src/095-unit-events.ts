import type { Migration } from './types.js';

/**
 * 账本变更档案离开事件流，落成 `unit_events` 子表（2026-12-12，u253）。
 *
 * ## 为什么
 *
 * 每次 `unit_add` / `unit_update` / `unit_drop` 都往 `events` 写一条 `task.unit.*`，
 * 而它只有一个读端：`unit_history` 工具（「这条需求改过什么」）。这本档案属于**账本** ——
 * 按 `task_id` 查一次就够，没必要让每条变更都穿过事件流的形状（JSON data + 房内序号）。
 *
 * ## 这条迁移做什么
 *
 * 1. 建 `unit_events(task_id, at, event, data)` + 索引 `(task_id, seq)`
 * 2. 按 `events.seq` 顺序把 `task.unit.*` 搬过来（`subject` → `task_id`，事件名原样保留）
 * 3. **删掉这些事件行**
 *
 * 判据：`unit_events` 行数 = 搬之前 `task.unit.*` 的行数，逐条 `at / event / data` 相等；
 * 迁移后 `events` 里没有 `task.unit.*`。
 */
export const migration: Migration = {
    id: 'unit-events-table',
    title: '账本变更档案搬进 unit_events 表（task.unit.* 事件搬完删）',
    plan: {
        from: '`events` 里 `event LIKE task.unit.%` 的行',
        to: '`unit_events` 表（`task_id / at / event / data`），事件行删除',
        note: '按 `events.seq` 顺序搬；`subject` 即 `task_id`，事件名原样（读端自己截前缀）',
        detail: (rt): string => {
            if (!rt.hasTable('events')) return '没有 events';
            const row = rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'task.unit.%'").get() as {
                n: number;
            };
            return `${String(row.n)} 条账本档案要搬进 unit_events 表`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('events')) return rt.hasTable('unit_events');
        const row = rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'task.unit.%'").get() as {
            n: number;
        };
        return rt.hasTable('unit_events') && Number(row.n) === 0;
    },
    up: (rt): void => {
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS unit_events (
                    seq     INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT NOT NULL,
                    at      INTEGER NOT NULL,
                    event   TEXT NOT NULL,
                    data    TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS unit_events_task ON unit_events(task_id, seq);
            `);
            if (!rt.hasTable('events')) return;
            const rows = rt.db
                .prepare("SELECT subject, at, event, data FROM events WHERE event LIKE 'task.unit.%' ORDER BY seq ASC")
                .all() as Array<{ subject: string; at: number; event: string; data: string }>;
            const insert = rt.db.prepare(
                'INSERT INTO unit_events (task_id, at, event, data) VALUES (?,?,?,?)',
            );
            for (const row of rows) insert.run(row.subject, row.at, row.event, row.data);
            rt.db.prepare("DELETE FROM events WHERE event LIKE 'task.unit.%'").run();
        });
    },
};
