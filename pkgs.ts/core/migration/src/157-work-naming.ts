import type { Migration, MigrationRuntime } from './types.js';

/**
 * 命名去遗留：统一叫 Work（2026-12-30，Work #256 u4；设计 docs/plans/2026-12-30-work-naming.md）。
 *
 * 只改名、不改列定义 / 不改数据（`ALTER TABLE … RENAME TO` + `RENAME COLUMN`）：
 *   1. 表：`work_tasks` → `work_works`；
 *   2. 列：`work_items.task_id` → `work_id`、`work_flow_events.task_id` → `work_id`、
 *      `work_delegation_events.parent_task_id` → `parent_work_id`（都是 Work id 语义）；
 *   3. 索引名跟着改名（SQLite 没有 RENAME INDEX：DROP 旧名 + 按新名重建，SQL 取 sqlite_master 的现状，
 *      列已经由 RENAME COLUMN 改写好了）：`work_tasks_project` → `work_works_project`、
 *      `work_items_task` → `work_items_work`、`work_flow_events_task` → `work_flow_events_work`；
 *      `work_items_number` / `work_delegation_events_parent` 名字不含 task，保留。
 *
 *   4. `work_counters.scope`：Work 编号游标的值 `task` → `work`（同一行的 next 原样搬，编号不重置）。
 *
 * 不动：work_journal / work_artifacts 的 `chat_id`（房间语义）、`work_worker_leases.work_id`、
 * `work_delegations`（u1 已收形）、触发器（append-only / FTS 不引用被改的列）。
 * 历史迁移 001–156 文件与其 checksum 不改；新库走「基座 + 116 改名 + 本条」到终态。
 */
const TABLE_RENAMES: ReadonlyArray<readonly [string, string]> = [['work_tasks', 'work_works']];

const INDEX_RENAMES: ReadonlyArray<readonly [string, string]> = [
    ['work_tasks_project', 'work_works_project'],
    ['work_items_task', 'work_items_work'],
    ['work_flow_events_task', 'work_flow_events_work'],
];

const COLUMN_RENAMES: ReadonlyArray<readonly [string, string, string]> = [
    ['work_items', 'task_id', 'work_id'],
    ['work_flow_events', 'task_id', 'work_id'],
    ['work_delegation_events', 'parent_task_id', 'parent_work_id'],
];

function countOf(rt: MigrationRuntime, table: string): number {
    if (!rt.hasTable(table)) return 0;
    const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

function renameIndex(rt: MigrationRuntime, from: string, to: string): boolean {
    const row = rt.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(from) as { sql?: string } | undefined;
    if (row?.sql === undefined || row.sql === null) return false;
    rt.db.exec(`DROP INDEX "${from}"`);
    const pattern = new RegExp(`^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`);
    rt.db.exec(row.sql.replace(pattern, `$1${to}`));
    return true;
}

export const migration: Migration = {
    id: 'work-naming',
    title: '命名去遗留：work_tasks→work_works · task_id→work_id · parent_task_id→parent_work_id · 索引改名',
    plan: {
        from: 'work_tasks / work_items.task_id / work_flow_events.task_id / work_delegation_events.parent_task_id',
        to: 'work_works / work_items.work_id / work_flow_events.work_id / work_delegation_events.parent_work_id',
        note: '只改名（表 / 列 / 索引名）；数据、约束与触发器不动；历史迁移不改',
        rows: (rt) => countOf(rt, rt.hasTable('work_works') ? 'work_works' : 'work_tasks'),
    },
    done: (rt) => {
        if (rt.hasTable('work_tasks') || !rt.hasTable('work_works')) return false;
        for (const [table, from, to] of COLUMN_RENAMES) {
            if (!rt.hasTable(table)) continue;
            const cols = rt.columns(table);
            if (cols.has(from) || !cols.has(to)) return false;
        }
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            const renamed: string[] = [];
            for (const [from, to] of TABLE_RENAMES) {
                if (!rt.hasTable(from)) continue;
                if (rt.hasTable(to) && from !== to) {
                    throw new Error(`迁移 157 发现表 ${from} 与 ${to} 同时存在 —— 库状态不一致，请先人工核对`);
                }
                rt.db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
                renamed.push(`${from}→${to}`);
            }
            for (const [table, from, to] of COLUMN_RENAMES) {
                if (!rt.hasTable(table)) continue;
                const cols = rt.columns(table);
                if (!cols.has(from)) continue;
                if (cols.has(to)) {
                    throw new Error(`迁移 157：${table} 同时有列 ${from} 与 ${to} —— 库状态不一致，请先人工核对`);
                }
                rt.db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
                renamed.push(`${table}.${from}→${to}`);
            }
            for (const [from, to] of INDEX_RENAMES) {
                if (renameIndex(rt, from, to)) renamed.push(`${from}→${to}`);
            }
            // Work 编号游标：scope 值 `task` → `work`（next 原样，编号不回收 / 不重号）
            if (rt.hasTable('work_counters')) {
                const result = rt.db.prepare("UPDATE work_counters SET scope = 'work' WHERE scope = 'task'").run();
                if (Number(result.changes) > 0) renamed.push('work_counters.scope(task→work)');
            }
            if (renamed.length === 0) {
                rt.log('work-naming：已是新命名（无需改名）');
            } else {
                rt.log(`work-naming：改名 ${String(renamed.length)} 项（${renamed.join(', ')}）`);
            }
        });
    },
};
