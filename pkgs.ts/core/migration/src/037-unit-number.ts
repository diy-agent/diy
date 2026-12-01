import type { Migration } from './types.js';

/**
 * 补列：`task_units.number` —— 给人看的**任务内编号**（`#3`），2026-12-01。
 *
 * 用户：「那这个不就是类似任务 id 吗？用数字行吗？」——任务已经有 `#52` 这种编号，
 * 需求/目标也该有；但**不能拿 `id`（`chaos-cases-drop`）当编号**去改：它是工具调用、
 * 父引用、事件、URL 的键，改一次全断。
 *
 * 所以两条并存，分工写死：
 *   · `id`     —— 机器键（slug）：工具参数 / 父引用 / URL。**永不变**
 *   · `number` —— 人看的号（`#3`）：任务内递增、**创建时分配、永不复用**（删了也不回收）
 *
 * 为什么不用现成的 `seq`：`seq` 是**同父下的展示顺序**，换挂点会重新拿号 —— 它天生会变，
 * 当引用会指错。号必须稳定，所以单独一列。
 *
 * 存量回填：按 `created_at`（同一时刻用 `seq`）铺成 1..N，与「创建顺序」一致。
 */
export const migration: Migration = {
    id: 'unit-number',
    title: '补列：task_units.number（给人看的任务内编号 #N）',
    plan: {
        from: 'task_units',
        to: '+ number',
        note: '按 created_at 回填 1..N（同任务内递增，永不复用）',
        rows: (rt) =>
            rt.hasTable('task_units')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM task_units').get() as { n: number }).n
                : -1,
    },
    done: (rt) => rt.columns('task_units').has('number'),
    up: (rt) => {
        rt.db.exec('ALTER TABLE task_units ADD COLUMN number INTEGER NOT NULL DEFAULT 0');
        // 回填：每个 task 内按创建顺序编号
        const rows = rt.db
            .prepare('SELECT task_id, id FROM task_units ORDER BY task_id, created_at, seq')
            .all() as Array<{ task_id: string; id: string }>;
        const next = new Map<string, number>();
        const update = rt.db.prepare('UPDATE task_units SET number = ? WHERE task_id = ? AND id = ?');
        for (const row of rows) {
            const n = (next.get(row.task_id) ?? 0) + 1;
            next.set(row.task_id, n);
            update.run(n, row.task_id, row.id);
        }
        rt.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS task_units_number ON task_units(task_id, number)');
    },
};
