import type { Migration, MigrationRuntime } from './types.js';

/**
 * task 级工作流 + 工作规范（批 24，2026-12-24 用户裁）—— 结构落地：
 *
 *   · `work_projects.work_spec_id TEXT`（项目选一个工作规范；NULL = 默认演示规范）；
 *   · `work_tasks.flow_id TEXT`（task 选一条 flow；NULL = 普通需求态；回填 = 旧 type 映射）；
 *   · `work_tasks.approval_mode TEXT`（审批挡覆写：NULL = 跟随全局；'auto' 自动挡 / 'human' 人参与）；
 *   · `work_flow_events`（执行事件，append-only：advance/skip/reject/switch/assess；触发器拒 UPDATE/DELETE）；
 *   · `work_backfill(id TEXT PRIMARY KEY, at INTEGER)`（一次性回填的幂等标记）。
 *
 * 回填（work_spec_id / flow_id / 批的打勾态 → `{ current }`）与删 `work_batches.type` 列在
 * 应用启动里做（`backfillFlowTaskLevel`，需要读 `<home>/flows.json` 的 types 映射，迁移文件碰不到文件）：
 * 判据是 `work_backfill` 里的 `flow-task-level` 标记；这里只建结构。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'task-flow',
    title: 'task 级工作流 + 工作规范（work_projects.work_spec_id / work_tasks.flow_id / approval_mode / work_flow_events / work_backfill）',
    plan: {
        from: '工作流挂在 work_batches.type 上（批次类型）；没有工作规范、没有执行事件表',
        to: 'work_projects.work_spec_id + work_tasks.flow_id + work_tasks.approval_mode + work_flow_events（append-only）+ work_backfill 标记表',
        note: '只加列 / 建表；回填与删 work_batches.type 在应用启动里做（需要读旧 flows.json 的 types 映射）；幂等',
        rows: (rt) => {
            const tasks = rt.hasTable('work_tasks') ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_tasks').get() as { n: number }).n : 0;
            return tasks;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('work_flow_events') || !rt.hasTable('work_backfill')) return false;
        return (
            hasColumn(rt, 'work_projects', 'work_spec_id') &&
            hasColumn(rt, 'work_tasks', 'flow_id') &&
            hasColumn(rt, 'work_tasks', 'approval_mode') &&
            hasColumn(rt, 'work_batches', 'closed_reason')
        );
    },
    up: (rt) => {
        rt.transaction(() => {
            if (rt.hasTable('work_projects') && !rt.columns('work_projects').has('work_spec_id')) {
                rt.db.exec('ALTER TABLE work_projects ADD COLUMN work_spec_id TEXT');
            }
            if (rt.hasTable('work_tasks') && !rt.columns('work_tasks').has('flow_id')) {
                rt.db.exec('ALTER TABLE work_tasks ADD COLUMN flow_id TEXT');
            }
            if (rt.hasTable('work_tasks') && !rt.columns('work_tasks').has('approval_mode')) {
                rt.db.exec('ALTER TABLE work_tasks ADD COLUMN approval_mode TEXT');
            }
            // 收批原因：'accept'（人验收）/ 'cancel'（取消）—— restore 只允许恢复取消的批
            if (rt.hasTable('work_batches') && !rt.columns('work_batches').has('closed_reason')) {
                rt.db.exec('ALTER TABLE work_batches ADD COLUMN closed_reason TEXT');
            }
            // 旧 closed 批分不清验收 / 取消 → 保守按 accept 回填（不可 restore）
            if (rt.hasTable('work_batches') && rt.columns('work_batches').has('closed_reason')) {
                rt.db.exec(
                    "UPDATE work_batches SET closed_reason = 'accept' WHERE closed_at IS NOT NULL AND closed_reason IS NULL",
                );
            }
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS work_flow_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT NOT NULL,
                    batch_id TEXT NOT NULL,
                    at INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    from_stage TEXT,
                    to_stage TEXT,
                    flow_id TEXT NOT NULL,
                    "by" TEXT NOT NULL,
                    reason TEXT
                );
                CREATE INDEX IF NOT EXISTS work_flow_events_task ON work_flow_events(task_id, batch_id, at);
                CREATE TRIGGER IF NOT EXISTS work_flow_events_no_update BEFORE UPDATE ON work_flow_events
                    BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
                CREATE TRIGGER IF NOT EXISTS work_flow_events_no_delete BEFORE DELETE ON work_flow_events
                    BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
                CREATE TABLE IF NOT EXISTS work_backfill (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
            `);
            rt.log('task-flow：work_projects.work_spec_id / work_tasks.flow_id / work_tasks.approval_mode / work_flow_events / work_backfill');
        });
    },
};
