import type { Migration } from './types.js';

/**
 * `title` 退役：把老行里只剩 `title` 的那句话搬进 `requirement`（2026-12-09 用户裁）。
 *
 * 人原话：「不要 title，根据场景的 view 宽度截取需求前几个字即可」—— 短名是同一个意思的
 * 第二份写法，改一处忘一处就分叉。字段合并之后：`requirement` 是这条工作唯一的名字，
 * 需要短形态时现截（`unitLabel()`）。
 *
 * ## 这一条只做搬字，不删列
 *
 * `title` 列留着（`NOT NULL`，SQLite 删列要重建表）—— 与 `body` / `accept` / `parent_id`
 * 同一条取舍：代码不再读写它，留着是零成本死列。
 *
 * 判据：没有 `requirement` 或为空的 `title` 非空行才算「待搬」。
 */
export const migration: Migration = {
    id: 'unit-requirement-from-title',
    title: 'title 退役：老行的 title 搬进 requirement',
    plan: {
        from: 'requirement 为空、内容只在 title 里的老行',
        to: 'requirement = title（title 列保留但不再读写）',
        note: '只搬空 requirement 的行；已有 requirement 的一律不动',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            return (
                rt.db
                    .prepare(
                        "SELECT COUNT(*) AS n FROM task_units WHERE title <> '' AND (requirement IS NULL OR requirement = '')",
                    )
                    .get() as { n: number }
            ).n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        if (!rt.columns('task_units').has('requirement')) return false;
        return (
            (
                rt.db
                    .prepare(
                        "SELECT COUNT(*) AS n FROM task_units WHERE title <> '' AND (requirement IS NULL OR requirement = '')",
                    )
                    .get() as { n: number }
            ).n === 0
        );
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        if (!rt.columns('task_units').has('requirement')) return;
        const result = rt.db
            .prepare("UPDATE task_units SET requirement = title WHERE title <> '' AND (requirement IS NULL OR requirement = '')")
            .run();
        rt.log(`title 退役：${String(result.changes)} 行的 title 搬进 requirement`);
    },
};
