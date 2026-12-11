import type { Migration } from './types.js';

/**
 * 给老的公共日志条目补上 `messageId`（2026-12-11，u240 第一步）。
 *
 * ## 为什么
 *
 * `room_entries` 要从 items 派生（一份日志、两种投影）。派生靠的是「这条条目 = 哪条 item」，
 * 而早期条目**没有 `messageId`**（生产 662 条）：那时 `say()` 还没把 item id 写进条目。
 * 没有它，派生就认不出这些条目，切换读端时它们会从时间线上消失。
 *
 * ## 怎么补
 *
 * 同一条目与它的 item **正文一字不差**（都是 `say()` 里那份 text）。所以按房、按顺序做
 * 「正文对得上就认领」：房内条目有序、item 也有序，逐条前进即可。
 * 生产实测：662 条里 600 条按 (房, 正文) 唯一命中，其余 62 条是同一句说了多次 ——
 * 顺序认领能把它们一一对上（不会把后一句配给前一条）。
 *
 * 判据：补完之后，每个 `kind='say'` 的条目都能找到 `id = messageId` 的 item。
 */
export const migration: Migration = {
    id: 'entry-message-id',
    title: '老公共日志条目补 messageId（room_entries 可派生）',
    plan: {
        from: '662 条 say 条目没有 `messageId` —— 从 items 派生时认不出它们',
        to: '每条 say 条目都能找到它那条 item（正文 + 顺序认领）',
        note: '只补链接，不改正文；对不上的留着（不猜）',
        detail: (rt): string => {
            if (!rt.hasTable('room_entries')) return '没有 room_entries';
            const row = rt.db
                .prepare(
                    "SELECT COUNT(*) AS n FROM room_entries WHERE json_extract(entry,'$.kind')='say' AND json_extract(entry,'$.messageId') IS NULL",
                )
                .get() as { n: number };
            return `${String(row.n)} 条 say 条目缺 messageId`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('room_entries')) return true;
        const row = rt.db
            .prepare(
                "SELECT COUNT(*) AS n FROM room_entries WHERE json_extract(entry,'$.kind')='say' AND json_extract(entry,'$.messageId') IS NULL",
            )
            .get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return;
        rt.transaction(() => {
            const rooms = rt.db
                .prepare(
                    "SELECT DISTINCT entity_id AS id FROM room_entries WHERE json_extract(entry,'$.kind')='say' AND json_extract(entry,'$.messageId') IS NULL",
                )
                .all() as Array<{ id: string }>;
            const entriesOf = rt.db.prepare(
                "SELECT id AS rowid2, entry FROM room_entries WHERE entity_id = ? AND json_extract(entry,'$.kind')='say' AND json_extract(entry,'$.messageId') IS NULL ORDER BY seq ASC",
            );
            const itemsOf = rt.db.prepare(
                "SELECT seq AS rowid2, item FROM entity_items WHERE entity_id = ? AND json_extract(item,'$.type')='chat' AND json_extract(item,'$.id') LIKE 'u-%' ORDER BY seq ASC",
            );
            const update = rt.db.prepare('UPDATE room_entries SET entry = ? WHERE id = ?');
            let filled = 0;
            let missed = 0;
            for (const room of rooms) {
                const entries = entriesOf.all(room.id) as Array<{ rowid2: number; entry: string }>;
                const items = itemsOf.all(room.id) as Array<{ rowid2: number; item: string }>;
                const pool = items.map((row) => {
                    const parsed = JSON.parse(row.item) as { id?: string; data?: { text?: string } };
                    return { id: String(parsed.id ?? ''), text: parsed.data?.text ?? '' };
                });
                // 已经认领过的 item 不再参与（同一条 item 不能喂两条条目）
                const claimed = new Set<string>();
                for (const entry of entries) {
                    const parsed = JSON.parse(entry.entry) as { text?: string; messageId?: string };
                    const text = parsed.text ?? '';
                    const hit = pool.find((candidate) => candidate.text === text && !claimed.has(candidate.id));
                    if (hit === undefined) {
                        missed += 1;
                        continue;
                    }
                    claimed.add(hit.id);
                    update.run(JSON.stringify({ ...parsed, messageId: hit.id }), entry.rowid2);
                    filled += 1;
                }
            }
            rt.log(`entry-message-id：补上 ${String(filled)} 条 messageId${missed === 0 ? '' : `；对不上 ${String(missed)} 条（保留原样）`}`);
        });
    },
};
