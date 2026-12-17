import type { Migration } from './types.js';

/**
 * 批次为中心（2026-12-16 用户裁）：`work_batches` 加 `memo` 列 + 把**没进任何批的 open 需求**
 * 迁进每个任务的一条 `prep` 批「迁移遗留（未归类）」。
 *
 * ## 为什么
 *
 * 1. 批次成了唯一容器：所有需求都必须落在某一批里（取消「待选池」）。历史上有 122 条 open 需求
 *    不进任何批（批次语义 2026-12-13 合入 main 之前留下的），不迁移的话它们会成为永久的孤儿，
 *    既不在上下文里也不在任何批卡上。
 * 2. 批上新增 `memo`（bot 的记事本）：防压缩忘事，随时写一两句。
 *
 * ## 怎么做
 *
 * 只做两件事：给 `work_batches` 加 `memo` 列（缺才加）；把「open 且不在任何批 requirements 里」
 * 的需求按任务归到一条新建的 `prep` 批（标题固定「迁移遗留（未归类）」，批号走原有
 * `batch:<task>` 计数器，不回收）。已收批 / 已关闭需求一概不动。
 *
 * 迁移是幂等的：孤儿清完就 done；之后再运行 up 不会重复建批（因为已无孤儿）。
 */
const LEGACY_TITLE = '迁移遗留（未归类）';

interface OrphanRow {
    task_id: string;
    id: string;
    seq: number;
}

function parseRequirements(raw: unknown): string[] {
    if (typeof raw !== 'string' || raw.trim() === '') return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
        return [];
    }
}

function orphansByTask(rt: { db: import('node:sqlite').DatabaseSync; hasTable(name: string): boolean }): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!rt.hasTable('work_units') || !rt.hasTable('work_batches')) return out;
    const inBatch = new Set<string>();
    const batches = rt.db.prepare('SELECT task_id, requirements FROM work_batches').all() as Array<{
        task_id: string;
        requirements: string | null;
    }>;
    for (const batch of batches) {
        for (const id of parseRequirements(batch.requirements)) inBatch.add(`${batch.task_id}\u0000${id}`);
    }
    const rows = rt.db
        .prepare("SELECT task_id, id, seq FROM work_units WHERE status = 'open' ORDER BY task_id, seq, id")
        .all() as unknown as OrphanRow[];
    for (const row of rows) {
        if (inBatch.has(`${row.task_id}\u0000${row.id}`)) continue;
        const list = out.get(row.task_id);
        if (list === undefined) out.set(row.task_id, [row.id]);
        else list.push(row.id);
    }
    return out;
}

export const migration: Migration = {
    id: 'batch-center',
    title: '批次为中心：work_batches.memo 列 + 未进批的 open 需求迁进「迁移遗留」准备批',
    plan: {
        from: 'work_batches 无 memo 列；有些 open 需求不在任何批里（待选池）',
        to: 'work_batches.memo（bot 记事本）；每个任务遗留的 open 需求归入一条 prep 批「迁移遗留（未归类）」',
        note: '只动未进批的 open 需求；已收批 / 已关需求不动；幂等',
        rows: (rt): number => {
            let n = 0;
            for (const list of orphansByTask(rt).values()) n += list.length;
            return n;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('work_batches')) return true;
        if (!rt.columns('work_batches').has('memo')) return false;
        return orphansByTask(rt).size === 0;
    },
    up: (rt): void => {
        const cols = rt.columns('work_batches');
        if (!cols.has('memo')) {
            rt.db.exec("ALTER TABLE work_batches ADD COLUMN memo TEXT NOT NULL DEFAULT ''");
        }
        const orphans = orphansByTask(rt);
        if (orphans.size === 0) return;
        rt.transaction(() => {
            for (const [taskId, ids] of orphans) {
                const counter = rt.db
                    .prepare(
                        'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                            'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
                    )
                    .get(`batch:${taskId}`) as { n: number };
                const batchId = String(counter.n);
                rt.db
                    .prepare(
                        'INSERT INTO work_batches (task_id, id, title, requirements, plan, todos, accept, invariant, git, memo, notes, status, created_at, closed_at) ' +
                            "VALUES (?,?,?,?,'','[]','','','{}','','[]','prep',?,NULL)",
                    )
                    .run(taskId, batchId, LEGACY_TITLE, JSON.stringify(ids), Date.now());
            }
            rt.log(`batch-center：${String(orphans.size)} 个任务的未进批 open 需求已迁进「${LEGACY_TITLE}」准备批`);
        });
    },
};
