import type { Migration, MigrationRuntime } from './types.js';

/**
 * Work 工作类型（2027-01-02，Work #352 u7 数据层）：
 *
 *   · `work_works.type_id TEXT` —— Work 的工作类型 id（来自项目规范的 `types`；NULL = 未选类型）。
 *     换 type 切 flow 并重置游标：`flow_id` = 当前 flow id（currentFlowId）、`flow_current` = 阶段游标。
 *   · **旧 `flow_id` / `flow_current` 保留读兼容**：老 Works（只有旧两列、没有 type）继续按原值解析，
 *     `type_id` 为 NULL。不在迁移里从 flow_id 反推 type —— 规范的 `types` 在 `<home>/flow/` 文件里，
 *     迁移 runtime 读不到；等项目管理/写路径按规范解析即可。
 *
 * 幂等：表 / 列不存在就跳过（迁移回放 / 老库搬家途中）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'work-type',
    title: 'Work 工作类型：work_works.type_id（换 type 切 flow；旧 flow_id / flow_current 读兼容）',
    plan: {
        from: 'work_works（flow_id / flow_current，无 type 列）',
        to: 'work_works.type_id（可空；与 flow_id / flow_current 并存）',
        note: '只加列：老 Work 的 type_id 为 NULL，沿用旧 flow_id / flow_current（读兼容）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_works') && !hasColumn(rt, 'work_works', 'type_id')
                ? Number(
                      (rt.db.prepare('SELECT COUNT(*) AS n FROM work_works').get() as { n?: unknown } | undefined)?.n ??
                          0,
                  )
                : 0,
    },
    done: (rt) => !rt.hasTable('work_works') || hasColumn(rt, 'work_works', 'type_id'),
    up: (rt) => {
        if (!rt.hasTable('work_works')) return;
        if (!hasColumn(rt, 'work_works', 'type_id')) {
            rt.db.exec('ALTER TABLE work_works ADD COLUMN type_id TEXT');
        }
        rt.log('work-type：work_works.type_id 就绪（旧 flow_id / flow_current 保留读兼容）');
    },
};
