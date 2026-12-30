import type { Migration, MigrationRuntime } from './types.js';

/**
 * Work 模型收敛（2026-12-30，Work #281）：执行者（worker）并回 Work（1:1）+ 取消 delegation + 统一 work_events。
 *
 * 模型（用户裁）：**Work 和 worker 本质是一回事，1:1**；没有「委派（delegation）」这回事；
 * 「work_delegation_events」那些也不是委派事件，而是**工作事件**（这个 Work 历经的关键节点变化）。
 *
 * 结构变化：
 *   1) `work_works` 加执行者 / 评审状态列：
 *        worker_bot_id / worker_session_id / fencing_token / worker_status /
 *        worker_heartbeat_at / worker_expires_at / worker_started_at / worker_ended_at /
 *        review_state / review_request_id / review_revision
 *   2) 新表 `work_events`（append-only；统一 worker 节点 / 评审回执 / 工作流阶段事件）
 *   3) 数据搬迁：
 *        · work_worker_leases 每行 → worker_assigned + （终态时）worker_released/expired/revoked 事件；
 *          该 Work 最新一张租约回填 work_works 当前执行者列；
 *        · work_delegations 每个 Work 最新一行 → review_state / review_request_id / review_revision 回填；
 *        · work_delegation_events → work_events（event_id 原样保留）；
 *        · work_flow_events → work_events（kind 加 `flow.` 前缀，字段进 data JSON）；
 *   4) 删表：work_worker_leases / work_delegations / work_delegation_events / work_flow_events；
 *      删 `lease:` 前缀的 work_counters（fencing token 改在 work_works.fencing_token 上自增）。
 *
 * 幂等 / 剪裁库容错：表 / 列不存在就跳过（迁移回放测试、老库搬家途中）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function countOf(rt: MigrationRuntime, table: string): number {
    if (!rt.hasTable(table)) return 0;
    const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

export const migration: Migration = {
    id: 'work-model-collapse',
    title: 'Work 模型收敛：执行者并回 work_works（1:1）· 取消 delegation · 历史统一进 work_events',
    plan: {
        from: 'work_worker_leases + work_delegations + work_delegation_events + work_flow_events（四张表）',
        to: 'work_works 执行者/评审列 + work_events（一张 append-only 事件表）',
        note: '一步迁移：先建新表/列并搬历史，再删四张旧表；不丢历次执行者变更与回执事件',
        rows: (rt: MigrationRuntime) =>
            countOf(rt, 'work_worker_leases') + countOf(rt, 'work_delegations') + countOf(rt, 'work_delegation_events') + countOf(rt, 'work_flow_events'),
    },
    done: (rt) =>
        rt.hasTable('work_events') &&
        hasColumn(rt, 'work_works', 'worker_bot_id') &&
        !rt.hasTable('work_worker_leases') &&
        !rt.hasTable('work_delegations') &&
        !rt.hasTable('work_delegation_events') &&
        !rt.hasTable('work_flow_events'),
    up: (rt) => {
        rt.transaction(() => {
            const now = Date.now();
            // ── 1) executor / review columns on work_works ──────────────────────
            const addColumns: Array<[string, string]> = [
                ['worker_bot_id', 'TEXT'],
                ['worker_session_id', 'TEXT'],
                ['fencing_token', 'INTEGER NOT NULL DEFAULT 0'],
                ['worker_status', 'TEXT'],
                ['worker_heartbeat_at', 'INTEGER'],
                ['worker_expires_at', 'INTEGER'],
                ['worker_started_at', 'INTEGER'],
                ['worker_ended_at', 'INTEGER'],
                ['review_state', "TEXT NOT NULL DEFAULT 'not_requested'"],
                ['review_request_id', 'TEXT'],
                ['review_revision', 'INTEGER NOT NULL DEFAULT 1'],
            ];
            if (rt.hasTable('work_works')) {
                for (const [column, ddl] of addColumns) {
                    if (!hasColumn(rt, 'work_works', column)) {
                        rt.db.exec(`ALTER TABLE work_works ADD COLUMN ${column} ${ddl}`);
                    }
                }
            }
            // ── 2) unified work_events ──────────────────────────────────────────
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS work_events (
                    seq              INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id         TEXT UNIQUE,
                    work_id          TEXT NOT NULL,
                    kind             TEXT NOT NULL,
                    actor            TEXT,
                    attempt          INTEGER NOT NULL DEFAULT 0,
                    workitem_id      TEXT,
                    reply_to         TEXT,
                    artifact_version INTEGER,
                    at               INTEGER NOT NULL,
                    data             TEXT
                );
                CREATE INDEX IF NOT EXISTS work_events_work ON work_events(work_id, seq);
                CREATE INDEX IF NOT EXISTS work_events_work_kind ON work_events(work_id, kind);
            `);

            const insertEvent = rt.db.prepare(
                'INSERT OR IGNORE INTO work_events ' +
                    '(event_id, work_id, kind, actor, attempt, workitem_id, reply_to, artifact_version, at, data) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?,?)',
            );

            // ── 3a) worker leases → worker_* events + work_works current executor ──
            let leaseCount = 0;
            let currentExecutorWorks = 0;
            if (rt.hasTable('work_worker_leases') && rt.hasTable('work_works')) {
                const leases = rt.db
                    .prepare('SELECT * FROM work_worker_leases ORDER BY work_id ASC, fencing_token ASC, created_at ASC, rowid ASC')
                    .all() as Array<Record<string, unknown>>;
                leaseCount = leases.length;
                const latestByWork = new Map<string, Record<string, unknown>>();
                for (const lease of leases) {
                    const workId = String(lease['work_id'] ?? '');
                    if (workId === '') continue;
                    const leaseId = String(lease['id'] ?? '');
                    const attempt = Number(lease['fencing_token'] ?? 0);
                    const createdAt = Number(lease['created_at'] ?? now);
                    const endedAt = lease['ended_at'] == null ? null : Number(lease['ended_at']);
                    const workerBotId = lease['worker_bot_id'] == null ? null : String(lease['worker_bot_id']);
                    const sessionId = lease['session_id'] == null ? null : String(lease['session_id']);
                    insertEvent.run(
                        `worker:assigned:${workId}:${String(attempt)}`,
                        workId,
                        'worker_assigned',
                        lease['parent_bot_id'] == null ? null : String(lease['parent_bot_id']),
                        attempt,
                        null,
                        null,
                        null,
                        createdAt,
                        JSON.stringify({ workerBotId, sessionId, legacyLeaseId: leaseId }),
                    );
                    const status = String(lease['status'] ?? '');
                    if (status === 'released' || status === 'expired' || status === 'revoked') {
                        insertEvent.run(
                            `worker:${status}:${workId}:${String(attempt)}`,
                            workId,
                            `worker_${status}`,
                            'system',
                            attempt,
                            null,
                            null,
                            null,
                            endedAt ?? Number(lease['updated_at'] ?? createdAt),
                            JSON.stringify({ workerBotId, sessionId, legacyLeaseId: leaseId }),
                        );
                    }
                    latestByWork.set(workId, lease);
                }
                const updateWork = rt.db.prepare(
                    'UPDATE work_works SET worker_bot_id = ?, worker_session_id = ?, fencing_token = ?, ' +
                        'worker_status = ?, worker_heartbeat_at = ?, worker_expires_at = ?, worker_started_at = ?, ' +
                        'worker_ended_at = ? WHERE id = ?',
                );
                for (const [workId, lease] of latestByWork) {
                    updateWork.run(
                        lease['worker_bot_id'] == null ? null : String(lease['worker_bot_id']),
                        lease['session_id'] == null ? null : String(lease['session_id']),
                        Number(lease['fencing_token'] ?? 0),
                        lease['status'] == null ? null : String(lease['status']),
                        lease['heartbeat_at'] == null ? null : Number(lease['heartbeat_at']),
                        lease['expires_at'] == null ? null : Number(lease['expires_at']),
                        lease['created_at'] == null ? null : Number(lease['created_at']),
                        lease['ended_at'] == null ? null : Number(lease['ended_at']),
                        workId,
                    );
                    currentExecutorWorks += 1;
                }
            }

            // ── 3b) delegations → work_works.review_*（latest per work）─────────
            let delegationCount = 0;
            if (rt.hasTable('work_delegations') && rt.hasTable('work_works')) {
                const hasLease = hasColumn(rt, 'work_delegations', 'lease_id');
                const selectSql = hasLease
                    ? 'SELECT d.*, l.work_id AS work_id FROM work_delegations d ' +
                      'JOIN work_worker_leases l ON l.id = d.lease_id ' +
                      'ORDER BY d.created_at ASC, d.rowid ASC'
                    : 'SELECT d.*, NULL AS work_id FROM work_delegations d ORDER BY d.created_at ASC, d.rowid ASC';
                const rows = rt.hasTable('work_worker_leases') || !hasLease
                    ? (rt.db.prepare(selectSql).all() as Array<Record<string, unknown>>)
                    : [];
                delegationCount = rows.length;
                const latestByWork = new Map<string, Record<string, unknown>>();
                for (const row of rows) {
                    const workId = row['work_id'] == null ? '' : String(row['work_id']);
                    if (workId === '') continue;
                    latestByWork.set(workId, row);
                }
                const updateReview = rt.db.prepare(
                    'UPDATE work_works SET review_state = ?, review_request_id = ?, review_revision = ? WHERE id = ?',
                );
                for (const [workId, row] of latestByWork) {
                    updateReview.run(
                        row['review_state'] == null ? 'not_requested' : String(row['review_state']),
                        row['request_id'] == null ? null : String(row['request_id']),
                        Number(row['revision'] ?? 1),
                        workId,
                    );
                }
            }

            // ── 3c) delegation events → work_events（原 event_id 保留）──────────
            let delegationEventCount = 0;
            if (rt.hasTable('work_delegation_events')) {
                const rows = rt.db
                    .prepare('SELECT * FROM work_delegation_events ORDER BY seq ASC')
                    .all() as Array<Record<string, unknown>>;
                delegationEventCount = rows.length;
                const hasParentWork = hasColumn(rt, 'work_delegation_events', 'parent_work_id');
                let workItemByDelegation = new Map<string, string | null>();
                if (rt.hasTable('work_delegations') && hasColumn(rt, 'work_delegations', 'parent_workitem_id')) {
                    const items = rt.db
                        .prepare('SELECT id, parent_workitem_id FROM work_delegations')
                        .all() as Array<Record<string, unknown>>;
                    workItemByDelegation = new Map(
                        items.map((item) => [
                            String(item['id']),
                            item['parent_workitem_id'] == null ? null : String(item['parent_workitem_id']),
                        ]),
                    );
                }
                for (const row of rows) {
                    const workId = hasParentWork ? String(row['parent_work_id'] ?? '') : '';
                    if (workId === '') continue;
                    const delegationId = row['delegation_id'] == null ? '' : String(row['delegation_id']);
                    insertEvent.run(
                        row['event_id'] == null ? null : String(row['event_id']),
                        workId,
                        String(row['kind'] ?? ''),
                        null,
                        Number(row['attempt'] ?? 0),
                        workItemByDelegation.get(delegationId) ?? null,
                        row['reply_to'] == null ? null : String(row['reply_to']),
                        row['artifact_version'] == null ? null : Number(row['artifact_version']),
                        Number(row['at'] ?? now),
                        row['data'] == null ? null : String(row['data']),
                    );
                }
            }

            // ── 3d) flow events → work_events（kind 前缀 flow.）─────────────────
            let flowEventCount = 0;
            if (rt.hasTable('work_flow_events')) {
                const rows = rt.db
                    .prepare('SELECT * FROM work_flow_events ORDER BY at ASC, rowid ASC')
                    .all() as Array<Record<string, unknown>>;
                flowEventCount = rows.length;
                for (const row of rows) {
                    const workId = String(row['work_id'] ?? '');
                    if (workId === '') continue;
                    insertEvent.run(
                        null,
                        workId,
                        `flow.${String(row['kind'] ?? 'advance')}`,
                        row['by'] == null ? null : String(row['by']),
                        0,
                        null,
                        null,
                        null,
                        Number(row['at'] ?? now),
                        JSON.stringify({
                            from: row['from_stage'] == null ? null : String(row['from_stage']),
                            to: row['to_stage'] == null ? null : String(row['to_stage']),
                            flowId: row['flow_id'] == null ? '' : String(row['flow_id']),
                            ...(row['reason'] == null ? {} : { reason: String(row['reason']) }),
                        }),
                    );
                }
            }

            // ── 4) drop legacy tables + lease counters ──────────────────────────
            rt.db.exec(`
                DROP TABLE IF EXISTS work_delegation_events;
                DROP TABLE IF EXISTS work_delegations;
                DROP TABLE IF EXISTS work_worker_leases;
                DROP TABLE IF EXISTS work_flow_events;
            `);
            if (rt.hasTable('work_counters')) {
                rt.db.exec("DELETE FROM work_counters WHERE scope LIKE 'lease:%'");
            }

            rt.log(
                `work-model-collapse：leases ${String(leaseCount)} → 当前执行者 ${String(currentExecutorWorks)} 个 Work；` +
                    `delegations ${String(delegationCount)} → review_* 回填；delegation_events ${String(delegationEventCount)} + ` +
                    `flow_events ${String(flowEventCount)} → work_events；删四张旧表`,
            );
        });
    },
};
