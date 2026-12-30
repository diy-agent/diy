// leases.ts —— worker 租约（work_worker_leases）的持久化与生命周期（批 11 / u42；u78 改 Work 级）。
//
// 设计：docs/plans/2026-12-27-worker-lease.md（§2–§5；PR-A；u78 起租约一律是 **Work 级**）。
// 一句话：把「谁在替谁做哪个 Work」做成显式租约 —— worker bot + 租约行 + fencing token。
// u78：**没有单条 WorkItem 租约**（用户口径：不需要兼容 workitem_id，直接删列）——
// 一个 Work 同时只有一张 active 租约，worker 覆盖该 Work 的全部 WorkItem。
//
// 分工（依赖倒置，同 store.ts 的 #73 做法）：
//   · 本文件只认 db + 两个宿主端口（createWorker / botTypeOf），不 import entity-runtime；
//   · 建 worker bot / Session（agent_bots 行）由宿主（entity-runtime/db.ts）注入；
//   · 取号走 `work_counters`（scope = `lease:<workId>`，单调不回收；按 Work 递增）。
//
// 过期是**读时懒判**（§3.2）：任何读 / 写路径先把 `status='active' && expires_at < now` 的行
// 置 `expired` 并清 `work_items.assignee_bot_id`（历史列）；不要求常驻定时器。

import type { DbWriter } from '@diy-agent/sqlite';

export const WORKER_LEASE_STATUSES = ['active', 'released', 'expired', 'revoked'] as const;
export type WorkerLeaseStatus = (typeof WORKER_LEASE_STATUSES)[number];

/** 租约 TTL（毫秒）：心跳把 `expires_at` 推到 `now + TTL`；过期后读路径懒判为 expired */
export const WORKER_LEASE_TTL_MS = 10 * 60_000;

export interface WorkerLeaseRecord {
    id: string;
    /** Work（work_works.id）—— 租约就是 Work 级（u78：没有 workitem_id） */
    workId: string;
    /** 派活者（= Work 的 owner bot；建 worker 的 bot） */
    parentBotId: string;
    /** worker bot（agent_bots.id，type='worker'） */
    workerBotId: string;
    /** worker 的 Session（1:1 这条租约；chat id） */
    sessionId: string;
    /** 每 Work 单调递增（重派 +1；从 1 开始，不回收） */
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
    /** 不给 = 取 Work 的 owner bot（work_works.owner_bot_id） */
    parentBotId?: string;
}

export interface WorkerLeaseWriteResult {
    workId: string;
    /** 写在哪条 WorkItem 上（u78：租约覆盖整个 Work，写的是其中某条 WorkItem） */
    workitemId: string;
    assigneeBotId: string | null;
    deliverable: string;
    receipt: string;
    updatedAt: number;
}

export interface WorkerLeaseListFilter {
    workId?: string;
    workerBotId?: string;
    parentBotId?: string;
    status?: WorkerLeaseStatus;
}

export interface WorkerLeaseStoreOptions {
    /** 建 worker bot + Session；返回两者的 id（宿主实现：agent_bots 行 type=worker / parent_bot_id） */
    createWorker: (input: { workId: string; parentBotId: string }) => {
        botId: string;
        sessionId: string;
    };
    /**
     * bot 的 type（agent_bots.type：project / worker / assistant / global）；`undefined` = 查无此 bot。
     * acquire 的单级校验（worker 不能再派 worker）与 heartbeat/release/revoke 的权限判断都走它。
     */
    botTypeOf: (botId: string) => string | null | undefined;
    now?: () => number;
    ttlMs?: number;
    newLeaseId?: () => string;
    /** 可重入事务（宿主注入；缺省直接跑） */
    transaction?: <T>(fn: () => T) => T;
    onLedgerChange?: (workId: string) => void;
    /**
     * 租约真的变了（u84）：acquire / release / revoke / 过期懒判 / write（心跳不算）。
     * 宿主拿它往项目房广播 `lease.changed`（侧栏蜂窝订阅即时刷新，不再只靠 5s 轮询）。
     */
    onLeaseChange?: (workId: string) => void;
    /**
     * 非致命告警（#259 u3）：expired 租约仍补写交付等 —— 记 warn 放行，不拦。
     * 不传 = console.warn。
     */
    onWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

function leaseRowOf(row: Record<string, unknown>): WorkerLeaseRecord {
    return {
        id: String(row['id']),
        workId: String(row['work_id']),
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
    const warn =
        options.onWarn ??
        ((message: string, meta?: Record<string, unknown>) => {
            console.warn(message, meta ?? {});
        });

    /** 这个 Work 的当前租约 = fencing token 最大的那张（每 Work 单调递增） */
    const currentLeaseOf = (workId: string): WorkerLeaseRecord | undefined => {
        const row = db
            .prepare(
                'SELECT * FROM work_worker_leases WHERE work_id = ? ORDER BY fencing_token DESC, created_at DESC, rowid DESC LIMIT 1',
            )
            .get(workId) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : leaseRowOf(row);
    };

    const requireLease = (leaseId: string): WorkerLeaseRecord => {
        const row = db.prepare('SELECT * FROM work_worker_leases WHERE id = ?').get(leaseId) as
            | Record<string, unknown>
            | undefined;
        if (row === undefined) {
            throw leaseError('worker-lease/not-found', `租约不存在：${leaseId}`);
        }
        return leaseRowOf(row);
    };

    /** 懒判过期：active 且 expires_at < now → expired；返回这次判掉的行 */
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
            const updated = { ...lease, status: 'expired' as const, endedAt: now, updatedAt: now };
            expired.push(updated);
        }
        if (expired.length > 0) {
            options.onLedgerChange?.(workId ?? expired[0]!.workId);
            // 每张被判过期的租约各自所属的 Work 都要报（整库扫时可能不止一个 Work）
            for (const id of new Set(expired.map((lease) => lease.workId))) options.onLeaseChange?.(id);
        }
        return expired;
    };

