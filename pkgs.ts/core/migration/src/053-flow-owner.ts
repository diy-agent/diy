import type { Migration } from './types.js';

/**
 * 工作流的「归属」抽象：task 或 project（2026-12-05）。
 *
 * 原来 `flow_runs.task_id` 写死了任务 —— 房间 cwd、任务 bot、对话留痕、列表全从它派生。
 * 要在项目上也起工作流，就得把「归属」变成一个字段对：`owner_type` + `owner_id`。
 *
 * `task_id` 保留并继续写（双写一段时间）：老代码 / 老数据都读它，等 project 入口跑顺再收。
 */
export const migration: Migration = {
    id: 'flow-owner',
    title: 'flow_runs：归属抽象（owner_type / owner_id）',
    plan: {
        from: 'flow_runs.task_id（写死任务）',
        to: 'flow_runs.owner_type + owner_id（task | project），task_id 双写兼容',
        note: '回填：owner_type=task、owner_id=task_id',
    },
    done: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(flow_runs)').all() as { name: string }[];
        return cols.some((col) => col.name === 'owner_type') && cols.some((col) => col.name === 'owner_id');
    },
    up: (rt) => {
        rt.db.exec(`
            ALTER TABLE flow_runs ADD COLUMN owner_type TEXT NOT NULL DEFAULT 'task';
            ALTER TABLE flow_runs ADD COLUMN owner_id TEXT;
        `);
        rt.db.exec(`UPDATE flow_runs SET owner_id = task_id WHERE owner_id IS NULL;`);
    },
};
