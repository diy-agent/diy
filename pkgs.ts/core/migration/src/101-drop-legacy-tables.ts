import type { Migration } from './types.js';

/**
 * 删掉四张零读端的旧表（2026-12-12，u271「基本清理」）。
 *
 * ## 是哪四张，凭什么能删（逐张核过读端）
 *
 * | 表 | 是什么 | 读端（2026-12-12 `rg`） |
 * |---|---|---|
 * | `events` | 事件流（u254 起停写） | `eventsOf()` 是唯一读 SQL，而它**零调用方**；写只有 `deleteRoom` 的清理 |
 * | `rooms_v0` | 老 `rooms` 表留档（迁移 093 改名） | 只有迁移页的计数（`migrate-worker`），那不是业务读 |
 * | `bots_v0` | 老 `bots` 表留档（064 之前的口径） | 同上 |
 * | `journal_entries_v0` | 老 `journal_entries` 留档（迁移 015 改名） | 零读端（只有测试断言它存在） |
 *
 * **留档表的口径**（u259 定的）：留到「它的对账对象不再变」。这四张的对账早做完了 ——
 * 事件流的内容由 `entity_items` / `journal` / `unit_events` 三张真源表各自回答，
 * 老表里的行要么已经搬过去、要么是没人再看的中间态。
 *
 * ## 不动的东西
 *
 * `createSchema()` 仍然建 `events` 表：迁移 072 / 094 之类会在它上面写行，那些迁移跑在
 * 这条**之前**，删建表语句会让「新库第一次打开」当场失败。表在这条之后就不存在了。
 *
 * ## 判据
 *
 * 四张表都查不到；`entity_items` / `journal` / `unit_events` / `turns` 行数一行不变。
 */
export const migration: Migration = {
    id: 'drop-legacy-tables',
    title: '删掉四张零读端旧表（events / rooms_v0 / bots_v0 / journal_entries_v0）',
    plan: {
        from: '`events`（停写）、`rooms_v0`、`bots_v0`、`journal_entries_v0`（三张留档表）',
        to: '不存在',
        note: '只 DROP 存在的那几张；`events` 的建表语句保留在 `createSchema`（更早的迁移还要往上写行）',
        rows: (rt) => {
            let total = 0;
            for (const table of ['events', 'rooms_v0', 'bots_v0', 'journal_entries_v0']) {
                if (!rt.hasTable(table)) continue;
                total += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            }
            return total;
        },
    },
    done: (rt) =>
        !['events', 'rooms_v0', 'bots_v0', 'journal_entries_v0'].some((table) => rt.hasTable(table)),
    up: (rt): void => {
        rt.transaction(() => {
            for (const table of ['events', 'rooms_v0', 'bots_v0', 'journal_entries_v0']) {
                if (!rt.hasTable(table)) continue;
                rt.db.exec(`DROP TABLE ${table}`);
            }
        });
    },
};
