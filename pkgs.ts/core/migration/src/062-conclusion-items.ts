import type { Migration } from './types.js';

/**
 * 存量结论补成 item（2026-12-09，storage-convergence 第 1 步的配套）。
 *
 * ## 为什么
 *
 * `room_entries` 要降级成「从 `entity_items` 派生的视图」。实测生产库：
 * `say` 能 100% 重建（按 `messageId`），**`conclusion` 不能** ——
 * 856 条在 `entity_items` 里连一个 `msg-*` 段都没有（2026-11-28 之前的老数据），
 * 其余也不是逐字相等（续写轮 / 中途插话把 assistant 文本切成多段，
 * 拼出来与最终发布那版不同，11-28 之后一致率 97.3%）。
 *
 * 新代码（`room.ts::publishConclusion`）已经会落 item；这一步补历史的。
 *
 * ## id 规则必须与运行时一致
 *
 * `c-<turnId>-<botId>` —— 与 `room.ts::conclusionItem` 逐字相同。
 * 这样即使某轮在迁移之后又被重放一遍，`appendItem` 也不会积出第二条
 * （`entity_items` 的主键是自增 seq，不是 id；所以这里要先查重）。
 *
 * ## 幂等
 *
 * 判据 = 「这条 conclusion 对应的 id 已经在 entity_items 里」。
 * 重跑只会跳过，不会重复插。
 *
 * ## 落到哪个 seq
 *
 * `entity_items.seq` 是全局自增，且**没有唯一约束冲突风险**（自增列）。
 * 但 `room_entries.seq` 是房间内自增，两者不是一回事 —— 这里只要 item 能按
 * `(entity_id, seq)` 排回原来的时间位置即可，所以 seq 用「该房间当前最大 seq + 1」
 * 依次递增。顺序不会与历史完全一致（历史 items 早已占了 seq），但**派生视图
 * 排序靠的是 `at`，不是 seq**（`roomEntries()` 的实现会按 at 排）。
 */
export const migration: Migration = {
    id: 'conclusion-items',
    title: '存量结论补成 item（room_entries 降级的前提）',
    plan: {
        from: 'room_entries 里 kind=conclusion 的条目在 entity_items 里没有对应行',
        to: "每条补一条 id = `c-<turnId>-<botId>`、scope='trace' 的 chat item",
        note: '幂等：id 已存在的跳过；seq 接在该房间当前最大值之后',
        rows: (rt): number => {
            if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return -1;
            const row = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM room_entries re
                     WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                       AND NOT EXISTS (
                         SELECT 1 FROM entity_items ei
                         WHERE ei.entity_id = re.entity_id
                           AND json_extract(ei.item,'$.id') =
                               'c-' || json_extract(re.entry,'$.turnId') || '-' || json_extract(re.entry,'$.botId')
                       )`,
                )
                .get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return '这个库没有房间条目表';
            const total = rt.db
                .prepare("SELECT COUNT(*) AS n FROM room_entries WHERE json_extract(entry,'$.kind') = 'conclusion'")
                .get() as { n: number };
            const missing = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM room_entries re
                     WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                       AND NOT EXISTS (
                         SELECT 1 FROM entity_items ei
                         WHERE ei.entity_id = re.entity_id
                           AND json_extract(ei.item,'$.id') =
                               'c-' || json_extract(re.entry,'$.turnId') || '-' || json_extract(re.entry,'$.botId')
                       )`,
                )
                .get() as { n: number };
            return `共 ${String(total.n)} 条结论，其中 ${String(missing.n)} 条还没有对应 item`;
        },
    },
    /**
     * 判据 = **没有遗漏的结论**（不是「跑过一次」）。
     *
     * 只看记过账不够：从旧备份恢复出来的库可能又缺了；而这条迁移的语义是
     * 「每条结论都有 item」，那个条件本身就能当判据。
     */
    done: (rt): boolean => {
        if (!rt.hasTable('room_entries') || !rt.hasTable('entity_items')) return true;
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM room_entries re
                 WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                   AND NOT EXISTS (
                     SELECT 1 FROM entity_items ei
                     WHERE ei.entity_id = re.entity_id
                       AND json_extract(ei.item,'$.id') =
                           'c-' || json_extract(re.entry,'$.turnId') || '-' || json_extract(re.entry,'$.botId')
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
                 WHERE json_extract(re.entry,'$.kind') = 'conclusion'
                   AND NOT EXISTS (
                     SELECT 1 FROM entity_items ei
                     WHERE ei.entity_id = re.entity_id
                       AND json_extract(ei.item,'$.id') =
                           'c-' || json_extract(re.entry,'$.turnId') || '-' || json_extract(re.entry,'$.botId')
                   )
                 ORDER BY re.entity_id, re.seq`,
            )
            .all() as Array<{ entityId: string; entry: string }>;

        const seqOf = rt.db.prepare(
            'SELECT COALESCE(MAX(seq), 0) AS n FROM entity_items WHERE entity_id = ?',
        );
        const insert = rt.db.prepare(
            'INSERT INTO entity_items (entity_id, item, at) VALUES (?, ?, ?)',
        );
        /** 每个房间的自增游标（item.seq 字段与表 seq 列同源，都从这里起） */
        const cursor = new Map<string, number>();
        let inserted = 0;

        for (const row of rows) {
            let entry: {
                kind?: string;
                botId?: string;
                name?: string;
                color?: string;
                text?: string;
                turn?: number;
                turnId?: string;
                at?: number;
            };
            try {
                entry = JSON.parse(row.entry) as typeof entry;
            } catch {
                rt.log(`结论条目解析失败（房间 ${row.entityId}），跳过`);
                continue;
            }
            if (entry.turnId === undefined || entry.botId === undefined || entry.text === undefined) {
                rt.log(`结论条目缺 turnId / botId / text（房间 ${row.entityId}），跳过`);
                continue;
            }

            let next = cursor.get(row.entityId);
            if (next === undefined) {
                next = Number((seqOf.get(row.entityId) as { n: number }).n);
            }
            next += 1;
            cursor.set(row.entityId, next);

            const at = entry.at ?? Date.now();
            const item = {
                id: `c-${entry.turnId}-${entry.botId}`,
                seq: next,
                turn: entry.turn,
                turnId: entry.turnId,
                at,
                status: 'done',
                // 与 room.ts::conclusionItem 逐字一致：不给 author（否则 UI 会重复显示）、
                // scope='trace'（只留档，不承担投递）
                type: 'chat',
                source: { kind: 'bot', botId: entry.botId, label: entry.name ?? entry.botId },
                scope: 'trace',
                target: { how: 'explicit', members: [] },
                data: { text: entry.text },
            };
            insert.run(row.entityId, JSON.stringify(item), at);
            inserted += 1;
        }

        if (inserted > 0) rt.log(`补了 ${String(inserted)} 条存量结论 item`);
    },
};
