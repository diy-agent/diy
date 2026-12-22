import type { Migration, MigrationRuntime } from './types.js';

/**
 * 列改名：`tasks.workspace` / `projects.workspace` → `dir`（2026-12-22 用户裁）。
 *
 * 为什么：`workspace` 是留给**项目集合**（一次 harness 里跨多个 project 的那个集合）的词，
 * 以后要用；现在还没开始做，不能让任务 / 项目的目录字段把名字占了。目录一直叫 `dir`
 * （实体 `data.dir`、RPC `tasks.create({ dir })`、UI），只有这两列还叫 `workspace` ——
 * 改成 `dir` 后这一层的老映射（`workspace ↔ data.dir`）也不存在了。
 *
 * 表名：排在 116（表名前缀 `work_`）之后，所以表叫 `work_tasks` / `work_projects`
 * （老名 `tasks` / `projects` 也兜一下）。
 * 幂等：列已经是 `dir` 就跳过（新库由 003 建表仍带 `workspace` 列给老迁移用，跑完这条后才是 `dir`）。
 */
function tableOf(rt: MigrationRuntime, next: string, legacy: string): string | undefined {
    if (rt.hasTable(next)) return next;
    if (rt.hasTable(legacy)) return legacy;
    return undefined;
}

export const migration: Migration = {
    id: 'task-dir-rename',
    title: '列改名：tasks / projects 的 workspace → dir（workspace 留给以后的项目集合）',
    plan: {
        from: 'work_tasks.workspace / work_projects.workspace（目录字段）',
        to: 'work_tasks.dir / work_projects.dir',
        note: '同一列换个名：值不动，只是把 workspace 这个词让给以后的项目集合',
        rows: (rt) => {
            let n = 0;
            const tasks = tableOf(rt, 'work_tasks', 'tasks');
            if (tasks !== undefined && rt.columns(tasks).has('workspace')) {
                n += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${tasks} WHERE workspace IS NOT NULL`).get() as { n: number }).n;
            }
            const projects = tableOf(rt, 'work_projects', 'projects');
            if (projects !== undefined && rt.columns(projects).has('workspace')) {
                n += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${projects} WHERE workspace IS NOT NULL`).get() as { n: number }).n;
            }
            return n;
        },
    },
    done: (rt) => {
        const tasks = tableOf(rt, 'work_tasks', 'tasks');
        if (tasks !== undefined) {
            const cols = rt.columns(tasks);
            if (cols.has('workspace') || !cols.has('dir')) return false;
        }
        const projects = tableOf(rt, 'work_projects', 'projects');
        if (projects !== undefined) {
            const cols = rt.columns(projects);
            if (cols.has('workspace') || !cols.has('dir')) return false;
        }
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            const done: string[] = [];
            const tasks = tableOf(rt, 'work_tasks', 'tasks');
            if (tasks !== undefined && rt.columns(tasks).has('workspace')) {
                rt.db.exec(`ALTER TABLE ${tasks} RENAME COLUMN workspace TO dir`);
                done.push(tasks);
            }
            const projects = tableOf(rt, 'work_projects', 'projects');
            if (projects !== undefined && rt.columns(projects).has('workspace')) {
                rt.db.exec(`ALTER TABLE ${projects} RENAME COLUMN workspace TO dir`);
                done.push(projects);
            }
            rt.log(`task-dir-rename：${done.length === 0 ? '已无 workspace 列' : `${done.join(' / ')} 的 workspace 改名 dir`}`);
        });
    },
};
