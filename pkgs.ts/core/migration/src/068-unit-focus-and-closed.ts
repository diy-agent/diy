import type { Migration } from './types.js';

/**
 * 账本与任务同构：`task_units` 收成 open / closed，任务上补一条**聚焦指针**（2026-12-09 用户裁）。
 *
 * 人原话：「卡和任务同构，open/closed 状态」「理论上我们同时只能聚焦一个卡」。
 *
 * ## 这一条做三件事
 *
 * 1. `tasks` 加 `focus_unit TEXT`（NULL = 没聚焦）。聚焦是**任务级单值** —— 数据库保证
 *    「同时只聚焦一张」，而不是靠提醒词劝。
 * 2. `task_units.status`：`done` → `closed`；`doing` → `open`。
 * 3. **把老库的 `doing` 折成聚焦**：一个任务如果只有一条 doing，它就是聚焦；
 *    有多条（实测 2~3 条很常见，正是这次要收掉的问题）时取**最后更新**的那条，
 *    其余回 open 留在 ready 里等人挑。一条都不丢、也不假装它们同时在做。
 *
 * ## 幂等
 *
 * `done` 的判据：`tasks` 有 `focus_unit` 列，且 `task_units` 里没有 `doing` / `done` 这两种值。
 * 转换是单向覆盖（不会因为重跑把 closed 又改回去）。
 */
export const migration: Migration = {
    id: 'unit-focus-and-closed',
    title: '账本与任务同构：open/closed + 任务级聚焦指针',
    plan: {
        from: 'task_units 三态（open / doing / done），没有「在做」的任务级表达',
        to: 'status 只剩 open / closed；tasks.focus_unit 记住现在做的那条（老的 doing 折过去）',
        note: '多条 doing 时取最后更新的那条当聚焦，其余回 open（不丢条目）',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            return (
                rt.db
                    .prepare(
                        "SELECT COUNT(*) AS n FROM task_units WHERE status NOT IN ('open','closed')",
                    )
                    .get() as { n: number }
            ).n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        if (!rt.hasTable('tasks')) return true;
        if (!rt.columns('tasks').has('focus_unit')) return false;
        return (
            (
                rt.db
                    .prepare("SELECT COUNT(*) AS n FROM task_units WHERE status NOT IN ('open','closed')")
                    .get() as { n: number }
            ).n === 0
        );
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;

        if (rt.hasTable('tasks') && !rt.columns('tasks').has('focus_unit')) {
            rt.db.exec('ALTER TABLE tasks ADD COLUMN focus_unit TEXT');
        }

        interface Doing {
            task_id: string;
            id: string;
            updated_at: number;
        }
        const doing = rt.db
            .prepare("SELECT task_id, id, updated_at FROM task_units WHERE status = 'doing'")
            .all() as unknown as Doing[];

        // 每个任务取「最后更新的那条 doing」当聚焦；其余 doing 回 open（它们仍在 ready 里）
        const chosen = new Map<string, Doing>();
        for (const row of doing) {
            const prev = chosen.get(row.task_id);
            if (prev === undefined || row.updated_at > prev.updated_at) chosen.set(row.task_id, row);
        }
        if (rt.hasTable('tasks') && rt.columns('tasks').has('focus_unit')) {
            const setFocus = rt.db.prepare('UPDATE tasks SET focus_unit = ? WHERE id = ?');
            for (const [taskId, row] of chosen) setFocus.run(row.id, taskId);
        }

        rt.db.exec("UPDATE task_units SET status = 'open' WHERE status = 'doing'");
        rt.db.exec("UPDATE task_units SET status = 'closed' WHERE status = 'done'");
        rt.db.exec("UPDATE task_units SET status = 'open' WHERE status NOT IN ('open','closed')");

        rt.log(
            `账本与任务同构：${String(doing.length)} 条 doing 折成 ${String(chosen.size)} 个聚焦（其余回 open），done → closed`,
        );
    },
};
