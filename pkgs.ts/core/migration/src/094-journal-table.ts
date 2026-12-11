import type { Migration } from './types.js';

/**
 * 房间日志离开事件流，落成自己的表（2026-12-12，u252）。
 *
 * ## 为什么
 *
 * 用户 2026-12-11 定的口径是「只存 UI 要的」：页面要「发生过什么」就存**内容**，
 * 一张 append-only 的表、一次 SELECT 读出来即可。日志本来就是这种东西 —— 而它一直
 * 挤在 `events` 里（`event = 'journal'`，正文裹进 `data` 的 JSON、还白带一个房内序号),
 * 读端（`journalOf`）每次都要解析 JSON 再过滤一遍。
 *
 * ## 这条迁移做什么
 *
 * 1. 建 `journal` 表（`room_id / at / kind / text / unit`）
 * 2. 按 `events.seq` 顺序把 `journal` / `*.journal`（迁移 087 之前的三种旧名）的行搬过来 ——
 *    顺序照搬，所以「谁先谁后」与搬之前完全一致
 * 3. **删掉这些事件行**：内容已经全在表里，两份就是两份真源
 *
 * 判据：`journal` 表的行数 = 搬之前那些事件的行数，逐条 `at / kind / text / unit` 相等；
 * 迁移后 `events` 里没有 `journal` / `*.journal`。
 */
export const migration: Migration = {
    id: 'journal-table',
    title: '房间日志从事件流搬进 journal 表（搬完删事件）',
    plan: {
        from: '`events` 里 `event = journal` / `<type>.journal` 的行（正文在 `data` JSON 里）',
        to: '`journal` 表（`room_id / at / kind / text / unit`），事件行删除',
        note: '按 `events.seq` 顺序搬，先后关系不变；`data` 里的 kind 认不出时落 progress（读端本来就这么兜）',
        detail: (rt): string => {
            if (!rt.hasTable('events')) return '没有 events';
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM events WHERE event = 'journal' OR event LIKE '%.journal'")
                .get() as { n: number };
            return `${String(row.n)} 条日志事件要搬进 journal 表`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('events')) return rt.hasTable('journal');
        const row = rt.db
            .prepare("SELECT COUNT(*) AS n FROM events WHERE event = 'journal' OR event LIKE '%.journal'")
            .get() as { n: number };
        return rt.hasTable('journal') && Number(row.n) === 0;
    },
    up: (rt): void => {
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS journal (
                    seq     INTEGER PRIMARY KEY AUTOINCREMENT,
                    room_id TEXT NOT NULL,
                    at      INTEGER NOT NULL,
                    kind    TEXT NOT NULL,
                    text    TEXT NOT NULL,
                    unit    TEXT
                );
                CREATE INDEX IF NOT EXISTS journal_room ON journal(room_id, seq);
            `);
            if (!rt.hasTable('events')) return;
            const rows = rt.db
                .prepare(
                    "SELECT subject, at, data FROM events WHERE event = 'journal' OR event LIKE '%.journal' ORDER BY seq ASC",
                )
                .all() as Array<{ subject: string; at: number; data: string }>;
            const insert = rt.db.prepare('INSERT INTO journal (room_id, at, kind, text, unit) VALUES (?,?,?,?,?)');
            for (const row of rows) {
                let data: { kind?: unknown; text?: unknown; unit?: unknown } = {};
                try {
                    const parsed: unknown = JSON.parse(row.data);
                    if (typeof parsed === 'object' && parsed !== null) data = parsed as typeof data;
                } catch {
                    /* 坏 data 不该让整条迁移失败：至少保住「这个房记过一条」 */
                }
                insert.run(
                    row.subject,
                    row.at,
                    typeof data.kind === 'string' && data.kind !== '' ? data.kind : 'progress',
                    typeof data.text === 'string' ? data.text : '',
                    typeof data.unit === 'string' && data.unit !== '' ? data.unit : null,
                );
            }
            rt.db.prepare("DELETE FROM events WHERE event = 'journal' OR event LIKE '%.journal'").run();
        });
    },
};
