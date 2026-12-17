import type { Migration } from './types.js';

/**
 * 需求全部归批（2026-12-17 用户裁）：
 *
 * 「『收件箱』改为『待处理』，数据重构脚本里把所有未完成的未分批次的需求都归纳为这个待处理，
 *   把已完成的单独需求都归纳到『已完成未分批次』的一个批次里，这样数据都一致了」
 *
 * ## 做什么
 *
 * 1. 旧的「收件箱」/「迁移遗留（未归类）」批（都算待处理语义）统一归并成每任务一条 `prep` 批
 *    **「待处理」**（多条时合并成员；多余的打 closed + 标题「待处理（已合并）」）。
 * 2. 不在任何批里的 **未完成** 需求（`status !== 'closed'`，即 open / done）→ 追加进该任务的「待处理」批。
 * 3. 不在任何批里的 **已完成** 需求（`status === 'closed'`）→ 归进该任务的 `closed` 批
 *    **「已完成未分批次」**（历史里可见，不进 vars.batches 上下文）。
 * 4. 幂等：所有需求都在某个批里、且没有收件箱 / 迁移遗留标题 ⇒ done。
 */
const PENDING_TITLE = '待处理';
const FINISHED_TITLE = '已完成未分批次';
const MERGED_TITLE = '待处理（已合并）';
const LEGACY_TITLES = new Set(['收件箱', '迁移遗留（未归类）']);

interface BatchRow {
    task_id: string;
    id: string;
    title: string;
    requirements: string | null;
    status: string;
}

interface UnitRow {
    task_id: string;
    id: string;
    status: string;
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

interface Analysis {
    pending: Map<string, string[]>;
    finished: Map<string, string[]>;
    legacy: Map<string, BatchRow[]>;
    legacyCount: number;
    orphanCount: number;
}

function analyze(rt: { db: import('node:sqlite').DatabaseSync }): Analysis {
    const inBatch = new Set<string>();
    const legacy = new Map<string, BatchRow[]>();
    const batches = rt.db
        .prepare('SELECT task_id, id, title, requirements, status FROM work_batches')
        .all() as unknown as BatchRow[];
    for (const batch of batches) {
        for (const id of parseRequirements(batch.requirements)) inBatch.add(`${batch.task_id}\u0000${id}`);
        if (LEGACY_TITLES.has(batch.title)) {
            const list = legacy.get(batch.task_id);
            if (list === undefined) legacy.set(batch.task_id, [batch]);
            else list.push(batch);
        }
    }
    const pending = new Map<string, string[]>();
    const finished = new Map<string, string[]>();
    const units = rt.db
        .prepare('SELECT task_id, id, status FROM work_units ORDER BY task_id, seq, id')
        .all() as unknown as UnitRow[];
    let orphanCount = 0;
    for (const unit of units) {
        if (inBatch.has(`${unit.task_id}\u0000${unit.id}`)) continue;
        orphanCount += 1;
        const map = unit.status === 'closed' ? finished : pending;
        const list = map.get(unit.task_id);
        if (list === undefined) map.set(unit.task_id, [unit.id]);
        else list.push(unit.id);
    }
    let legacyCount = 0;
    for (const list of legacy.values()) legacyCount += list.length;
    return { pending, finished, legacy, legacyCount, orphanCount };
}

function nextBatchId(rt: { db: import('node:sqlite').DatabaseSync }, taskId: string): string {
    const row = rt.db
        .prepare(
            'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
        )
        .get(`batch:${taskId}`) as { n: number };
    return String(row.n);
}

function insertBatch(
    rt: { db: import('node:sqlite').DatabaseSync },
    input: { taskId: string; title: string; status: 'prep' | 'closed'; requirements: string[] },
): { taskId: string; id: string } {
    const id = nextBatchId(rt, input.taskId);
    const now = Date.now();
    rt.db
        .prepare(
            'INSERT INTO work_batches ' +
                '(task_id, id, title, requirements, plan, todos, accept, invariant, git, memo, notes, status, created_at, closed_at) ' +
                "VALUES (?,?,?,?,'','[]','','','{}','','[]',?,?,?)",
        )
        .run(
            input.taskId,
            id,
            input.title,
            JSON.stringify(input.requirements),
            input.status,
            now,
            input.status === 'closed' ? now : null,
        );
    return { taskId: input.taskId, id };
}

/** 合并去重（保序：先来的在后头） */
function appendUnique(target: string[], ids: readonly string[]): void {
    const seen = new Set(target);
    for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        target.push(id);
    }
}

