import type { Migration, MigrationRuntime } from './types.js';

/**
 * WorkItem 优先级（2026-12-30，Work #278）。
 *
 * `work_items` 加 `priority TEXT`：
 *   · `P0`（最高）/ `P1` / `P2` / `P3`；`NULL` = 未设（**没有默认值** —— 存量行全 NULL）。
 *   · 优先级挂在 WorkItem 上；**Work 级优先级 = 它的 WorkItems 的最大优先级投影**（P0 最高）——
 *     不落列、不迁移，实时算（`priorityByWork` / `workItemBoard().priority` / `vars.works`）。
 *
 * 幂等：列已存在就跳过（不改历史迁移文件）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'workitem-priority',
    title: 'work_items +priority（WorkItem 优先级 P0-P3 / NULL 未设；Work 优先级 = WorkItems 最大优先级投影）',
    plan: {
        from: 'work_items 无优先级列',
        to: 'work_items.priority TEXT（P0 / P1 / P2 / P3；NULL = 未设）',
        note: '只加列，不搬数据；可逆性：DROP COLUMN（本轮不删）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_items')
                ? Number(
                      (rt.db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as { n?: unknown } | undefined)?.n ??
                          0,
                  )
                : 0,
    },
    done: (rt) => !rt.hasTable('work_items') || hasColumn(rt, 'work_items', 'priority'),
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_items')) {
                rt.log('workitem-priority：work_items 不存在（跳过）');
                return;
            }
            if (hasColumn(rt, 'work_items', 'priority')) {
                rt.log('workitem-priority：priority 已存在（跳过）');
                return;
            }
            rt.db.exec('ALTER TABLE work_items ADD COLUMN priority TEXT');
            rt.log('workitem-priority：work_items 加列 priority TEXT（存量 NULL = 未设）');
        });
    },
};
