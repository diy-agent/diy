import type { Migration } from './types.js';

/**
 * 删掉 `tasks.focus_unit`（2026-12-13 用户裁：「聚焦改为批次」）。
 *
 * ## 为什么它该没了
 *
 * 它是 2026-12-09 的产物：那时账本是「一条条平铺的需求」，「现在做哪条」只能挂在任务上做单值。
 * 2026-12-12 之后工作范围收敛成**当前批次**（`task_batches` 的 active 一条），而「这一批里
 * 正在做哪件事」由批内 todo 的勾表达 —— 单条需求上的焦点既没人读，也会和批次打架
 * （聚焦到你此刻不在做的那条，界面和模型都会以为是它）。
 *
 * ## 顺带的影响：产物归属
 *
 * 自动识别到的地址原来挂在「聚焦的那条」上（`appendItem` → `focusedUnitOf`）。
 * 焦点没了之后没有「这一轮在做哪条」，于是**不再猜**：自动识别只按任务记（`unit_id = ''`），
 * agent 要挂到具体条目上就显式用 `work_artifact`。判据没变 ——「定不出归属就不假装定得出」。
 *
 * 幂等：列不存在就跳过（新库的建表语句里已经没有它了）。
 */
export const migration: Migration = {
    id: 'drop-task-focus',
    title: '删列：tasks.focus_unit（单条需求的焦点退役，工作范围 = 当前批次）',
    plan: {
        from: 'tasks.focus_unit 指着「现在做的那条需求」',
        to: '工作范围 = 当前批次；批内 todo 的勾表达在做什么',
        note: '单条焦点与批次模型打架：赚不到新的信息，又会让界面/模型以为在干别的那条',
        rows: (rt) => {
            if (!rt.hasTable('tasks') || !rt.columns('tasks').has('focus_unit')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE focus_unit IS NOT NULL').get() as {
                n: number;
            };
            return row.n;
        },
    },
    done: (rt) => !rt.hasTable('tasks') || !rt.columns('tasks').has('focus_unit'),
    up: (rt) => {
        if (!rt.hasTable('tasks')) return;
        // SQLite 的 DROP COLUMN 要求没有索引/视图引用它；focus_unit 从建列起就没有索引
        if (rt.columns('tasks').has('focus_unit')) rt.db.exec('ALTER TABLE tasks DROP COLUMN focus_unit');
    },
};
