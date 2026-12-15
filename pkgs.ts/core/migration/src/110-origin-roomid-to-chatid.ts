import type { Migration, MigrationRuntime } from './types.js';

/**
 * `entity_items.item` 里 `origin.roomId` 键 → `origin.chatId`（2026-12-14，#73 Room → Chat）。
 *
 * ## 为什么
 *
 * 跨 bot 消息的 `origin` 存的是来源会话 id；旧写端落的是 `roomId` 键（生产 63 行），
 * Room → Chat 改名后写端改发 `chatId` —— 新旧读端同时能读（代码里双认
 * `origin.chatId ?? origin.roomId`），这里把旧键**迁移**成新键，免得双认永远留着。
 *
 * ## 幂等
 *
 * 只改 `origin.roomId` 存在的行；`json_remove` 之后 `done` 就是 true。
 */
function legacyCount(rt: MigrationRuntime): number {
    if (!rt.hasTable('entity_items')) return 0;
    return (
        rt.db
            .prepare("SELECT COUNT(*) AS n FROM entity_items WHERE json_extract(item, '$.origin.roomId') IS NOT NULL")
            .get() as { n: number }
    ).n;
}

export const migration: Migration = {
    id: 'origin-roomid-to-chatid',
    title: '跨 bot 消息的 origin.roomId → origin.chatId（生产 63 行）',
    plan: {
        from: '`entity_items.item.origin.roomId`（2026-12-14 之前的跨 bot 消息）',
        to: '`entity_items.item.origin.chatId`（与新的写端同键）',
        note: '只动 origin 里的 roomId 键；读端本来双认（origin.chatId ?? origin.roomId），迁移后双认可留',
        rows: (rt) => legacyCount(rt),
    },
    done: (rt) => legacyCount(rt) === 0,
    up: (rt): void => {
        if (legacyCount(rt) === 0) return;
        rt.transaction(() => {
            rt.db
                .prepare(
                    `UPDATE entity_items
                     SET item = json_remove(json_set(item, '$.origin.chatId', json_extract(item, '$.origin.roomId')), '$.origin.roomId')
                     WHERE json_extract(item, '$.origin.roomId') IS NOT NULL`,
                )
                .run();
        });
    },
};
