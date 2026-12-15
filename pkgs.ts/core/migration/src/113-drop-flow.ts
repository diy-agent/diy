import type { Migration, MigrationRuntime } from './types.js';

/**
 * 删除 flow（2026-12-15 用户裁：flow 整体删除，含 flow 房的历史数据）。
 *
 * ## 为什么
 *
 * 用户 2026-12-15：「flow已要求删除」→ 拍板「全删（含 14 个 flow 房的数据）」。
 * flow（run = 单元 + 阶段序列）这套模型与现在的「bot / 会话」对不上，代码已整体移除。
 *
 * ## 删什么
 *
 * 1. **3 张表**：`flow_step_runs`（子表，先删）/ `flow_runs` / `flow_specs`。
 * 2. **14 个 flow 房的历史数据**：flow 房的 id 就是 `flow_runs.id`。按 `deleteChat`
 *    的同一套口径逐张点名清（`entity_items` / `turns` / `asks` / `deliveries` /
 *    `bots` / `bot_messages` / `bot_session_state` / `journal` / `entity_links` / `drafts`）——
 *    生产实测：5430 条 items、95 条 turns、14 个 bots。
 *
 * ## 不可逆
 *
 * DROP 表 + 删房数据都不可逆。执行前由 `openStore` 的统一备份兜底（`backupBeforeMigrate`）。
 *
 * ## 幂等
 *
 * `done` = 3 张表都不在。已删过就跳过；表在但无法列 id（空库）也只删表。
 */
function flowRunIds(rt: MigrationRuntime): string[] {
    if (!rt.hasTable('flow_runs')) return [];
    return (rt.db.prepare('SELECT id FROM flow_runs').all() as Array<{ id: string }>).map((row) => String(row.id));
}

export const migration: Migration = {
    id: 'drop-flow',
    title: '删除 flow（3 张表 + flow 房的历史数据）',
    plan: {
        from: 'flow_runs / flow_step_runs / flow_specs，以及 14 个 flow 房的 items / turns / bots',
        to: '全部删除（不可逆）',
        note: '生产实测：5430 items / 95 turns / 14 bots；specs 0 条',
        rows: (rt) => flowRunIds(rt).length,
    },
    done: (rt) => !['flow_runs', 'flow_step_runs', 'flow_specs'].some((table) => rt.hasTable(table)),
    up: (rt): void => {
        const ids = flowRunIds(rt);
        rt.transaction(() => {
            if (ids.length > 0) {
                const marks = ids.map(() => '?').join(',');
                const remove = (sql: string): void => {
                    rt.db.prepare(sql).run(...ids);
                };
                if (rt.hasTable('entity_items')) remove(`DELETE FROM entity_items WHERE entity_id IN (${marks})`);
                if (rt.hasTable('turns')) remove(`DELETE FROM turns WHERE entity_id IN (${marks})`);
                if (rt.hasTable('asks')) remove(`DELETE FROM asks WHERE entity_id IN (${marks})`);
                if (rt.hasTable('deliveries')) remove(`DELETE FROM deliveries WHERE entity_id IN (${marks})`);
                if (rt.hasTable('bot_messages')) remove(`DELETE FROM bot_messages WHERE bot_id IN (${marks})`);
                if (rt.hasTable('bot_session_state')) remove(`DELETE FROM bot_session_state WHERE bot_id IN (${marks})`);
                if (rt.hasTable('bots')) remove(`DELETE FROM bots WHERE id IN (${marks})`);
                if (rt.hasTable('journal')) {
                    // 迁移 100 会把这一列从 room_id 改名成 bot_id；本条排在它之后，但仍双认
                    const column = rt.columns('journal').has('bot_id') ? 'bot_id' : 'room_id';
                    remove(`DELETE FROM journal WHERE ${column} IN (${marks})`);
                }
                if (rt.hasTable('entity_links')) {
                    rt.db
                        .prepare(`DELETE FROM entity_links WHERE from_id IN (${marks}) OR to_id IN (${marks})`)
                        .run(...ids, ...ids);
                }
                if (rt.hasTable('drafts')) remove(`DELETE FROM drafts WHERE owner_id IN (${marks})`);
            }
            /*
             * flow 时代的**孤儿 bot**（type = flow-stage / workflow）：它们的 run 行可能早就
             * 被删了（生产实测 2 个：`fl-01a264a9:audit` / `:apply`），所以按 id 匹配 flow_runs
             * 覆盖不到。这类 bot 不属于任何存活领域，一并清掉（消息 / 状态行都为空）。
             */
            if (rt.hasTable('bots')) {
                const stageBots = (
                    rt.db.prepare("SELECT id FROM bots WHERE type IN ('flow-stage','workflow')").all() as Array<{
                        id: string;
                    }>
                ).map((row) => String(row.id));
                if (stageBots.length > 0) {
                    const marks = stageBots.map(() => '?').join(',');
                    rt.db.prepare(`DELETE FROM bots WHERE id IN (${marks})`).run(...stageBots);
                    if (rt.hasTable('bot_messages')) {
                        rt.db.prepare(`DELETE FROM bot_messages WHERE bot_id IN (${marks})`).run(...stageBots);
                    }
                    if (rt.hasTable('bot_session_state')) {
                        rt.db.prepare(`DELETE FROM bot_session_state WHERE bot_id IN (${marks})`).run(...stageBots);
                    }
                }
            }
            rt.db.exec(`
                DROP TABLE IF EXISTS flow_step_runs;
                DROP TABLE IF EXISTS flow_runs;
                DROP TABLE IF EXISTS flow_specs;
            `);
        });
    },
};
