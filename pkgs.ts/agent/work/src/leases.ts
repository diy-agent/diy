// leases.ts —— worker 租约（work_worker_leases）的持久化与生命周期（批 11 / u42）。
//
// 设计：docs/plans/2026-12-27-worker-lease.md（§2–§5；PR-A）。
// 一句话：把「谁在替谁做哪条 WorkItem」做成显式租约 —— worker bot + 租约行 + fencing token。
//
// 分工（依赖倒置，同 store.ts 的 #73 做法）：
//   · 本文件只认 db + 两个宿主端口（createWorker / botOriginOf），不 import entity-runtime；
//   · 建 worker bot / Session（agent_bots 行）由宿主（entity-runtime/db.ts）注入；
//   · 取号走 `work_counters`（scope = `lease:<workId>:<workitemId>`，单调不回收）。
//
// 与设计文档的一处**有意偏差**：唯一 active 索引用 `(work_id, workitem_id)` 而不是只有
// `workitem_id` —— work_items 的 id（`u1` / `u2`…）只在同一 task 内唯一（见 store.ts 的 id 注释），
// 不同 task 的 `u1` 是不同条目；只按 workitem_id 建唯一索引会让两个无关任务互相挡住。
//
// 过期是**读时懒判**（§3.2）：任何读 / 写路径先把 `status='active' && expires_at < now` 的行
// 置 `expired` 并清 `work_items.assignee_bot_id`；不要求常驻定时器。

import type { DbWriter } from '@diy-agent/sqlite';

export const WORKER_LEASE_STATUSES = ['active', 'released', 'expired', 'revoked'] as const;
export type WorkerLeaseStatus = (typeof WORKER_LEASE_STATUSES)[number];

/** 租约 TTL（毫秒）：心跳把 `expires_at` 推到 `now + TTL`；过期后读路径懒判为 expired */
export const WORKER_LEASE_TTL_MS = 10 * 60_000;

export interface WorkerLeaseRecord {
    id: string;
    /** Work（work_tasks.id） */
    workId: string;
    /**
     * 被指派的 WorkItem（work_items.id，同 work 内唯一）；
     * null = **整 Work 租约**（u78：worker 领整个 Work，覆盖它的全部 WorkItem）。
     */
    workitemId: string | null;
    /** 派活者（= Work 的 owner bot；建 worker 的 bot） */
    parentBotId: string;
    /** worker bot（agent_bots.id，origin='worker'） */
    workerBotId: string;
    /** worker 的 Session（1:1 这条租约；chat id） */
    sessionId: string;
    /** 每 Work 单调递增（重派 +1；从 1 开始，不回收；单条与整 Work 租约共用一条序列） */
    fencingToken: number;
    status: WorkerLeaseStatus;
    heartbeatAt: number;
    expiresAt: number;
    createdAt: number;
    updatedAt: number;
    endedAt: number | null;
}

export interface WorkerLeaseAcquireInput {
    workId: string;
    /** 不填（或空串）= 整 Work 租约（u78）；给了 = 单条 WorkItem 租约 */
    workitemId?: string;
    /** 不给 = 取 Work 的 owner bot（work_tasks.owner_bot_id） */
    parentBotId?: string;
}

export interface WorkerLeaseWriteResult {
    workId: string;
    workitemId: string;
    assigneeBotId: string | null;
    deliverable: string;
    receipt: string;
    updatedAt: number;
}

export interface WorkerLeaseListFilter {
    workId?: string;
    workitemId?: string;
    workerBotId?: string;
    parentBotId?: string;
    status?: WorkerLeaseStatus;
}

export interface WorkerLeaseStoreOptions {
    /** 建 worker bot + Session；返回两者的 id（宿主实现：agent_bots 行 origin=worker / parent_bot_id） */
    createWorker: (input: { workId: string; workitemId: string | null; parentBotId: string }) => {
        botId: string;
        sessionId: string;
    };
    /**
     * bot 的 origin：'worker' / 'entity' / 'task' / …；`undefined` = 查无此 bot。
     * acquire 的单级校验（worker 不能再派 worker）与 heartbeat/release/revoke 的权限判断都走它。
     */
    botOriginOf: (botId: string) => string | null | undefined;
    now?: () => number;
    ttlMs?: number;
    newLeaseId?: () => string;
    /** 可重入事务（宿主注入；缺省直接跑） */
    transaction?: <T>(fn: () => T) => T;
    onLedgerChange?: (workId: string) => void;
}

