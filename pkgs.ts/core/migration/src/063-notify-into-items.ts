import type { Migration } from './types.js';

/**
 * 存量 `notify` 补到 item 上（2026-12-09，storage-convergence 第 1 步的第二块砖）。
 *
 * ## 为什么
 *
 * `say` 条目上有个 `notify` 字段（机器事件：账本变更、日志）。它决定这条消息进模型的
 * 信封时是落 `notify:` 段还是 `chat:` 段 —— 给「账本新增了一条需求」配成 chat，模型会
 * 把它读成「用户叫我加一条需求」并真的去开工。
 *
 * 这个字段原先**只在 `room_entries` 里**，`entity_items` 一条都没有（实测生产库：item 带
 * `data.notify` 的 0 条，entry 带 `notify` 的 145 条）。读端要改成「从 items 重建
 * room_entries」时，这 145 条就会丢掉 notify 语义。
 *
 * ## 做什么
 *
 * 按 `messageId = items.id` 把 entry 上的 `notify` 写进对应 item 的 `$.notify`。
 * 新代码（`room.ts::say`）已经会写；这一步补历史的。
 *
 * ## 幂等
 *
 * 判据 = 「entry 有 notify 但对应 item 没有」。写完自然为 0；重跑跳过。
 */
export const migration: Migration = {
    id: 'notify-into-items',
    title: '存量机器事件的 notify 补到 item 上（room_entries 降级的前提）',
    plan: {
        from: '`notify` 只存在于 room_entries（entity_items 里 0 条）',
        to: "写进对应 item 的 `$.notify`（按 messageId = item.id 关联）",
        note: '幂等：item 已有 notify 的跳过',
        rows: (rt): number => {
            if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return -1;
            const row = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM room_entries re
                     WHERE json_extract(re.entry,'$.notify') IS NOT NULL
                       AND json_extract(re.entry,'$.messageId') IS NOT NULL
                       AND EXISTS (
                         SELECT 1 FROM entity_items ei
                         WHERE ei.entity_id = re.entity_id
                           AND json_extract(ei.item,'$.id') = json_extract(re.entry,'$.messageId')
                           AND json_extract(ei.item,'$.notify') IS NULL
                       )`,
                )
                .get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return '这个库没有房间条目表';
            const total = rt.db
                .prepare("SELECT COUNT(*) AS n FROM room_entries WHERE json_extract(entry,'$.notify') IS NOT NULL")
                .get() as { n: number };
            const missing = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM room_entries re
                     WHERE json_extract(re.entry,'$.notify') IS NOT NULL
                       AND json_extract(re.entry,'$.messageId') IS NOT NULL
                       AND EXISTS (
                         SELECT 1 FROM entity_items ei
                         WHERE ei.entity_id = re.entity_id
                           AND json_extract(ei.item,'$.id') = json_extract(re.entry,'$.messageId')
                           AND json_extract(ei.item,'$.notify') IS NULL
                       )`,
                )
                .get() as { n: number };
            return `共 ${String(total.n)} 条带 notify 的条目，其中 ${String(missing.n)} 条对应的 item 还没补上`;
        },
    },
    /** 判据 = 没有遗漏（不是「跑过一次」）：从旧备份恢复的库可能又缺 */
    done: (rt): boolean => {
        if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return true;
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM room_entries re
                 WHERE json_extract(re.entry,'$.notify') IS NOT NULL
                   AND json_extract(re.entry,'$.messageId') IS NOT NULL
                   AND EXISTS (
                     SELECT 1 FROM entity_items ei
                     WHERE ei.entity_id = re.entity_id
                       AND json_extract(ei.item,'$.id') = json_extract(re.entry,'$.messageId')
                       AND json_extract(ei.item,'$.notify') IS NULL
                   )`,
            )
            .get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return;

        const rows = rt.db
            .prepare(
                `SELECT re.entity_id AS entityId, re.entry AS entry
                 FROM room_entries re
                 WHERE json_extract(re.entry,'$.notify') IS NOT NULL
                   AND json_extract(re.entry,'$.messageId') IS NOT NULL`,
            )
            .all() as Array<{ entityId: string; entry: string }>;

        const readItem = rt.db.prepare(
            `SELECT seq, item FROM entity_items
             WHERE entity_id = ? AND json_extract(item,'$.id') = ? LIMIT 1`,
        );
        const writeItem = rt.db.prepare('UPDATE entity_items SET item = ? WHERE seq = ?');

        let updated = 0;
        for (const row of rows) {
            let entry: { notify?: unknown; messageId?: string };
            try {
                entry = JSON.parse(row.entry) as typeof entry;
            } catch {
                rt.log(`条目解析失败（房间 ${row.entityId}），跳过`);
                continue;
            }
            if (entry.notify === undefined || entry.messageId === undefined) continue;

            const found = readItem.get(row.entityId, entry.messageId) as
                | { seq: number; item: string }
                | undefined;
            if (found === undefined) continue;

            let item: Record<string, unknown>;
            try {
                item = JSON.parse(found.item) as Record<string, unknown>;
            } catch {
                rt.log(`item 解析失败（房间 ${row.entityId} / ${entry.messageId}），跳过`);
                continue;
            }
            if (item['notify'] !== undefined) continue;

            item['notify'] = entry.notify;
            writeItem.run(JSON.stringify(item), found.seq);
            updated += 1;
        }

        if (updated > 0) rt.log(`补了 ${String(updated)} 条存量 notify`);
    },
};
