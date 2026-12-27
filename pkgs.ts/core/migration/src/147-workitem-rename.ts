import type { Migration, MigrationRuntime } from './types.js';

/**
 * requirement → WorkItem 改名（批 11 / u41；2026-12-27）。
 *
 * 拍板口径（docs/plans/2026-12-27-bot-first-architecture.md §11）：
 *   · `work_requirements` → `work_items`（一套，不并存两套）
 *   · 类型 / 工具 / RPC / UI 文案一并改（见同 PR 的代码改动）
 *
 * 这一步只动**库里的名字**（纯改名，值不变）：
 *   · 表 `work_requirements` → `work_items`；索引 `work_requirements_number` / `work_requirements_task`
 *     → `work_items_number` / `work_items_task`；列 `requirement`（正文）→ `workitem`
 *   · `work_batches.requirements`（JSON 数组）→ `work_items`
 *   · `work_artifacts.requirement_id` → `workitem_id`；索引 `work_artifacts_requirement` → `work_artifacts_workitem`
 *   · `work_journal.requirement`（它属于哪条 WorkItem 的 id）→ `workitem_id`
 *   · `work_delegations.parent_requirement_id` → `parent_workitem_id`
 *   · `work_counters` 游标前缀 `requirement:` / `requirementnum:` → `workitem:` / `workitemnum:`
 *
 * 幂等：每一步都先看旧名在不在（表 / 列 / 索引），重跑不重复改。
 * 老数据里的**正文**（chat_entries 里的 `ref:requirement:` 链接）不动 —— 读端仍认旧写法（refs.ts）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'workitem-rename',
    title: 'requirement→WorkItem 改名：work_requirements→work_items；requirement→workitem；requirement_id→workitem_id；显式列与游标一并改',
    plan: {
        from: '表 work_requirements（列 requirement）+ work_batches.requirements + requirement_id / parent_requirement_id + 游标 requirement: / requirementnum:',
        to: '表 work_items（列 workitem）+ work_batches.work_items + workitem_id / parent_workitem_id + 游标 workitem: / workitemnum:',
        note: '纯改名（ALTER TABLE / RENAME COLUMN / 索引重建 / UPDATE 游标），不搬行、不改值',
        rows: (rt) => {
            if (rt.hasTable('work_requirements')) {
                return (rt.db.prepare('SELECT COUNT(*) AS n FROM work_requirements').get() as { n: number }).n;
            }
            return rt.hasTable('work_items')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as { n: number }).n
                : -1;
        },
    },
    done: (rt) =>
        rt.hasTable('work_items') &&
        hasColumn(rt, 'work_items', 'workitem') &&
        !hasColumn(rt, 'work_items', 'requirement') &&
        hasColumn(rt, 'work_batches', 'work_items') &&
        !hasColumn(rt, 'work_batches', 'requirements') &&
        hasColumn(rt, 'work_artifacts', 'workitem_id') &&
        !hasColumn(rt, 'work_artifacts', 'requirement_id') &&
        hasColumn(rt, 'work_journal', 'workitem_id') &&
        !hasColumn(rt, 'work_journal', 'requirement') &&
        hasColumn(rt, 'work_delegations', 'parent_workitem_id') &&
        !hasColumn(rt, 'work_delegations', 'parent_requirement_id'),
    up: (rt) => {
        rt.transaction(() => {
            // ① 表名 + 索引名
            if (rt.hasTable('work_requirements') && !rt.hasTable('work_items')) {
                rt.db.exec('ALTER TABLE work_requirements RENAME TO work_items');
            }
            if (rt.hasTable('work_items')) {
                if (rt.columns('work_items').has('requirement') && !rt.columns('work_items').has('workitem')) {
                    rt.db.exec('ALTER TABLE work_items RENAME COLUMN requirement TO workitem');
                }
                rt.db.exec('DROP INDEX IF EXISTS work_requirements_number');
                rt.db.exec('DROP INDEX IF EXISTS work_requirements_task');
                rt.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS work_items_number ON work_items(task_id, number)');
                rt.db.exec('CREATE INDEX IF NOT EXISTS work_items_task ON work_items(task_id, seq)');
            }
            // ② work_batches.requirements → work_items
            if (hasColumn(rt, 'work_batches', 'requirements') && !hasColumn(rt, 'work_batches', 'work_items')) {
                rt.db.exec('ALTER TABLE work_batches RENAME COLUMN requirements TO work_items');
            }
            // ③ work_artifacts.requirement_id → workitem_id（+ 索引重建）
            if (hasColumn(rt, 'work_artifacts', 'requirement_id') && !hasColumn(rt, 'work_artifacts', 'workitem_id')) {
                rt.db.exec('ALTER TABLE work_artifacts RENAME COLUMN requirement_id TO workitem_id');
            }
            if (rt.hasTable('work_artifacts')) {
                rt.db.exec('DROP INDEX IF EXISTS work_artifacts_requirement');
                rt.db.exec(
                    'CREATE INDEX IF NOT EXISTS work_artifacts_workitem ON work_artifacts(chat_id, workitem_id)',
                );
            }
            // ④ work_journal.requirement → workitem_id
            if (hasColumn(rt, 'work_journal', 'requirement') && !hasColumn(rt, 'work_journal', 'workitem_id')) {
                rt.db.exec('ALTER TABLE work_journal RENAME COLUMN requirement TO workitem_id');
            }
            // ⑤ work_delegations.parent_requirement_id → parent_workitem_id
            if (
                hasColumn(rt, 'work_delegations', 'parent_requirement_id') &&
                !hasColumn(rt, 'work_delegations', 'parent_workitem_id')
            ) {
                rt.db.exec('ALTER TABLE work_delegations RENAME COLUMN parent_requirement_id TO parent_workitem_id');
            }
            // ⑥ 游标前缀（work_counters.scope）
            if (rt.hasTable('work_counters')) {
                rt.db.exec(
                    "UPDATE work_counters SET scope = 'workitem:' || substr(scope, 13) WHERE scope LIKE 'requirement:%'",
                );
                rt.db.exec(
                    "UPDATE work_counters SET scope = 'workitemnum:' || substr(scope, 16) WHERE scope LIKE 'requirementnum:%'",
                );
            }
            rt.log(
                'workitem-rename：work_requirements→work_items；requirement→workitem；work_batches.requirements→work_items；requirement_id→workitem_id；游标前缀 → workitem:',
            );
        });
    },
};