function leaseRowOf(row: Record<string, unknown>): WorkerLeaseRecord {
    return {
        id: String(row['id']),
        workId: String(row['work_id']),
        workitemId: row['workitem_id'] === null || row['workitem_id'] === undefined ? null : String(row['workitem_id']),
        parentBotId: String(row['parent_bot_id']),
        workerBotId: String(row['worker_bot_id']),
        sessionId: String(row['session_id']),
        fencingToken: Number(row['fencing_token']),
        status: String(row['status']) as WorkerLeaseStatus,
        heartbeatAt: Number(row['heartbeat_at']),
        expiresAt: Number(row['expires_at']),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
        endedAt: row['ended_at'] === null || row['ended_at'] === undefined ? null : Number(row['ended_at']),
    };
}

function leaseError(code: string, message: string): Error {
    return new Error(message, { cause: { code } });
}

export function createWorkerLeaseStore(db: DbWriter, options: WorkerLeaseStoreOptions) {
    const time = options.now ?? (() => Date.now());
    const ttlMs = options.ttlMs ?? WORKER_LEASE_TTL_MS;
    const newLeaseId = options.newLeaseId ?? (() => `wl-${crypto.randomUUID()}`);
    const tx = options.transaction ?? (<T>(fn: () => T): T => fn());

    const requireLease = (leaseId: string): WorkerLeaseRecord => {
        const row = db.prepare('SELECT * FROM work_worker_leases WHERE id = ?').get(leaseId) as
            | Record<string, unknown>
            | undefined;
        if (row === undefined) {
            throw leaseError('worker-lease/not-found', `租约不存在：${leaseId}`);
        }
        return leaseRowOf(row);
    };

    /** 清 assignee：只有当前还是这个 worker 才清（别把新租约的 assignee 抹掉）；整 Work 租约不写 assignee，跳过 */
    const clearAssignee = (lease: WorkerLeaseRecord, now: number): void => {
        if (lease.workitemId === null) return;
        db.prepare(
            'UPDATE work_items SET assignee_bot_id = NULL, updated_at = ? WHERE task_id = ? AND id = ? AND assignee_bot_id = ?',
        ).run(now, lease.workId, lease.workitemId, lease.workerBotId);
    };

    /** 懒判过期：active 且 expires_at < now → expired + 清 assignee；返回这次判掉的行 */
    const expireStale = (workId?: string): WorkerLeaseRecord[] => {
        const now = time();
        const rows = (
            workId === undefined
                ? db
                      .prepare("SELECT * FROM work_worker_leases WHERE status = 'active' AND expires_at < ?")
                      .all(now)
                : db
                      .prepare(
                          "SELECT * FROM work_worker_leases WHERE status = 'active' AND expires_at < ? AND work_id = ?",
                      )
                      .all(now, workId)
        ) as Array<Record<string, unknown>>;
        const expired: WorkerLeaseRecord[] = [];
        for (const raw of rows) {
            const lease = leaseRowOf(raw);
            db.prepare(
                "UPDATE work_worker_leases SET status = 'expired', ended_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
            ).run(now, now, lease.id);
            clearAssignee(lease, now);
            const updated = { ...lease, status: 'expired' as const, endedAt: now, updatedAt: now };
            expired.push(updated);
        }
        if (expired.length > 0) options.onLedgerChange?.(workId ?? expired[0]!.workId);
        return expired;
    };

    const acquire = (input: WorkerLeaseAcquireInput): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale(input.workId);

            const workRow = db.prepare('SELECT owner_bot_id FROM work_tasks WHERE id = ?').get(input.workId) as
                | { owner_bot_id?: string | null }
                | undefined;
            if (workRow === undefined) {
                throw leaseError('worker-lease/work-not-found', `Work 不存在：${input.workId}`);
            }
            // 派活者：显式给了就用它；不给就取 Work 的 owner bot（批 11 / u43 起 = 所属 dir bot）。
            // 不再回退「Work 名下 task bot」：task bot 已软删退场，新 Work 不建 bot。
            const ownerBotId = workRow.owner_bot_id == null ? undefined : String(workRow.owner_bot_id);
            const parentBotId = input.parentBotId ?? ownerBotId;
            if (parentBotId === undefined || parentBotId === '') {
                throw leaseError(
                    'worker-lease/no-parent-bot',
                    `Work ${input.workId} 没有 owner bot（先设 work_tasks.owner_bot_id，或显式给 parentBotId）`,
                );
            }
            const parentOrigin = options.botOriginOf(parentBotId);
            if (parentOrigin === undefined) {
                throw leaseError('worker-lease/parent-not-found', `派活者 bot 不存在：${parentBotId}`);
            }
            if (parentOrigin === 'worker') {
                throw leaseError('worker-lease/nested', `worker 不能再派 worker（先单级）：${parentBotId}`);
            }

            // 整 Work 租约（u78）：workitemId 不填 / 空串 → NULL（覆盖整个 Work）
            const workitemId = input.workitemId === undefined || input.workitemId === '' ? null : input.workitemId;
            if (workitemId !== null) {
                const item = db
                    .prepare('SELECT status FROM work_items WHERE task_id = ? AND id = ?')
                    .get(input.workId, workitemId) as { status: string } | undefined;
                if (item === undefined) {
                    throw leaseError(
                        'worker-lease/workitem-not-found',
                        `WorkItem 不存在：${workitemId}（work ${input.workId}）`,
                    );
                }
                if (item.status !== 'open') {
                    throw leaseError(
                        'worker-lease/workitem-closed',
                        `WorkItem ${workitemId} 已是 ${item.status}，不能再派 worker 租约`,
                    );
                }
            }

            // 互斥：同 Work 里「整 Work 租约」与「单条租约」不共存（整 Work 租约还同一 Work 只能一条）
            const activeRows = db
                .prepare("SELECT id, workitem_id FROM work_worker_leases WHERE work_id = ? AND status = 'active'")
                .all(input.workId) as Array<{ id: string; workitem_id: string | null }>;
            if (workitemId === null) {
                const whole = activeRows.find((row) => row.workitem_id === null);
                if (whole !== undefined) {
                    throw leaseError(
                        'worker-lease/active-exists',
                        `Work ${input.workId} 已有 active 整-Work 租约（${whole.id}）：先 revoke 或等过期`,
                    );
                }
                const itemLease = activeRows[0];
                if (itemLease !== undefined) {
                    throw leaseError(
                        'worker-lease/active-exists',
                        `Work ${input.workId} 已有 active 单条租约（${itemLease.id}）：整-Work 租约不能叠加，先 revoke 或等过期`,
                    );
                }
            } else {
                const whole = activeRows.find((row) => row.workitem_id === null);
                if (whole !== undefined) {
                    throw leaseError(
                        'worker-lease/active-exists',
                        `Work ${input.workId} 已有 active 整-Work 租约（${whole.id}，已覆盖这条 WorkItem）：先 revoke 或等过期`,
                    );
                }
                const sameItem = activeRows.find((row) => row.workitem_id === workitemId);
                if (sameItem !== undefined) {
                    throw leaseError(
                        'worker-lease/active-exists',
                        `WorkItem ${workitemId} 已有 active 租约（${sameItem.id}）：先 revoke 或等过期`,
                    );
                }
            }

            // fencing token：每 Work 单调递增（从 1 开始，不回收；单条 / 整 Work 租约共用一条序列）
            const counter = db
                .prepare(
                    'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                        'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
                )
                .get(`lease:${input.workId}`) as { n: number };
            const fencingToken = Number(counter.n);

            const { botId, sessionId } = options.createWorker({
                workId: input.workId,
                workitemId,
                parentBotId,
            });
            const id = newLeaseId();
            const expiresAt = now + ttlMs;
            db.prepare(
                'INSERT INTO work_worker_leases (id, work_id, workitem_id, parent_bot_id, worker_bot_id, session_id, ' +
                    'fencing_token, status, heartbeat_at, expires_at, created_at, updated_at, ended_at) ' +
                    "VALUES (?,?,?,?,?,?,?, 'active', ?,?,?,?, NULL)",
            ).run(id, input.workId, workitemId, parentBotId, botId, sessionId, fencingToken, now, expiresAt, now, now);
            if (workitemId !== null) {
                db.prepare(
                    'UPDATE work_items SET assignee_bot_id = ?, updated_at = ? WHERE task_id = ? AND id = ?',
                ).run(botId, now, input.workId, workitemId);
            }
            options.onLedgerChange?.(input.workId);
            return requireLease(id);
        });
    };

    const heartbeat = (input: { leaseId: string; token: number; callerBotId?: string }): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale();
            const lease = requireLease(input.leaseId);
            if (lease.status === 'expired') {
                throw leaseError('worker-lease/expired', `租约已过期：${input.leaseId}（要续期请重新 acquire）`);
            }
            if (lease.status !== 'active') {
                throw leaseError('worker-lease/not-active', `租约已结束（${lease.status}），不能心跳：${input.leaseId}`);
            }
            if (lease.fencingToken !== input.token) {
                throw leaseError(
                    'worker-lease/token-mismatch',
                    `fencing token 不匹配：租约 ${input.leaseId} 当前 token 是 ${lease.fencingToken}，收到 ${input.token}（token 过期或租约已被接管）`,
                );
            }
            assertCallerAllowed(lease, input.callerBotId, 'heartbeat');
            const expiresAt = now + ttlMs;
            db.prepare(
                'UPDATE work_worker_leases SET heartbeat_at = ?, expires_at = ?, updated_at = ? WHERE id = ?',
            ).run(now, expiresAt, now, lease.id);
            return { ...lease, heartbeatAt: now, expiresAt, updatedAt: now };
        });
    };

    /** callerBotId 给了且是 worker → 只能是租约持有者（人 / owner bot 不做这层限制） */
    const assertCallerAllowed = (
        lease: WorkerLeaseRecord,
        callerBotId: string | undefined,
        action: 'heartbeat' | 'release' | 'write',
    ): void => {
        if (callerBotId === undefined) return;
        if (options.botOriginOf(callerBotId) !== 'worker') return;
        if (lease.workerBotId !== callerBotId) {
            throw leaseError(
                'worker-lease/not-holder',
                `worker ${callerBotId} 不是租约 ${lease.id} 的持有者（持有者 ${lease.workerBotId}），不能 ${action}`,
            );
        }
    };

    const release = (input: { leaseId: string; token?: number; callerBotId?: string }): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale();
            const lease = requireLease(input.leaseId);
            if (lease.status !== 'active') {
                throw leaseError('worker-lease/not-active', `租约已结束（${lease.status}），不能 release：${input.leaseId}`);
            }
            if (input.token !== undefined && lease.fencingToken !== input.token) {
                throw leaseError(
                    'worker-lease/token-mismatch',
                    `fencing token 不匹配：租约 ${input.leaseId} 当前 token 是 ${lease.fencingToken}，收到 ${input.token}`,
                );
            }
            assertCallerAllowed(lease, input.callerBotId, 'release');
            db.prepare(
                "UPDATE work_worker_leases SET status = 'released', ended_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
            ).run(now, now, lease.id);
            clearAssignee(lease, now);
            options.onLedgerChange?.(lease.workId);
            return { ...lease, status: 'released' as const, endedAt: now, updatedAt: now };
        });
    };

    const revoke = (input: { leaseId: string; reason?: string; callerBotId?: string }): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale();
            const lease = requireLease(input.leaseId);
            if (input.callerBotId !== undefined && options.botOriginOf(input.callerBotId) === 'worker') {
                throw leaseError('worker-lease/forbidden', `worker 不能 revoke 租约：${input.callerBotId}`);
            }
            if (lease.status !== 'active') {
                throw leaseError('worker-lease/not-active', `租约已结束（${lease.status}），不能 revoke：${input.leaseId}`);
            }
            db.prepare(
                "UPDATE work_worker_leases SET status = 'revoked', ended_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
            ).run(now, now, lease.id);
            clearAssignee(lease, now);
            options.onLedgerChange?.(lease.workId);
            return { ...lease, status: 'revoked' as const, endedAt: now, updatedAt: now };
        });
    };

    const list = (filter: WorkerLeaseListFilter = {}): WorkerLeaseRecord[] => {
        expireStale(filter.workId);
        const where: string[] = [];
        const params: Array<string> = [];
        if (filter.workId !== undefined) {
            where.push('work_id = ?');
            params.push(filter.workId);
        }
        if (filter.workitemId !== undefined) {
            where.push('workitem_id = ?');
            params.push(filter.workitemId);
        }
        if (filter.workerBotId !== undefined) {
            where.push('worker_bot_id = ?');
            params.push(filter.workerBotId);
        }
        if (filter.parentBotId !== undefined) {
            where.push('parent_bot_id = ?');
            params.push(filter.parentBotId);
        }
        if (filter.status !== undefined) {
            where.push('status = ?');
            params.push(filter.status);
        }
        const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
        const rows = db
            .prepare(`SELECT * FROM work_worker_leases${clause} ORDER BY created_at ASC, rowid ASC`)
            .all(...params) as Array<Record<string, unknown>>;
        return rows.map(leaseRowOf);
    };

    const reclaimExpired = (input: { workId?: string } = {}): { expired: number; leases: WorkerLeaseRecord[] } => {
        const leases = expireStale(input.workId);
        return { expired: leases.length, leases };
    };

    /**
     * worker 写 deliverable / receipt（§3.4 fencing）：必须带 `(worker_bot_id, fencing_token)` 且与
     * 当前 active 租约一致；否则拒（旧 worker 被回收 / 重派后写不进去）。
     */
    const write = (input: {
        workId: string;
        workitemId: string;
        workerBotId: string;
        fencingToken: number;
        deliverable?: string;
        receipt?: string;
    }): WorkerLeaseWriteResult => {
        return tx(() => {
            const now = time();
            expireStale(input.workId);
            // 授权租约：这条 WorkItem 的单条 active 租约，或覆盖整 Work 的 active 租约（u78）
            const active = list({ workId: input.workId, status: 'active' });
            const lease =
                active.find((row) => row.workitemId === input.workitemId) ?? active.find((row) => row.workitemId === null);
            if (lease === undefined) {
                throw leaseError(
                    'worker-lease/no-active',
                    `WorkItem ${input.workitemId} 当前没有 active 租约（租约已过期 / 已被回收）：fencing 写被拒`,
                );
            }
            if (lease.workerBotId !== input.workerBotId) {
                throw leaseError(
                    'worker-lease/not-holder',
                    `租约已被回收 / 已由别的 worker 接管：当前持有者 ${lease.workerBotId}，不是 ${input.workerBotId}`,
                );
            }
            if (lease.fencingToken !== input.fencingToken) {
                throw leaseError(
                    'worker-lease/token-mismatch',
                    `fencing token 过期：WorkItem ${input.workitemId} 当前 token 是 ${lease.fencingToken}，收到 ${input.fencingToken}`,
                );
            }
            const row = db.prepare('SELECT * FROM work_items WHERE task_id = ? AND id = ?').get(input.workId, input.workitemId) as
                | Record<string, unknown>
                | undefined;
            if (row === undefined) {
                throw leaseError(
                    'worker-lease/workitem-not-found',
                    `WorkItem 不存在：${input.workitemId}（work ${input.workId}）`,
                );
            }
            const deliverable = input.deliverable ?? String(row['deliverable'] ?? '');
            const receipt = input.receipt ?? String(row['receipt'] ?? '');
            db.prepare(
                'UPDATE work_items SET deliverable = ?, receipt = ?, updated_at = ? WHERE task_id = ? AND id = ?',
            ).run(deliverable, receipt, now, input.workId, input.workitemId);
            options.onLedgerChange?.(input.workId);
            return {
                workId: input.workId,
                workitemId: input.workitemId,
                assigneeBotId: row['assignee_bot_id'] == null ? null : String(row['assignee_bot_id']),
                deliverable,
                receipt,
                updatedAt: now,
            };
        });
    };

    /** 按租约 id 查（读路先把该条过期懒判——只按它所属 work 扫） */
    const of = (leaseId: string): WorkerLeaseRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_worker_leases WHERE id = ?').get(leaseId) as
            | Record<string, unknown>
            | undefined;
        if (row === undefined) return undefined;
        const lease = leaseRowOf(row);
        expireStale(lease.workId);
        return requireLeaseOrUndefined(leaseId);
    };

    /** 按 worker 的 Session（chat id，1:1 该 WorkItem）查最新一张租约（先懒判过期） */
    const ofSession = (sessionId: string): WorkerLeaseRecord | undefined => {
        const row = db
            .prepare('SELECT work_id FROM work_worker_leases WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
            .get(sessionId) as { work_id?: string } | undefined;
        if (row?.work_id === undefined) return undefined;
        expireStale(row.work_id);
        const fresh = db
            .prepare(
                'SELECT * FROM work_worker_leases WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
            )
            .get(sessionId) as Record<string, unknown> | undefined;
        return fresh === undefined ? undefined : leaseRowOf(fresh);
    };

    const requireLeaseOrUndefined = (leaseId: string): WorkerLeaseRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_worker_leases WHERE id = ?').get(leaseId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : leaseRowOf(row);
    };

    return { acquire, heartbeat, release, revoke, list, reclaimExpired, write, expireStale, of, ofSession };
}
