import type { Migration } from './types.js';

/**
 * 存量 `asks` 回填成事件（2026-12-09，u233 第 2 步）。
 *
 * ## 为什么要有这一步
 *
 * `asks` 是唯一「丢了你不能从事件流重建」的表 —— `deliveries` / `turn_settlements` 这些
 * 派生表删了都能重算，而提问的生命周期（谁问、问什么、答没答、为什么作废）只住在它里面。
 * 从 2026-12-09 起 `putAsk` 已经双写事件（第 1 步），**但存量那 448 行还是只有表**。
 * 不补这一刀，第 4 步「切读端、删表」就等于把这些历史提问扔掉。
 *
 * ## 回填什么
 *
 * 每一行 `asks` 产出 1~2 条事件：
 *   · `ask.asked`    —— 一定有（`at` 用行里的 `at`）
 *   · `ask.answered` / `ask.cancelled` —— 已收尾的才有（`at` 用 `settled_at`）
 *
 * `pending` 只有 asked 一条（它还没收尾）。
 *
 * ## 已知的信息损失（说清楚，不假装无损）
 *
 * 表里只留**最终态**：一条 ask 从 pending 变成 answered，中间**没过期**那一步是看不到的。
 * 所以回填出的事件流只反映「问过 + 最终怎么了」，不反映中间被顶掉又重问的那一段。
 * 这比现在（什么都没有）强得多，但不等于完整历史 —— 第 4 步切读端时，派生逻辑只依赖
 * 「asked 有没有、终态是什么」，所以不受影响。
 *
 * ## 幂等
 *
 * 判据：`events` 里已经有该 `askId` 的 `ask.asked` 就跳过整条（连它的终态事件一起跳过 ——
 * 它们是同一次回填写的，要么都在要么都不在）。
 */
export const migration: Migration = {
    id: 'asks-into-events',
    title: '存量 asks 回填成事件（ask.asked / answered / cancelled）',
    plan: {
        from: '`asks` 表里 448 行只有表、没有事件',
        to: '每行产出 1~2 条 `ask.*` 事件，与表里的状态逐条对得上',
        note: '只加事件、不动表；已经回填过的 askId 跳过（幂等）',
        rows: (rt): number => {
            if (!rt.hasTable('asks') || !rt.hasTable('events')) return -1;
            // 表里的行数就是「上限」：真正要补的是「还没有 ask.asked 的那些」
            const missing = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM asks a
                      WHERE NOT EXISTS (
                        SELECT 1 FROM events e
                         WHERE e.subject = a.entity_id
                           AND e.event = 'ask.asked'
                           AND json_extract(e.data, '$.askId') = a.ask_id
                      )`,
                )
                .get() as { n: number };
            return Number(missing.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('asks') || !rt.hasTable('events')) return '这个库没有 asks / events';
            const all = rt.db.prepare('SELECT COUNT(*) AS n FROM asks').get() as { n: number };
            return `${String(all.n)} 条提问要检查（已回填的会跳过）`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('asks') || !rt.hasTable('events')) return true;
        const missing = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM asks a
                  WHERE NOT EXISTS (
                    SELECT 1 FROM events e
                     WHERE e.subject = a.entity_id
                       AND e.event = 'ask.asked'
                       AND json_extract(e.data, '$.askId') = a.ask_id
                  )`,
            )
            .get() as { n: number };
        return Number(missing.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('asks') || !rt.hasTable('events')) return;

        const rows = rt.db
            .prepare(
                `SELECT a.ask_id, a.entity_id, a.at, a.request, a.state, a.answer, a.reason, a.settled_at,
                        e.id AS entity_exists
                   FROM asks a
                   LEFT JOIN entities e ON e.id = a.entity_id
                  ORDER BY a.at ASC, a.ask_id ASC`,
            )
            .all() as Array<Record<string, unknown>>;

        const insert = rt.db.prepare('INSERT INTO events (at, event, subject, data) VALUES (?,?,?,?)');
        let filled = 0;
        let skipped = 0;

        rt.transaction(() => {
            for (const row of rows) {
                const askId = String(row['ask_id']);
                const entityId = String(row['entity_id']);
                // `events.subject` 外键指向 entities：实体不在就写不进去（老库/被删的房）
                if (row['entity_exists'] === null || row['entity_exists'] === undefined) {
                    skipped += 1;
                    continue;
                }
                const already = rt.db
                    .prepare(
                        `SELECT 1 AS x FROM events
                          WHERE subject = ? AND event = 'ask.asked'
                            AND json_extract(data, '$.askId') = ?`,
                    )
                    .get(entityId, askId);
                if (already !== undefined) continue;

                let request: unknown;
                try {
                    request = JSON.parse(String(row['request']));
                } catch {
                    // 坏 JSON：这一条跳过（写个空 request 进去只会让读端解析时二次崩）
                    skipped += 1;
                    continue;
                }

                const at = Number(row['at']);
                insert.run(at, 'ask.asked', entityId, JSON.stringify({ askId, request }));

                const state = String(row['state']);
                if (state === 'pending') {
                    filled += 1;
                    continue;
                }
                // 终态：`at` 用结算时刻（事件流按时间读，用提问时刻会把今天答的摆到三天前）
                const settledAt = row['settled_at'] === null ? at : Number(row['settled_at']);
                if (state === 'answered') {
                    const answer = row['answer'] === null ? undefined : JSON.parse(String(row['answer']));
                    insert.run(
                        settledAt,
                        'ask.answered',
                        entityId,
                        JSON.stringify({ askId, ...(answer === undefined ? {} : { answer }) }),
                    );
                } else {
                    insert.run(
                        settledAt,
                        'ask.cancelled',
                        entityId,
                        JSON.stringify({
                            askId,
                            state,
                            ...(row['reason'] === null ? {} : { reason: String(row['reason']) }),
                        }),
                    );
                }
                filled += 1;
            }
        });

        rt.log(
            `asks → events：${String(filled)} 条回填，${String(skipped)} 条跳过（实体不在 / 数据坏）`,
        );
    },
};
