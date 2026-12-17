import type { Migration } from './types.js';

/**
 * 领域术语 `unit` → `requirement` 全量对齐（2026-12-17 用户：
 * 「工具名和字段名已经不匹配了 unit 这个词都要更新为 requirement」）。
 *
 * ## 做什么
 *
 * 把 2026-12-16 批次为中心之后残留的 `unit` 名字在**存储层**也对齐：
 *   · 表 `work_units` → `work_requirements`（索引 `work_units_number` / `work_units_task`
 *     → `work_requirements_number` / `work_requirements_task`）
 *   · 列 `work_artifacts.unit_id` → `requirement_id`（索引 `work_artifacts_unit`
 *     → `work_artifacts_requirement`）
 *   · 列 `work_journal.unit` → `requirement`
 *   · 编号游标 `work_counters.scope`：`unit:<task>` → `requirement:<task>`、
 *     `unitnum:<task>` → `requirementnum:<task>`
 *
 * ## 不动什么
 *
 * 历史迁移（001–124）与 `createSchema` 仍用旧名（它们在 116/125 之前跑），
 * 迁移 108 的留档表 `task_units_legacy` 一并改名 `task_requirements_legacy`（历史行原样保留）。
 */
export const migration: Migration = {
    id: 'requirement-rename',
    title: 'unit 术语清理：work_units→work_requirements、unit_id→requirement_id、journal.unit→requirement',
    plan: {
        from: '表 work_units；列 work_artifacts.unit_id / work_journal.unit；游标 unit:<task> / unitnum:<task>',
        to: '表 work_requirements；列 requirement_id / requirement；游标 requirement:<task> / requirementnum:<task>',
        note: '只改名与索引重建；历史迁移、createSchema、task_units_legacy 不作为对象；幂等',
        rows: (rt): number => {
            if (!rt.hasTable('work_requirements') && !rt.hasTable('work_units')) return 0;
            const table = rt.hasTable('work_requirements') ? 'work_requirements' : 'work_units';
            return (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        },
    },
    done: (rt): boolean => {
        if (rt.hasTable('work_units') || rt.hasTable('task_units_legacy')) return false;
        if (rt.hasTable('work_artifacts') && rt.columns('work_artifacts').has('unit_id')) return false;
        if (rt.hasTable('work_journal') && rt.columns('work_journal').has('unit')) return false;
        if (rt.hasTable('work_counters')) {
            const old = rt.db
                .prepare(
                    "SELECT COUNT(*) AS n FROM work_counters WHERE scope LIKE 'unit:%' OR scope LIKE 'unitnum:%'",
                )
                .get() as { n: number };
            if (old.n > 0) return false;
        }
        return true;
    },
    up: (rt): void => {
        const { db } = rt;
        rt.transaction(() => {
            if (rt.hasTable('work_units') && !rt.hasTable('work_requirements')) {
                db.exec('ALTER TABLE work_units RENAME TO work_requirements');
            }
            if (rt.hasTable('task_units_legacy') && !rt.hasTable('task_requirements_legacy')) {
                db.exec('ALTER TABLE task_units_legacy RENAME TO task_requirements_legacy');
            }
            if (rt.hasTable('work_requirements')) {
                db.exec('DROP INDEX IF EXISTS work_units_number');
                db.exec('DROP INDEX IF EXISTS work_units_task');
                db.exec(
                    'CREATE UNIQUE INDEX IF NOT EXISTS work_requirements_number ON work_requirements(task_id, number)',
                );
                db.exec('CREATE INDEX IF NOT EXISTS work_requirements_task ON work_requirements(task_id, seq)');
            }
            if (rt.hasTable('work_artifacts')) {
                const cols = rt.columns('work_artifacts');
                if (cols.has('unit_id') && !cols.has('requirement_id')) {
                    db.exec('ALTER TABLE work_artifacts RENAME COLUMN unit_id TO requirement_id');
                }
                if (cols.has('unit_id') || cols.has('requirement_id')) {
                    db.exec('DROP INDEX IF EXISTS work_artifacts_unit');
                    db.exec(
                        'CREATE INDEX IF NOT EXISTS work_artifacts_requirement ON work_artifacts(chat_id, requirement_id)',
                    );
                }
            }
            if (rt.hasTable('work_journal')) {
                const cols = rt.columns('work_journal');
                if (cols.has('unit') && !cols.has('requirement')) {
                    db.exec('ALTER TABLE work_journal RENAME COLUMN unit TO requirement');
                }
            }
            if (rt.hasTable('work_counters')) {
                db.prepare(
                    "UPDATE work_counters SET scope = 'requirement:' || substr(scope, 6) WHERE scope LIKE 'unit:%'",
                ).run();
                db.prepare(
                    "UPDATE work_counters SET scope = 'requirementnum:' || substr(scope, 9) WHERE scope LIKE 'unitnum:%'",
                ).run();
            }
            rt.log('requirement-rename：work_units→work_requirements；unit_id→requirement_id；journal.unit→requirement');
        });
    },
};
