import type { Migration, MigrationRuntime } from './types.js';

/**
 * 批次字段收口：`work_batches.accept` / `invariant` 并入 `plan`，再删这两列（2026-12-22，u57/u58）。
 *
 * 依据（生产 481 批）：accept 52、invariant 17，而 plan 164；accept 有 47/52 同批已有 plan，
 * invariant 17/17 都有 plan。两列无任何机器读取（只在界面「内部记录」与上下文里展示），
 * 属于与 plan 同类的自由文本 —— 同一个思路不另加字段：验收与约束写成 plan 里的
 * `验收：…` / `约束：…` 段落；发生过的过程 / 决策 / 进展写 journal。
 *
 * 数据迁移：**保留原文**，把非空 accept / invariant 按段落追加进 plan（已空 plan 则直接从该段起）。
 * 表名：116 之后叫 work_batches（更早 task_batches 也兜一下）。
 * 幂等：两列都不存在就跳过。
 */
function batchesTableOf(rt: MigrationRuntime): string | undefined {
    if (rt.hasTable('work_batches')) return 'work_batches';
    if (rt.hasTable('task_batches')) return 'task_batches';
    return undefined;
}

export const migration: Migration = {
    id: 'merge-batch-fields',
    title: '批次字段收口：accept / invariant 并入 plan 并删列',
    plan: {
        from: 'work_batches.accept（验收场景）/ invariant（跨条硬约束）——与 plan 同类的自由文本',
        to: '并入 work_batches.plan（`验收：…` / `约束：…` 段落）；删 accept / invariant 两列',
        note: '两列无机器读取、多数与 plan 并存；同一类思路不再各自加字段',
        rows: (rt) => {
            const table = batchesTableOf(rt);
            if (table === undefined) return 0;
            const cols = rt.columns(table);
            const parts: string[] = [];
            if (cols.has('accept')) parts.push("accept <> ''");
            if (cols.has('invariant')) parts.push("invariant <> ''");
            if (parts.length === 0) return 0;
            const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${parts.join(' OR ')}`).get() as {
                n: number;
            };
            return row.n;
        },
    },
    done: (rt) => {
        const table = batchesTableOf(rt);
        if (table === undefined) return true;
        const cols = rt.columns(table);
        return !cols.has('accept') && !cols.has('invariant');
    },
    up: (rt) => {
        rt.transaction(() => {
            const table = batchesTableOf(rt);
            if (table === undefined) return;
            const cols = rt.columns(table);
            if (!cols.has('accept') && !cols.has('invariant')) return;
            const fields = ['task_id', 'id', 'plan'];
            if (cols.has('accept')) fields.push('accept');
            if (cols.has('invariant')) fields.push('invariant');
            const rows = rt.db
                .prepare(`SELECT ${fields.join(', ')} FROM ${table} ORDER BY rowid ASC`)
                .all() as Array<{ task_id: string; id: string; plan?: unknown; accept?: unknown; invariant?: unknown }>;
            const update = rt.db.prepare(`UPDATE ${table} SET plan = ? WHERE task_id = ? AND id = ?`);
            let merged = 0;
            let acceptCount = 0;
            let invariantCount = 0;
            for (const row of rows) {
                const plan = typeof row.plan === 'string' ? row.plan : '';
                const accept = typeof row.accept === 'string' ? row.accept.trim() : '';
                const invariant = typeof row.invariant === 'string' ? row.invariant.trim() : '';
                if (accept === '' && invariant === '') continue;
                const parts: string[] = [];
                if (accept !== '') {
                    parts.push(`验收：${accept}`);
                    acceptCount += 1;
                }
                if (invariant !== '') {
                    parts.push(`约束：${invariant}`);
                    invariantCount += 1;
                }
                const mergedText = parts.join('\n\n');
                update.run(plan === '' ? mergedText : `${plan}\n\n${mergedText}`, row.task_id, row.id);
                merged += 1;
            }
            if (cols.has('accept')) rt.db.exec(`ALTER TABLE ${table} DROP COLUMN accept`);
            if (cols.has('invariant')) rt.db.exec(`ALTER TABLE ${table} DROP COLUMN invariant`);
            rt.log(
                `merge-batch-fields：${String(merged)} 条并入 plan（accept ${String(acceptCount)} / invariant ${String(invariantCount)}），${table} 去掉 accept / invariant`,
            );
        });
    },
};
