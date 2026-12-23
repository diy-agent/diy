import type { Migration, MigrationRuntime } from './types.js';

/**
 * 删列：`work_batches.memo`（2026-12-22 用户裁，u42 / 批 17；批 17 在最新 main 重做为迁移 141）。
 *
 * 为什么它该没了：批上的 `memo`（bot 记事本）与任务日志 `journal` 是同一个东西的两份写法 ——
 * memo 覆盖式、journal 追加式，同一件事写两处、迟早不一致。收敛口径（u42 设计稿方案 A）：
 * **当前还在生效的 → 批字段（plan / todos）；发生过的事实 → journal**。
 *
 * **存量不丢**：非空 memo 在删列前先追进 `work_journal`（kind=progress，at 取批的 updated_at）——
 * memo 是覆盖式当前值，直接 DROP 会把这些记录整批抹掉。
 *
 * 表名：120 之后叫 `work_batches`（更早 `task_batches`）。
 * 幂等：列不存在就跳过（新库由建表带一列、跑完这条之后也没有它；建表不能删，119/120 还会写它）。
 */

/** 这张库里批表叫哪个名字（120 之后是 work_batches；更早叫 task_batches） */
function batchesTableOf(rt: MigrationRuntime): string | undefined {
    if (rt.hasTable('work_batches')) return 'work_batches';
    if (rt.hasTable('task_batches')) return 'task_batches';
    return undefined;
}

export const migration: Migration = {
    id: 'drop-batch-memo',
    title: '删列：work_batches.memo（与 journal 重复；要记的写 journal）',
    plan: {
        from: 'work_batches.memo（bot 记事本）',
        to: '没有 memo；决策 / 踩坑 / 里程碑 / 评审写 journal',
        note: 'memo 与 journal 是同一件事的两种写法（覆盖 vs 追加），只留 journal 一份真源',
        rows: (rt) => {
            const table = batchesTableOf(rt);
            if (table === undefined) return 0;
            if (!rt.columns(table).has('memo')) return 0;
            const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE memo <> ''`).get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        const table = batchesTableOf(rt);
        if (table === undefined) return true;
        return !rt.columns(table).has('memo');
    },
    up: (rt) => {
        rt.transaction(() => {
            const table = batchesTableOf(rt);
            if (table === undefined) return;
            if (!rt.columns(table).has('memo')) return;
            const cols = rt.columns(table);
            if (rt.hasTable('work_journal') && rt.columns('work_journal').has('chat_id')) {
                const atColumn = cols.has('updated_at') ? 'updated_at' : 'created_at';
                const rows = rt.db
                    .prepare(
                        `SELECT task_id, memo, ${atColumn} AS at FROM ${table} WHERE memo IS NOT NULL AND memo <> '' ORDER BY rowid`,
                    )
                    .all() as Array<{ task_id: string; memo: string; at: number }>;
                if (rows.length > 0) {
                    const insert = rt.db.prepare(
                        'INSERT INTO work_journal (chat_id, at, kind, text, requirement, search_text) VALUES (?,?,?,?,NULL,?)',
                    );
                    for (const row of rows) {
                        insert.run(row.task_id, row.at, 'progress', row.memo, row.memo.slice(0, 2000));
                    }
                    rt.log(`drop-batch-memo：${rows.length} 条非空 memo 已追进 work_journal`);
                }
            }
            rt.db.exec(`ALTER TABLE ${table} DROP COLUMN memo`);
            rt.log(`drop-batch-memo：${table} 去掉 memo`);
        });
    },
};
