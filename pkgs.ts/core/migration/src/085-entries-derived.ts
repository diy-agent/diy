import type { Migration } from './types.js';

/**
 * 公共日志彻底改成 item 的派生视图：`room_entries` 退役（2026-12-11，u240 收口）。
 *
 * ## 之前是什么
 *
 * 一条消息要写两处：`entity_items`（内容）与 `room_entries`（公共日志）。两份都在，
 * 就一定会漂 —— 实测差异：55 条早期条目从没进过日志、2 条正文被后来的迁移改过、
 * 4178 条时刻差几十毫秒。而「谁先谁后」也只有表里有。
 *
 * ## 现在是什么
 *
 * - 写：只写 `entity_items`（`say()` / `publishConclusion()`，条目在内存里维护）
 * - 读：`store.roomEntries()` = `entriesFromItems(itemsOf(room))`
 *   （`u-*` / `c-*` 的 chat item；`u-*` 里 `scope:'trace'` 的不进日志，见 084）
 *
 * ## 这条迁移做什么
 *
 * 只把老表改名成 `room_entries_v0` **留档**（不删）：
 *   · 出问题时还能逐条比对（对账脚本就靠它）；
 *   · 自检里挂在 `room_entries` 上的三条会因此跳过（它们的前置条件已经不存在）。
 *
 * 判据：`room_entries` 不在、`room_entries_v0` 在（或本来就没有 `room_entries`）。
 */
export const migration: Migration = {
    id: 'entries-derived',
    title: '公共日志改成 item 的派生视图（room_entries 退役）',
    plan: {
        from: '`room_entries` 与 `entity_items` 各写一份（会漂；顺序只有表里有）',
        to: '只写 items，日志读时派生；老表改名 `room_entries_v0` 留档',
        note: '不删数据，只改名；自检里依赖该表的三条自动跳过',
        detail: (rt): string => {
            if (!rt.hasTable('room_entries')) return '没有 room_entries（新库或已改过）';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM room_entries').get() as { n: number };
            return `${String(row.n)} 条历史条目改名为 room_entries_v0 留档`;
        },
    },
    done: (rt): boolean => !rt.hasTable('room_entries'),
    up: (rt): void => {
        if (!rt.hasTable('room_entries')) return;
        rt.transaction(() => {
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM room_entries').get() as { n: number };
            rt.renameToBackup('room_entries');
            rt.log(`entries-derived：room_entries → room_entries_v0（${String(row.n)} 条留档，不再写入）`);
        });
    },
};
