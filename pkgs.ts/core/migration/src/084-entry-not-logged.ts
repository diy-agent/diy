import type { Migration } from './types.js';

/**
 * 把「有 item、但从没进过公共日志」的早期条目**标成只留档**（2026-12-11，u240）。
 *
 * ## 为什么
 *
 * `room_entries` 要降级成 `entity_items` 的派生视图（一份日志、两种投影）。派生的判据是
 * 「`u-*` / `c-*` 的 chat item 就是日志」，但生产库里有一批**极早期**的 `u-*` item
 * （2026-11-13~14 那两天，55 条：`proj:diy` 52 + 三个调试房各 1）**从来没有 public 条目**——
 * 那时这个房还没有 `room_entries`。派生若把它们算进来，4 个房的 seq 会整体后移
 * （52/1/1/1），而会话水位 `logSeqs` / `hasInContext(room, seq)` 按原 seq 比 ⇒ 重复进上下文。
 *
 * 所以按 0 差异走：这 55 条本来就是「只留档、不在公共日志里」，用现有词表里的 `scope: 'trace'`
 * 记下来（`trace` = 没人读得到，只留档）。它们仍然在 `entity_items` 里、界面上照旧看得到
 * （时间线的结论判据是「chat + 没有 author」，不是 scope）。
 *
 * ## 判据
 *
 * 孤儿 = `type='chat'` 且 `id like 'u-%'`，且**没有任何 `room_entries` 行的 `messageId` 认领它**。
 * 前提是 `messageId` 已经补齐（迁移 083）—— 有 entry 的 say 条目 100% 带着它。
 * 幂等：已经标过的不会再命中。
 */
export const migration: Migration = {
    id: 'entry-not-logged',
    title: '早期没进过公共日志的条目记成只留档（room_entries 可派生）',
    plan: {
        from: '55 条 `u-*` chat item 有正文、却没有任何公共日志条目（2026-11-13~14 那批）',
        to: '它们带 `scope: trace` —— 只留档、不进派生出来的公共日志',
        note: '只动这 55 条的 scope，不改正文、不删数据；派生与现表因此逐条相等',
        detail: (rt): string => {
            if (!rt.hasTable('entity_items')) return '没有 entity_items';
            if (!rt.hasTable('room_entries')) return '没有 room_entries —— 无从判断，跳过';
            const row = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM entity_items i
                      WHERE json_extract(i.item,'$.type')='chat'
                        AND json_extract(i.item,'$.id') LIKE 'u-%'
                        AND (json_extract(i.item,'$.scope') IS NULL OR json_extract(i.item,'$.scope') <> 'trace')
                        AND NOT EXISTS (SELECT 1 FROM room_entries e
                                         WHERE e.entity_id = i.entity_id
                                           AND json_extract(e.entry,'$.messageId') = json_extract(i.item,'$.id'))`,
                )
                .get() as { n: number };
            return `${String(row.n)} 条 chat 条目没有公共日志条目`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('entity_items') || !rt.hasTable('room_entries')) return true;
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM entity_items i
                  WHERE json_extract(i.item,'$.type')='chat'
                    AND json_extract(i.item,'$.id') LIKE 'u-%'
                    AND (json_extract(i.item,'$.scope') IS NULL OR json_extract(i.item,'$.scope') <> 'trace')
                    AND NOT EXISTS (SELECT 1 FROM room_entries e
                                     WHERE e.entity_id = i.entity_id
                                       AND json_extract(e.entry,'$.messageId') = json_extract(i.item,'$.id'))`,
            )
            .get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('entity_items') || !rt.hasTable('room_entries')) return;
        rt.transaction(() => {
            /*
             * 按 **rowid** 更新（2026-12-10 的教训：`seq` 不是全表唯一，
             * `entity_items.seq` 虽是全局自增但用它当键没好处，rowid 永远安全）。
             */
            const rows = rt.db
                .prepare(
                    `SELECT i.rowid AS rid, i.item AS item FROM entity_items i
                      WHERE json_extract(i.item,'$.type')='chat'
                        AND json_extract(i.item,'$.id') LIKE 'u-%'
                        AND (json_extract(i.item,'$.scope') IS NULL OR json_extract(i.item,'$.scope') <> 'trace')
                        AND NOT EXISTS (SELECT 1 FROM room_entries e
                                         WHERE e.entity_id = i.entity_id
                                           AND json_extract(e.entry,'$.messageId') = json_extract(i.item,'$.id'))`,
                )
                .all() as Array<{ rid: number; item: string }>;
            const update = rt.db.prepare('UPDATE entity_items SET item = ? WHERE rowid = ?');
            let marked = 0;
            for (const row of rows) {
                const parsed = JSON.parse(row.item) as Record<string, unknown>;
                update.run(JSON.stringify({ ...parsed, scope: 'trace' }), row.rid);
                marked += 1;
            }
            rt.log(`entry-not-logged：${String(marked)} 条早期条目记成只留档（scope: trace）`);
        });
    },
};