    const acquire = (input: WorkerLeaseAcquireInput): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale(input.workId);

            const workRow = db.prepare('SELECT owner_bot_id FROM work_works WHERE id = ?').get(input.workId) as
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
                    `Work ${input.workId} 没有 owner bot（先设 work_works.owner_bot_id，或显式给 parentBotId）`,
                );
            }
            const parentType = options.botTypeOf(parentBotId);
            if (parentType === undefined) {
                throw leaseError('worker-lease/parent-not-found', `派活者 bot 不存在：${parentBotId}`);
            }
            if (parentType === 'worker') {
                throw leaseError('worker-lease/nested', `worker 不能再派 worker（先单级）：${parentBotId}`);
            }

            // u78：租约是 Work 级 —— 同一 Work 同时只能有一条 active 租约
            const activeRow = db
                .prepare("SELECT id FROM work_worker_leases WHERE work_id = ? AND status = 'active'")
                .get(input.workId) as { id: string } | undefined;
            if (activeRow !== undefined) {
                throw leaseError(
                    'worker-lease/active-exists',
                    `Work ${input.workId} 已有 active 租约（${activeRow.id}）：先 revoke 或等过期`,
                );
            }

            // fencing token：每 Work 单调递增（从 1 开始，不回收）
            const counter = db
                .prepare(
                    'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                        'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
                )
                .get(`lease:${input.workId}`) as { n: number };
            const fencingToken = Number(counter.n);

            const { botId, sessionId } = options.createWorker({
                workId: input.workId,
                parentBotId,
            });
            const id = newLeaseId();
            const expiresAt = now + ttlMs;
            db.prepare(
                'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, ' +
                    'fencing_token, status, heartbeat_at, expires_at, created_at, updated_at, ended_at) ' +
                    "VALUES (?,?,?,?,?,?, 'active', ?,?,?,?, NULL)",
            ).run(id, input.workId, parentBotId, botId, sessionId, fencingToken, now, expiresAt, now, now);
            options.onLedgerChange?.(input.workId);
            options.onLeaseChange?.(input.workId);
            return requireLease(id);
        });
    };

    /**
     * 续租（#259 u1 / u3）：
     *   · active：推 expires_at（心跳本来就不广播 lease.changed、fencing token 不变）；
     *   · expired（失联但未被接管）：续回 active —— 宿主自动续租 / 重启恢复续租都走这条路；
     *   · revoked / released：已结束，拒；
     *   · 已被新租约接管（不再是该 Work 当前租约）：拒。
     *
     * 不再先 `expireStale()`：心跳本身不制造 expired 状态（否则自动续租会在每次到期瞬间
     * 广播一次 lease.changed）。active 且 expires_at 已过、但还没被别处懒判成 expired 的，
     * 直接续期保持 active。
     */
    const heartbeat = (input: { leaseId: string; token: number; callerBotId?: string }): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            const lease = requireLease(input.leaseId);
            if (lease.status === 'revoked') {
                throw leaseError('worker-lease/revoked', `租约已被回收（revoked），不能心跳：${input.leaseId}`);
            }
            if (lease.status === 'released') {
                throw leaseError('worker-lease/not-active', `租约已结束（released），不能心跳：${input.leaseId}`);
            }
            const current = currentLeaseOf(lease.workId);
            if (current === undefined || current.id !== lease.id) {
                throw leaseError(
                    'worker-lease/taken-over',
                    `租约已由新租约接管（当前 ${current?.id ?? '无'}），不能心跳：${input.leaseId}`,
                );
            }
            if (lease.fencingToken !== input.token) {
                throw leaseError(
                    'worker-lease/token-mismatch',
                    `fencing token 不匹配：租约 ${input.leaseId} 当前 token 是 ${lease.fencingToken}，收到 ${input.token}（token 过期或租约已被接管）`,
                );
            }
            assertCallerAllowed(lease, input.callerBotId, 'heartbeat');
            const expiresAt = now + ttlMs;
            if (lease.status === 'expired') {
                db.prepare(
                    "UPDATE work_worker_leases SET status = 'active', ended_at = NULL, heartbeat_at = ?, expires_at = ?, updated_at = ? WHERE id = ? AND status = 'expired'",
                ).run(now, expiresAt, now, lease.id);
                return { ...lease, status: 'active' as const, endedAt: null, heartbeatAt: now, expiresAt, updatedAt: now };
            }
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
        if (options.botTypeOf(callerBotId) !== 'worker') return;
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
            options.onLedgerChange?.(lease.workId);
            options.onLeaseChange?.(lease.workId);
            return { ...lease, status: 'released' as const, endedAt: now, updatedAt: now };
        });
    };

    const revoke = (input: { leaseId: string; reason?: string; callerBotId?: string }): WorkerLeaseRecord => {
        return tx(() => {
            const now = time();
            expireStale();
            const lease = requireLease(input.leaseId);
            if (input.callerBotId !== undefined && options.botTypeOf(input.callerBotId) === 'worker') {
                throw leaseError('worker-lease/forbidden', `worker 不能 revoke 租约：${input.callerBotId}`);
            }
            if (lease.status !== 'active') {
                throw leaseError('worker-lease/not-active', `租约已结束（${lease.status}），不能 revoke：${input.leaseId}`);
            }
            db.prepare(
                "UPDATE work_worker_leases SET status = 'revoked', ended_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
            ).run(now, now, lease.id);
            options.onLedgerChange?.(lease.workId);
            options.onLeaseChange?.(lease.workId);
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
     * worker 写某条 WorkItem 的 deliverable / receipt（§3.4 fencing）：必须带 `(worker_bot_id, fencing_token)` 且与
     * 该 Work 当前（最新 token）租约一致；否则拒（旧 worker 被回收 / 重派后写不进去）。
     * u78：租约是 Work 级 —— 覆盖该 Work 的全部 WorkItem（写哪条由 input.workitemId 指定）。
     * #259 u3：expired（失联但未被接管）仍可补写（记 warn）；revoked / released 拒。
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
            // 当前租约 = 该 Work 最新那一次 acquire（fencing token 最大）
            const current = currentLeaseOf(input.workId);
            if (current === undefined) {
                throw leaseError(
                    'worker-lease/no-active',
                    `Work ${input.workId} 当前没有租约（从未派活 / 已被删除）：fencing 写被拒`,
                );
            }
            if (current.workerBotId !== input.workerBotId) {
                throw leaseError(
                    'worker-lease/not-holder',
                    `租约已被回收 / 已由别的 worker 接管：当前持有者 ${current.workerBotId}，不是 ${input.workerBotId}`,
                );
            }
            if (current.fencingToken !== input.fencingToken) {
                throw leaseError(
                    'worker-lease/token-mismatch',
                    `fencing token 过期：Work ${input.workId} 当前 token 是 ${current.fencingToken}，收到 ${input.fencingToken}`,
                );
            }
            if (current.status === 'revoked') {
                throw leaseError(
                    'worker-lease/revoked',
                    `租约已被回收（revoked）：Work ${input.workId} 的 fencing 写被拒（当前 token ${current.fencingToken}）`,
                );
            }
            if (current.status === 'released') {
                throw leaseError(
                    'worker-lease/not-active',
                    `租约已释放（released）：Work ${input.workId} 的 fencing 写被拒`,
                );
            }
            if (current.status === 'expired') {
                // #259 u3：expired = 失联（宿主不在了），不是被收回 —— 同 Work 没有被重新 acquire /
                // 没有被 revoke 时仍允许原 worker 用旧 token 补写交付（记 warn 放行）。
                warn(
                    `[worker-lease] 租约已过期（expired）仍补写交付：Work ${input.workId}（worker ${input.workerBotId}，token ${current.fencingToken}）`,
                    {
                        workId: input.workId,
                        leaseId: current.id,
                        workerBotId: input.workerBotId,
                        fencingToken: current.fencingToken,
                    },
                );
            }
            const row = db
                .prepare('SELECT * FROM work_items WHERE work_id = ? AND id = ?')
                .get(input.workId, input.workitemId) as Record<string, unknown> | undefined;
            if (row === undefined) {
                throw leaseError(
                    'worker-lease/workitem-not-found',
                    `WorkItem 不存在：${input.workitemId}（work ${input.workId}）`,
                );
            }
            const deliverable = input.deliverable ?? String(row['deliverable'] ?? '');
            const receipt = input.receipt ?? String(row['receipt'] ?? '');
            db.prepare(
                'UPDATE work_items SET deliverable = ?, receipt = ?, updated_at = ? WHERE work_id = ? AND id = ?',
            ).run(deliverable, receipt, now, input.workId, input.workitemId);
            options.onLedgerChange?.(input.workId);
            options.onLeaseChange?.(input.workId);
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

    /** 按 worker 的 Session（chat id，1:1 该租约）查最新一张租约（先懒判过期） */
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
