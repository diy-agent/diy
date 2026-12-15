import type { Migration, MigrationRuntime } from './types.js';

/**
 * `bot_messages.meta` 里 `room` 键 → `chat`（2026-12-14，#73 Room → Chat）。
 *
 * ## 为什么
 *
 * `TranscriptEntry` 的「这条公共条目来自哪个会话」字段改名 `room` → `chat`（读端双认
 * `chat ?? room`）；`bot_messages.meta` 里是整份 entry 的镜像（`Object.entries(entry)`），
 * 旧行存着 `room` 键（生产 586 行）。这里把键改成 `chat`，与新的写端同键。
 *
 * ## 幂等
 *
 * 只改 `meta` 里 `room` 存在的行；`json_remove` 之后 `done` 即 true。
 * `json_valid(meta)` 保护：meta 可能是 NULL 或非 JSON（老行）。
 */
function legacyMetaCount(rt: MigrationRuntime): number {
    if (!rt.hasTable('bot_messages')) return 0;
    return (
        rt.db
            .prepare(
                "SELECT COUNT(*) AS n FROM bot_messages WHERE json_valid(meta) AND json_extract(meta, '$.room') IS NOT NULL",
            )
            .get() as { n: number }
    ).n;
}

export const migration: Migration = {
    id: 'bot-messages-meta-room-to-chat',
    title: 'bot_messages.meta 的 room 键 → chat（生产 586 行）',
    plan: {
        from: "`bot_messages.meta.room`（旧 TranscriptEntry 的 room 字段镜像）",
        to: '`bot_messages.meta.chat`（与新的写端同键）',
        note: '只动 meta 里的 room 键；读端本来双认（chat ?? room），迁移后双认可留',
        rows: (rt) => legacyMetaCount(rt),
    },
    done: (rt) => legacyMetaCount(rt) === 0,
    up: (rt): void => {
        if (legacyMetaCount(rt) === 0) return;
        rt.transaction(() => {
            rt.db
                .prepare(
                    `UPDATE bot_messages
                     SET meta = json_remove(json_set(meta, '$.chat', json_extract(meta, '$.room')), '$.room')
                     WHERE json_valid(meta) AND json_extract(meta, '$.room') IS NOT NULL`,
                )
                .run();
        });
    },
};
