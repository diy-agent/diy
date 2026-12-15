import type { Migration, MigrationRuntime } from './types.js';

/**
 * `entity_items.item` 里 `scope: 'room'` → `'public'`（2026-12-14，#73 Room → Chat）。
 *
 * ## 为什么
 *
 * `EventScope` 的 `'room'`（「这段对话所有成员都能读」）改名成 `'public'`；读端
 * `eventScopeOf` 已经把旧值归一（`room` 读作 `public`），这里把**落库的旧值**改掉，
 * 免得「读端双认」永远留着（生产 12714 行）。
 *
 * ## 幂等
 *
 * 只改 `scope === 'room'` 的行；改完 `done` 即 true。
 */
function roomScopeCount(rt: MigrationRuntime): number {
    if (!rt.hasTable('entity_items')) return 0;
    return (
        rt.db
            .prepare("SELECT COUNT(*) AS n FROM entity_items WHERE json_extract(item, '$.scope') = 'room'")
            .get() as { n: number }
    ).n;
}

export const migration: Migration = {
    id: 'scope-room-to-public',
    title: "事件作用域 scope: 'room' → 'public'（生产 12714 行）",
    plan: {
        from: "`entity_items.item.scope = 'room'`（Room → Chat 改名之前的落库值）",
        to: "`entity_items.item.scope = 'public'`",
        note: "只改 scope 字段；读端 eventScopeOf 本来双认（room 读作 public），迁移后双认可留",
        rows: (rt) => roomScopeCount(rt),
    },
    done: (rt) => roomScopeCount(rt) === 0,
    up: (rt): void => {
        if (roomScopeCount(rt) === 0) return;
        rt.transaction(() => {
            rt.db
                .prepare(
                    `UPDATE entity_items SET item = json_set(item, '$.scope', 'public')
                     WHERE json_extract(item, '$.scope') = 'room'`,
                )
                .run();
        });
    },
};
