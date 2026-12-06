import type { Migration } from './types.js';

/**
 * 删掉 `flow_runs.task_id` —— 归属已由 `owner_type` / `owner_id` 完全接管（2026-12-06，u149）。
 *
 * `task_id` 是 053「归属抽象」留下的过渡列，当时的注释写的是
 * 「保留并继续写（双写一段时间）…… 等 project 入口跑顺再收」。现在收掉，理由三条：
 *
 *   ① **归属**：全库实测（lab 库 9 条 run）`task_id` 与 `owner_id` 逐行相同，
 *      且没有任何一条是 project 归属 —— 双写从来没写出过不同的值。
 *   ② **目录**：它唯一还剩的实质用途是让 `cwdOf` 反查任务 workspace 来定工作流房的 cwd。
 *      那条路已由 `room.data.dir`（`flow.start` 显式传入）与 `cwdOf` 的 project 分支接管。
 *   ③ **误导**：列名与实际语义不符（它装的是「归属容器」，项目 run 也塞在这里），
 *      留着会让后来的人以为不能删 —— 这种过时结构比缺失更贵。
 *
 * 先回填再删列：万一有环境里 `owner_id` 是空的（053 之前的老行），
 * 用 `task_id` 补上再删，避免归属凭空丢失。
 */
export const migration: Migration = {
    id: 'flow-drop-task-id',
    title: 'flow_runs：删 task_id（归属只走 owner_type / owner_id）',
    plan: {
        from: 'flow_runs.task_id + owner_type + owner_id（双写）',
        to: 'flow_runs.owner_type + owner_id（唯一归属来源）',
        note: '回填：owner_id 为空的行用 task_id 补；然后 DROP COLUMN task_id',
    },
    done: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(flow_runs)').all() as { name: string }[];
        return !cols.some((col) => col.name === 'task_id');
    },
    up: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(flow_runs)').all() as { name: string }[];
        const has = (name: string): boolean => cols.some((col) => col.name === name);
        if (!has('task_id')) return; // 已经是目标形状（新装库直接建表时就没有这列）

        // ① 回填：owner_id 缺失时用 task_id 补（053 之前的老行）
        if (has('owner_id')) {
            rt.db.exec(`UPDATE flow_runs SET owner_id = task_id WHERE owner_id IS NULL OR owner_id = '';`);
        }
        // ② 索引先删（它建在 task_id 上，列没了索引也没法留）
        rt.db.exec(`DROP INDEX IF EXISTS flow_runs_task;`);
        // ③ 删列
        rt.db.exec(`ALTER TABLE flow_runs DROP COLUMN task_id;`);
    },
};