export const migration: Migration = {
    id: 'batch-partition',
    title: '需求全部归批：未完成归「待处理」、已完成归「已完成未分批次」；收件箱改名待处理',
    plan: {
        from: '有需求不在任何批里（未分批次）；存在「收件箱」/「迁移遗留（未归类）」批',
        to: '未完成未入批 → prep 批「待处理」；已完成未入批 → closed 批「已完成未分批次」；旧名统一成「待处理」',
        note: '只移动未入批的需求 + 归并旧名批；已有的批与已入批需求不动；幂等',
        rows: (rt): number => {
            if (!rt.hasTable('work_batches') || !rt.hasTable('work_units')) return 0;
            const a = analyze(rt);
            return a.orphanCount + a.legacyCount;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('work_batches') || !rt.hasTable('work_units')) return true;
        const a = analyze(rt);
        return a.orphanCount === 0 && a.legacyCount === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('work_batches') || !rt.hasTable('work_units')) return;
        if (!rt.columns('work_batches').has('memo')) {
            rt.db.exec("ALTER TABLE work_batches ADD COLUMN memo TEXT NOT NULL DEFAULT ''");
        }
        const a = analyze(rt);
        const taskIds = new Set([...a.pending.keys(), ...a.finished.keys(), ...a.legacy.keys()]);
        if (taskIds.size === 0) return;
        rt.transaction(() => {
            const batchesOf = (taskId: string): BatchRow[] =>
                rt.db
                    .prepare('SELECT task_id, id, title, requirements, status FROM work_batches WHERE task_id = ?')
                    .all(taskId) as unknown as BatchRow[];
            const setBatch = (taskId: string, id: string, title: string, status: string, requirements: string[]): void => {
                const closedAt = status === 'closed' ? Date.now() : null;
                rt.db
                    .prepare(
                        'UPDATE work_batches SET title = ?, status = ?, requirements = ?, closed_at = ? WHERE task_id = ? AND id = ?',
                    )
                    .run(title, status, JSON.stringify(requirements), closedAt, taskId, id);
            };
            let movedPending = 0;
            let movedFinished = 0;
            for (const taskId of taskIds) {
                const legacy = a.legacy.get(taskId) ?? [];
                const pendingIds = a.pending.get(taskId) ?? [];
                const finishedIds = a.finished.get(taskId) ?? [];

                // ── 1) 未完成 → 「待处理」prep 批 ──
                if (legacy.length > 0 || pendingIds.length > 0) {
                    const all = batchesOf(taskId);
                    let target = all.find((batch) => batch.title === PENDING_TITLE);
                    const merged: string[] = [];
                    if (target !== undefined) appendUnique(merged, parseRequirements(target.requirements));
                    for (const batch of legacy) appendUnique(merged, parseRequirements(batch.requirements));
                    appendUnique(merged, pendingIds);
                    if (target === undefined) {
                        if (legacy.length > 0) {
                            target = legacy[0]!;
                        } else {
                            const created = insertBatch(rt, {
                                taskId,
                                title: PENDING_TITLE,
                                status: 'prep',
                                requirements: merged,
                            });
                            target = { task_id: taskId, id: created.id, title: PENDING_TITLE, requirements: JSON.stringify(merged), status: 'prep' };
                        }
                    }
                    setBatch(taskId, target.id, PENDING_TITLE, target.status === 'active' ? 'active' : 'prep', merged);
                    // 其余旧名批：成员已并走，打 closed 标成已合并（保留行，不删历史）
                    for (const batch of legacy) {
                        if (batch.id === target.id) continue;
                        setBatch(taskId, batch.id, MERGED_TITLE, 'closed', []);
                    }
                    movedPending += pendingIds.length;
                }

                // ── 2) 已完成 → 「已完成未分批次」closed 批 ──
                if (finishedIds.length > 0) {
                    const all = batchesOf(taskId);
                    let target = all.find((batch) => batch.title === FINISHED_TITLE);
                    const merged: string[] = [];
                    if (target !== undefined) appendUnique(merged, parseRequirements(target.requirements));
                    appendUnique(merged, finishedIds);
                    if (target === undefined) {
                        insertBatch(rt, {
                            taskId,
                            title: FINISHED_TITLE,
                            status: 'closed',
                            requirements: merged,
                        });
                    } else {
                        setBatch(taskId, target.id, FINISHED_TITLE, 'closed', merged);
                    }
                    movedFinished += finishedIds.length;
                }
            }
            rt.log(
                `batch-partition：未完成未入批 ${String(movedPending)} 条 → 「${PENDING_TITLE}」；` +
                    `已完成未入批 ${String(movedFinished)} 条 → 「${FINISHED_TITLE}」；` +
                    `旧名批 ${String(a.legacyCount)} 条并成待处理`,
            );
        });
    },
};
