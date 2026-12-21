import type { Migration, MigrationRuntime } from './types.js';

/**
 * 删列：`work_tasks.summary` 与 `work_tasks.body`（2026-12-21 用户裁：「把 summary，body 字段也删掉」）。
 *
 * 为什么它该没了：任务只有标题（名字）+ 状态 + 归属项目 + 工作目录；「任务简报 / 正文」
 * 两列在账本（requirement）与批（plan / memo / todos）落地之后变成第二份互相漂移的叙述 ——
 * 人写的口径该进需求，bot 的执行规划该进批，两边都不再读这两列。
 *
 * 表名：排在 116（表名前缀 `work_`）之后，所以表叫 `work_tasks`（老名 `tasks` 也兜一下）。
 * 幂等：列不存在就跳过（新库由 003 建表带两列、跑完这条之后也没有它们）。
 */

/** 这张库里任务表叫哪个名字（116 之后是 work_tasks；更早叫 tasks） */
function tasksTableOf(rt: MigrationRuntime): string | undefined {
    if (rt.hasTable('work_tasks')) return 'work_tasks';
    if (rt.hasTable('tasks')) return 'tasks';
    return undefined;
}

export const migration: Migration = {
    id: 'drop-task-fields',
    title: '删列：work_tasks.summary / .body（任务只留标题，叙述归需求与批）',
    plan: {
        from: 'work_tasks.summary（一句话简报）+ work_tasks.body（正文）',
        to: '任务只留 title；叙述进 requirement / 批的 plan / memo',
        note: '两列与账本重复、又无人读：留着只会让人以为「任务正文」还是真源',
        rows: (rt) => {
            const table = tasksTableOf(rt);
            if (table === undefined) return 0;
            const cols = rt.columns(table);
            const parts: string[] = [];
            if (cols.has('summary')) parts.push("summary <> ''");
            if (cols.has('body')) parts.push("body <> ''");
            if (parts.length === 0) return 0;
            const row = rt.db
                .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${parts.join(' OR ')}`)
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        const table = tasksTableOf(rt);
        if (table === undefined) return true;
        const cols = rt.columns(table);
        return !cols.has('summary') && !cols.has('body');
    },
    up: (rt) => {
        rt.transaction(() => {
            const table = tasksTableOf(rt);
            if (table === undefined) return;
            const cols = rt.columns(table);
            // 两列都没有索引 / 视图引用，直接 DROP COLUMN
            if (cols.has('summary')) rt.db.exec(`ALTER TABLE ${table} DROP COLUMN summary`);
            if (cols.has('body')) rt.db.exec(`ALTER TABLE ${table} DROP COLUMN body`);
            rt.log(`drop-task-fields：${table} 去掉 summary / body`);
        });
    },
};
