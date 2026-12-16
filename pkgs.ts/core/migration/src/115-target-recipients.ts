import type { Migration } from './types.js';

/**
 * `Item.target.members` → `recipients`（2026-12-16）。
 *
 * ## 为什么
 *
 * 一房一 bot 之后「成员（member）」这个概念已经没有（`Chat.members` 在 073/#73 换成单值
 * `Chat.botId`、`room_members` 表在 076 删了）；而 `target.members` 本来也不是 chat 成员 ——
 * 它是这条消息「叫醒谁」的**收件人名单**（deliveries / 定向投递的那一行）。
 * 名字继续叫 `members` 会让人以为对话里还有一张成员表。改叫 `recipients`。
 *
 * ## 做什么
 *
 * 逐行扫 `entity_items.item`：`target` 里带旧键 `members` 的改成 `recipients`（数组原样搬；
 * 两键都在时以 `recipients` 为准、删旧键）。正文 / 工具参数 / 工具结果一概不碰。
 *
 * 读端同时兼容旧键（`protocol` 的 `eventTargetOf()`），所以迁移前后读到的都是同一份名单。
 *
 * 新写入从同一批起只写 `recipients`（bot-runtime / projection / end-reason）。
 */
export const migration: Migration = {
    id: 'target-recipients',
    title: 'Item.target.members → recipients（收件人名单改名）',
    plan: {
        from: '`entity_items.item` 的 `target.members`（一房多 bot 时代的「成员」名字）',
        to: '`target.recipients`（叫醒名单 / 收件人；与 chat 成员无关）',
        note: '只改 item JSON 里 target 的键名（数组原样搬）；读端 eventTargetOf() 兼容旧键',
        detail: (rt): string => {
            if (!rt.hasTable('entity_items')) return '这个库没有 entity_items';
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM entity_items WHERE json_extract(item,'$.target.members') IS NOT NULL")
                .get() as { n: number };
            return row.n === 0 ? '没有旧键要改' : `${String(row.n)} 条 item 的 target.members 要改名`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('entity_items')) return true;
        const row = rt.db
            .prepare("SELECT COUNT(*) AS n FROM entity_items WHERE json_extract(item,'$.target.members') IS NOT NULL")
            .get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        const { db } = rt;
        if (!rt.hasTable('entity_items')) return;
        rt.transaction(() => {
            const rows = db
                .prepare("SELECT seq, item FROM entity_items WHERE item LIKE '%\"target\"%' AND json_extract(item,'$.target.members') IS NOT NULL")
                .all() as Array<{ seq: number; item: string }>;
            const update = db.prepare('UPDATE entity_items SET item = ? WHERE seq = ?');
            let changed = 0;
            for (const row of rows) {
                let item: unknown;
                try {
                    item = JSON.parse(row.item);
                } catch {
                    continue;
                }
                if (item === null || typeof item !== 'object') continue;
                const target = (item as Record<string, unknown>)['target'];
                if (target === null || typeof target !== 'object') continue;
                const record = target as Record<string, unknown>;
                if (!Array.isArray(record['members'])) continue;
                if (!Array.isArray(record['recipients'])) record['recipients'] = record['members'];
                delete record['members'];
                update.run(JSON.stringify(item), row.seq);
                changed += 1;
            }
            rt.log(`target-recipients：改 ${String(changed)} 条 item（target.members → recipients）`);
        });
    },
};
