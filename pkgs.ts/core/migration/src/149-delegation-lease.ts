import type { Migration, MigrationRuntime } from './types.js';

/**
 * 委派挂 worker 租约（批 11 / u42；PR-B；设计 docs/plans/2026-12-27-worker-lease.md §6）。
 *
 * 委派切流：新委派走 worker 租约（建 worker bot + Session，不建子 task 账本）。
 * `work_delegations` 仍是委派账本（幂等键 / 回执 / 审批 / 状态），这里只加一列 `lease_id`
 * 把一条委派挂到它的执行租约（`work_worker_leases.id`）。
 *
 * 历史 15 条（旧 child task 委派）`lease_id = NULL` 只读保留：不迁数据、不删表、不删行。
 * 幂等：列已存在就跳过。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'delegation-lease',
    title: '委派挂 worker 租约：work_delegations.lease_id（历史行 NULL 只读保留）',
    plan: {
        from: 'work_delegations 只有 child_task_id（旧 child task 委派）；没有租约关联',
        to: 'work_delegations.lease_id TEXT（NULL = 旧 child task 委派；新委派挂 work_worker_leases.id）',
        note: '只 ALTER 加一列（幂等）；不迁数据、不删表、不改旧行',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_delegations')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM work_delegations').get() as { n: number }).n
                : 0,
    },
    done: (rt) => hasColumn(rt, 'work_delegations', 'lease_id'),
    up: (rt) => {
        rt.transaction(() => {
            if (rt.hasTable('work_delegations') && !hasColumn(rt, 'work_delegations', 'lease_id')) {
                rt.db.exec('ALTER TABLE work_delegations ADD COLUMN lease_id TEXT');
            }
            rt.log('delegation-lease：work_delegations +lease_id（历史行 NULL；旧 child task 委派只读保留）');
        });
    },
};
