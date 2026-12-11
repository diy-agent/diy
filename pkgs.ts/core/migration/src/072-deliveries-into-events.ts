import type { Migration, MigrationRuntime } from './types.js';

/**
 * 还没回填的投递行数。
 *
 * 为什么不用相关子查询（2026-12-11 性能改造）：原写法对 `deliveries` 每行各查一次
 * `events`（`json_extract(data,'$.messageId') / $.botId` 两边比），生产库上 `rows` 与
 * `done` 各跑一遍 ⇒ 1.9s，而迁移页从不用 `done`。改成「一次读出 `delivery.*` 事件的
 * (subject, messageId, botId) 集合 + JS 逐行判定」：两遍都变成一遍扫描，语义不变。
 */
function missingDeliveries(rt: MigrationRuntime): number {
    if (!rt.hasTable('deliveries') || !rt.hasTable('events')) return 0;
    const key = (subject: unknown, messageId: unknown, botId: unknown): string =>
        `${String(subject)}\u0000${String(messageId)}\u0000${String(botId)}`;
    const seen = new Set<string>();
    const events = rt.db
        .prepare(
            `SELECT subject, json_extract(data, '$.messageId') AS mid, json_extract(data, '$.botId') AS bid
               FROM events WHERE event LIKE 'delivery.%'`,
        )
        .all() as Array<{ subject: string; mid: string | null; bid: string | null }>;
    for (const row of events) {
        if (row.mid === null || row.bid === null) continue;
        seen.add(key(row.subject, row.mid, row.bid));
    }
    const deliveries = rt.db.prepare('SELECT entity_id, message_id, bot_id FROM deliveries').all() as Array<{
        entity_id: string;
        message_id: string;
        bot_id: string;
    }>;
    let missing = 0;
    for (const row of deliveries) {
        if (!seen.has(key(row.entity_id, row.message_id, row.bot_id))) missing += 1;
    }
    return missing;
}

/**
 * 存量 `deliveries` 回填成事件（2026-12-10，u234 第 2 步）。
 *
 * ## 为什么不能像文档设想的那样「直接不落表」
 *
 * `2026-12-09-storage-convergence.md` 原来写的是「投递不再落表；消息进 events 就算送达」。
 * **实测否掉了这个假设**：生产库 3255 行投递里，只有 1037 行的 `bot_id` 出现在同房那条
 * 消息的 `item.target.members` 里。`target` 记的是「产生那一刻的接收意图」（还带 quiet /
 * 无人接收的 reason），**不是「实际投给了谁、到没到」**。而 `deliveries` 还另有三样
 * `target` 里没有的事实：
 *
 *   · `mode`（human / system）—— 这句话是人说的还是机器事件
 *   · `turn` / `turn_id` —— 这条消息**被哪一轮收下**
 *   · `text` —— 原文快照（崩溃恢复时直接用它，不必回 items 里找）
 *
 * 「这条消息喂进了哪一轮」正是投递这件事的全部意义，丢了它，投递记录就退化成
 * 「收到过」，而那恰恰是文档里想省掉的那个中间态。
 *
 * ## 回填什么
 *
 * 每行一条事件，事件名由**最终状态**决定（`delivery.queued` / `working` /
 * `delivered` / `failed` / `cancelled`），`at` 用 `updated_at`。
 *
 * ## 幂等
 *
 * 判据：`events` 里已经有同一 `(messageId, botId)` 的**任意** `delivery.*` 事件就跳过。
 * 注意这与 asks 的做法不同 —— asks 一条提问会产出「asked + 终态」两条，所以按 asked 判；
 * 而投递这里**每行只回填一条**（表里只留最终态，中间态早就被覆盖掉了）。
 */
export const migration: Migration = {
    id: 'deliveries-into-events',
    title: '存量 deliveries 回填成事件（delivery.queued / delivered / failed / cancelled）',
    plan: {
        from: '`deliveries` 表里 3255 行只有表、没有事件',
        to: '每行产出 1 条 `delivery.*` 事件（按最终状态），与表里逐条对得上',
        note: '只加事件、不动表；同一 (messageId, botId) 已有事件就跳过（幂等）',
        rows: (rt): number =>
            rt.hasTable('deliveries') && rt.hasTable('events') ? missingDeliveries(rt) : -1,
        detail: (rt): string => {
            if (!rt.hasTable('deliveries') || !rt.hasTable('events')) return '这个库没有 deliveries / events';
            const all = rt.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number };
            return `${String(all.n)} 条投递要检查（已回填的会跳过）`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('deliveries') || !rt.hasTable('events')) return true;
        return missingDeliveries(rt) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('deliveries') || !rt.hasTable('events')) return;

        const rows = rt.db
            .prepare(
                `SELECT d.entity_id, d.message_id, d.bot_id, d.state, d.text, d.updated_at,
                        d.mode, d.turn, d.turn_id, e.id AS entity_exists
                   FROM deliveries d
                   LEFT JOIN entities e ON e.id = d.entity_id
                  ORDER BY d.updated_at ASC`,
            )
            .all() as Array<Record<string, unknown>>;

        const insert = rt.db.prepare('INSERT INTO events (at, event, subject, data) VALUES (?,?,?,?)');
        const eventOf = (state: string): string | undefined => {
            switch (state) {
                case 'pending':
                    return 'delivery.queued';
                case 'working':
                    return 'delivery.working';
                case 'delivered':
                    return 'delivery.delivered';
                case 'failed':
                    return 'delivery.failed';
                case 'cancelled':
                    return 'delivery.cancelled';
                default:
                    return undefined;
            }
        };

        let filled = 0;
        let skipped = 0;

        rt.transaction(() => {
            for (const row of rows) {
                const entityId = String(row['entity_id']);
                // `events.subject` 外键指向 entities：实体不在就写不进去
                if (row['entity_exists'] === null || row['entity_exists'] === undefined) {
                    skipped += 1;
                    continue;
                }
                const messageId = String(row['message_id']);
                const botId = String(row['bot_id']);
                const already = rt.db
                    .prepare(
                        `SELECT 1 AS x FROM events
                          WHERE subject = ? AND event LIKE 'delivery.%'
                            AND json_extract(data, '$.messageId') = ?
                            AND json_extract(data, '$.botId') = ?`,
                    )
                    .get(entityId, messageId, botId);
                if (already !== undefined) continue;

                const event = eventOf(String(row['state']));
                if (event === undefined) {
                    skipped += 1;
                    continue;
                }
                insert.run(
                    Number(row['updated_at']),
                    event,
                    entityId,
                    JSON.stringify({
                        messageId,
                        botId,
                        ...(row['mode'] === null ? {} : { mode: String(row['mode']) }),
                        ...(row['turn'] === null ? {} : { turn: Number(row['turn']) }),
                        ...(row['turn_id'] === null ? {} : { turnId: String(row['turn_id']) }),
                        ...(row['text'] === null ? {} : { text: String(row['text']) }),
                    }),
                );
                filled += 1;
            }
        });

        rt.log(`deliveries → events：${String(filled)} 条回填，${String(skipped)} 条跳过（实体不在 / 未知状态）`);
    },
};
