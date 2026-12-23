import type { Migration, MigrationRuntime } from './types.js';

/**
 * 批 22（2026-12-23）：`work_batches` 加两列 —— 批次类型 + flow 打勾态。
 *
 *   · `type` TEXT（nullable）：批次类型 id（`flows.json` 的 types；NULL = 未设 → 旧批，无 flow，不挡验收）；
 *   · `flow` TEXT（nullable，JSON）：`{ "steps": { "<stepId>": { "done": true, "at": 1790000000000 } } }`
 *     —— **只存打勾态、不存步骤清单**（flow 模板改动跟随最新模板）。
 *
 * 表名：120 之后叫 `work_batches`（更早 `task_batches`）。
 * 幂等：列已存在就跳过（新库也是老建表 + 这条 ALTER 补上；建表不写这两列）。
 */

function batchesTableOf(rt: MigrationRuntime): string | undefined {
    if (rt.hasTable('work_batches')) return 'work_batches';
    if (rt.hasTable('task_batches')) return 'task_batches';
    return undefined;
}

export const migration: Migration = {
    id: 'batch-flow',
    title: 'work_batches 加 type / flow（批次类型 + flow 打勾态）',
    plan: {
        from: 'work_batches 没有 type / flow 列（无批次类型概念）',
        to: 'work_batches.type TEXT（NULL=未设）+ work_batches.flow TEXT JSON（NULL=无 flow）；旧批不补默认类型',
        note: '只存打勾态不存步骤清单；旧批 type NULL → 无 flow、不挡验收',
        rows: (rt) => {
            const table = batchesTableOf(rt);
            if (table === undefined) return 0;
            const cols = rt.columns(table);
            if (cols.has('type') && cols.has('flow')) return 0;
            const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        const table = batchesTableOf(rt);
        if (table === undefined) return true;
        const cols = rt.columns(table);
        return cols.has('type') && cols.has('flow');
    },
    up: (rt) => {
        rt.transaction(() => {
            const table = batchesTableOf(rt);
            if (table === undefined) return;
            const cols = rt.columns(table);
            if (!cols.has('type')) rt.db.exec(`ALTER TABLE ${table} ADD COLUMN type TEXT`);
            if (!cols.has('flow')) rt.db.exec(`ALTER TABLE ${table} ADD COLUMN flow TEXT`);
            rt.log(`batch-flow：${table} 加 type / flow 两列`);
        });
    },
};
