import type { Migration, MigrationRuntime } from './types.js';

/**
 * 批（work_batches）彻底退役（2026-12-28，u65；设计 docs/plans/2026-12-28-retire-batches.md）。
 *
 * 四件事：
 *   1. `work_tasks.flow_current TEXT`：flow 游标从批迁到 Work 级（阶段 id | '__assess__' | null）。
 *      回填：对 flow_id 非空的 task，取它最近的未收批（closed_at IS NULL）的 flow.current；
 *      没有未收批再取最近一批（含已收）的 flow.current；都没有 = NULL。
 *   2. 删表 `work_batches`（含索引）。
 *   3. 删列 `work_tasks.model_key` / `reasoning_effort` / `instructions`（Work 级覆盖三列，无实际作用）。
 *   4. 重建 `work_flow_events`：去掉 `batch_id`（列改 Work 级历史），保留 append-only 触发器。
 *
 * 幂等：列已存在就跳过；表不存在就跳过；done() 覆盖全部新资源。
 * 回滚：迁移前备份（prod 副本演练走 ./sha.sh migrate verify）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function parseFlowCurrent(raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    try {
        const parsed = JSON.parse(raw) as { current?: unknown; exempt?: unknown };
        if (parsed.exempt === true) return null;
        if (parsed.current === null) return null;
        return typeof parsed.current === 'string' && parsed.current !== '' ? parsed.current : null;
    } catch {
        return null;
    }
}

export const migration: Migration = {
    id: 'retire-batches',
    title: '批退役：删 work_batches、删 work_tasks 三列覆盖、加 flow_current、work_flow_events 去 batch_id',
    plan: {
        from: 'work_batches（批）持 flow 游标；work_tasks 有 model_key / reasoning_effort / instructions；work_flow_events 带 batch_id',
        to: 'work_tasks.flow_current（Work 级 flow 游标）；work_batches 不存在；work_tasks 无三列覆盖；work_flow_events 无 batch_id',
        note: '不可逆删表 / 删列：迁移前备份；回填 flow_current 后删 work_batches',
        rows: (rt) => {
            const batches = rt.hasTable('work_batches')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_batches').get() as { n: number }).n
                : 0;
            const events = rt.hasTable('work_flow_events')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_flow_events').get() as { n: number }).n
                : 0;
            return Number(batches) + Number(events);
        },
    },
    done: (rt) => {
        if (rt.hasTable('work_batches')) return false;
        if (!hasColumn(rt, 'work_tasks', 'flow_current')) return false;
        const taskCols = rt.hasTable('work_tasks') ? rt.columns('work_tasks') : new Set<string>();
        if (taskCols.has('model_key') || taskCols.has('reasoning_effort') || taskCols.has('instructions')) return false;
        if (!rt.hasTable('work_flow_events')) return false;
        if (rt.columns('work_flow_events').has('batch_id')) return false;
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            // 1. work_tasks.flow_current + 回填（从批游标）
            if (rt.hasTable('work_tasks') && !rt.columns('work_tasks').has('flow_current')) {
                rt.db.exec('ALTER TABLE work_tasks ADD COLUMN flow_current TEXT');
            }
            if (rt.hasTable('work_tasks') && rt.hasTable('work_batches')) {
                const tasks = rt.db
                    .prepare('SELECT id, flow_id FROM work_tasks WHERE flow_id IS NOT NULL')
                    .all() as Array<{ id: string; flow_id: string }>;
                const batchCols = rt.columns('work_batches');
                if (batchCols.has('flow')) {
                    const pickLatest = rt.db.prepare(
                        'SELECT flow, closed_at FROM work_batches WHERE task_id = ? AND flow IS NOT NULL ' +
                            'ORDER BY (closed_at IS NULL) DESC, created_at DESC, rowid DESC LIMIT 1',
                    );
                    const update = rt.db.prepare('UPDATE work_tasks SET flow_current = ? WHERE id = ?');
                    for (const task of tasks) {
                        const row = pickLatest.get(task.id) as { flow?: unknown } | undefined;
                        if (row === undefined) continue;
                        const current = parseFlowCurrent(row.flow);
                        if (current !== null) update.run(current, task.id);
                    }
                }
            }

            // 2. 删 work_batches（索引随表删除）
            if (rt.hasTable('work_batches')) rt.db.exec('DROP TABLE work_batches');

            // 3. 删 work_tasks 三列覆盖
            if (rt.hasTable('work_tasks')) {
                const cols = rt.columns('work_tasks');
                for (const column of ['model_key', 'reasoning_effort', 'instructions']) {
                    if (cols.has(column)) rt.db.exec(`ALTER TABLE work_tasks DROP COLUMN ${column}`);
                }
            }

            // 4. work_flow_events 重建（去 batch_id；保留 append-only 触发器）
            if (rt.hasTable('work_flow_events') && rt.columns('work_flow_events').has('batch_id')) {
                rt.db.exec(`
                    DROP TRIGGER IF EXISTS work_flow_events_no_update;
                    DROP TRIGGER IF EXISTS work_flow_events_no_delete;
                    CREATE TABLE work_flow_events_v2 (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        task_id TEXT NOT NULL,
                        at INTEGER NOT NULL,
                        kind TEXT NOT NULL,
                        from_stage TEXT,
                        to_stage TEXT,
                        flow_id TEXT NOT NULL,
                        "by" TEXT NOT NULL,
                        reason TEXT
                    );
                    INSERT INTO work_flow_events_v2 (id, task_id, at, kind, from_stage, to_stage, flow_id, "by", reason)
                        SELECT id, task_id, at, kind, from_stage, to_stage, flow_id, "by", reason FROM work_flow_events;
                    DROP TABLE work_flow_events;
                    ALTER TABLE work_flow_events_v2 RENAME TO work_flow_events;
                    DROP INDEX IF EXISTS work_flow_events_task;
                    CREATE INDEX IF NOT EXISTS work_flow_events_task ON work_flow_events(task_id, at);
                    CREATE TRIGGER IF NOT EXISTS work_flow_events_no_update BEFORE UPDATE ON work_flow_events
                        BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
                    CREATE TRIGGER IF NOT EXISTS work_flow_events_no_delete BEFORE DELETE ON work_flow_events
                        BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
                `);
            }

            rt.log('retire-batches：删 work_batches；work_tasks +flow_current -model_key/reasoning_effort/instructions；work_flow_events 去 batch_id');
        });
    },
};
