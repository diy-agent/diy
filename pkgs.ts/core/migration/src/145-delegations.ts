import type { Migration, MigrationRuntime } from './types.js';

/**
 * 委派记录 + 回执 inbox（批 25 / P0-2，2026-12-25）：
 *
 *   · `work_delegations` —— 上层委派绑定表（父任务 + 父批 + 父需求 ↔ 子任务 + 子交付批）：
 *       id / parent_task_id / parent_batch_id / parent_requirement_id /
 *       child_task_id / child_batch_id / request_id / revision / attempt /
 *       status / summary / created_at / updated_at；
 *     唯一约束 `(parent_task_id, request_id)` = 幂等派活键（崩溃重试不会造出第二个子）。
 *   · `work_delegation_events` —— 最小可审回执 / inbox（append-only）：
 *       seq / event_id / delegation_id / parent_task_id / kind / reply_to /
 *       artifact_version / attempt / at / data；
 *     `event_id` 唯一 → 重复事件不重复执行。
 *
 * 不把子批状态 / flow.current / 审批挡复制进委派表（从账本读）；`work_links.delegates`
 * 仍作拓扑关系保留。
 */
export const migration: Migration = {
    id: 'delegations',
    title: '委派记录 + 回执 inbox（work_delegations / work_delegation_events）',
    plan: {
        from: '只有 work_links.delegates 拓扑边；没有幂等键、没有委派记录、没有回执表',
        to: 'work_delegations（唯一 (parent_task_id, request_id)）+ work_delegation_events（append-only，event_id 唯一）',
        note: '只建表 / 索引；幂等（IF NOT EXISTS）；不动 work_links',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_delegations')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_delegations').get() as { n: number }).n
                : 0,
    },
    done: (rt) =>
        rt.hasTable('work_delegations') &&
        rt.hasTable('work_delegation_events') &&
        rt.columns('work_delegations').has('request_id') &&
        rt.columns('work_delegations').has('revision'),
    up: (rt) => {
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS work_delegations (
                    id TEXT PRIMARY KEY,
                    parent_task_id TEXT NOT NULL,
                    parent_batch_id TEXT,
                    parent_requirement_id TEXT,
                    child_task_id TEXT,
                    child_batch_id TEXT,
                    request_id TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1,
                    attempt INTEGER NOT NULL DEFAULT 1,
                    status TEXT NOT NULL DEFAULT 'creating',
                    summary TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    UNIQUE (parent_task_id, request_id)
                );
                CREATE INDEX IF NOT EXISTS work_delegations_parent ON work_delegations(parent_task_id, created_at);
                CREATE INDEX IF NOT EXISTS work_delegations_child ON work_delegations(child_task_id);
                CREATE TABLE IF NOT EXISTS work_delegation_events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT NOT NULL UNIQUE,
                    delegation_id TEXT NOT NULL,
                    parent_task_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    reply_to TEXT,
                    artifact_version INTEGER,
                    attempt INTEGER NOT NULL,
                    at INTEGER NOT NULL,
                    data TEXT
                );
                CREATE INDEX IF NOT EXISTS work_delegation_events_parent ON work_delegation_events(parent_task_id, seq);
                CREATE INDEX IF NOT EXISTS work_delegation_events_delegation ON work_delegation_events(delegation_id, seq);
            `);
            rt.log('delegations：work_delegations（唯一 parent_task_id + request_id）+ work_delegation_events');
        });
    },
};
