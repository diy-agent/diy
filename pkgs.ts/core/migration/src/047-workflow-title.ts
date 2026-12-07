import type { Migration } from './types.js';

/**
 * 工作流的**短标题**（2026-12-04）：列表 / 房间标题 / 面包屑都用它，不再拿第一条工作项的标题凑。
 *
 * 用户口径：启动参数要一个「短标题」，作为工作流列表的展示标题 ——
 * 需求原文可能很长（几百字），列表里只该有一句话。
 *
 * 老数据：`title` 为空，读的时候回退到 `speech` / 第一条工作项（`toRun` 里兜）。
 */
export const migration: Migration = {
    id: 'workflow-title',
    title: 'workflow_runs.title（短标题，列表展示用）',
    plan: {
        from: '列表标题从第一条工作项标题推出来（长需求被截断得很丑）',
        to: 'run 自带一个短标题；老数据回退到 speech / 第一条工作项',
        note: '幂等：列存在就跳过',
    },
    done: (rt) => {
        const columns = rt.db.prepare("PRAGMA table_info('workflow_runs')").all() as { name: string }[];
        return columns.some((column) => column.name === 'title');
    },
    up: (rt) => {
        rt.db.exec("ALTER TABLE workflow_runs ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    },
};
