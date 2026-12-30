// worker.ts —— Work 的执行者（worker）：归属字段在 `work_works` 行（1:1），历史在 `work_events`。
//
// 2026-12-30 Work #281（Work 模型收敛）：没有「委派」也没有独立的「租约表」——
// **一个 Work 同时只有一个执行者（worker bot + 它的 Session）**，就是 Work 行的几列：
//   worker_bot_id / worker_session_id / fencing_token / worker_status /
//   worker_heartbeat_at / worker_expires_at / worker_started_at / worker_ended_at
//
// 「每 Work 至多一条 active」不再需要 partial unique index —— 单行单值天然成立。
// 历次更换执行者是历史：每次指派 / 释放 / 过期 / 回收都往 `work_events` 追加一条
// （`worker_assigned` / `worker_released` / `worker_expired` / `worker_revoked`，attempt = fencing token）。
// fencing token 每 Work 单调递增（不回收）；旧 token 永远 ≠ 当前值 → 拒写。
//
// 分工（同 store.ts 的依赖倒置）：
//   · 本文件只认 db + 两个宿主端口（createWorker / botTypeOf），不 import entity-runtime；
//   · 建 worker bot / Session 由宿主（entity-runtime/db.ts）注入。
//
// 过期是**读时懒判**：任何读 / 写路径先把 active 且 expires_at < now 的 Work 置 expired。

import type { DbWriter } from '@diy-agent/sqlite';

import { appendWorkEventRow } from './workEvents.js';

export const WORKER_STATUSES = ['active', 'released', 'expired', 'revoked'] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

/** 执行者 TTL（毫秒）：心跳把 `worker_expires_at` 推到 `now + TTL`；过期后读路径懒判为 expired */
export const WORKER_TTL_MS = 10 * 60_000;

export interface WorkerRecord {
    /** Work（work_works.id）—— 执行者就是 Work 的属性（1:1） */
    workId: string;
    /** 执行者 bot（agent_bots.id，type='worker'） */
    workerBotId: string;
    /** 执行者的 Session（chat id） */
    sessionId: string;
    /** 派活者（= Work 的 owner bot） */
    parentBotId: string;
    /** 每 Work 单调递增（重派 +1；从 1 开始，不回收） */
    fencingToken: number;
    status: WorkerStatus;
    heartbeatAt: number;
    expiresAt: number;
    startedAt: number;
    endedAt: number | null;
}

export interface WorkerAssignInput {
    workId: string;
    /** 不给 = 取 Work 的 owner bot（work_works.owner_bot_id） */
    parentBotId?: string;
    /** 幂等键（写进 review_request_id 与 worker_assigned 事件） */
    requestId?: string;
}

export interface WorkerAssignResult {
    worker: WorkerRecord;
    /** 同一个 requestId 已指派过（幂等命中）→ false */
    created: boolean;
}

export interface WorkerWriteResult {
    workId: string;
    workitemId: string;
    deliverable: string;
    receipt: string;
    updatedAt: number;
}

export interface WorkerListFilter {
    workId?: string;
    workIds?: readonly string[];
    workerBotId?: string;
    parentBotId?: string;
    status?: WorkerStatus;
}

export interface WorkerStoreOptions {
    /** 建 worker bot + Session；返回两者的 id（宿主实现：agent_bots 行 type=worker / parent_bot_id） */
    createWorker: (input: { workId: string; parentBotId: string }) => {
        botId: string;
        sessionId: string;
    };
    /**
     * bot 的 type（agent_bots.type：project / worker / assistant / global）；`undefined` = 查无此 bot。
     * assign 的单级校验（worker 不能再派 worker）与 heartbeat/release/revoke/write 的权限判断都走它。
     */
    botTypeOf: (botId: string) => string | null | undefined;
    now?: () => number;
    ttlMs?: number;
    /** 可重入事务（宿主注入；缺省直接跑） */
    transaction?: <T>(fn: () => T) => T;
    onLedgerChange?: (workId: string) => void;
    /**
     * 执行者真的变了（assign / release / revoke / 过期懒判 / write；心跳不算）。
     * 宿主拿它往项目房广播 `worker.changed`。
     */
    onWorkerChange?: (workId: string) => void;
    /** 非致命告警（expired 仍补写交付等 —— 记 warn 放行，不拦） */
    onWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

function workerError(code: string, message: string): Error {
    return new Error(message, { cause: { code } });
}

function nullableNumber(value: unknown): number | null {
    return value === null || value === undefined ? null : Number(value);
}

function workerRowOf(row: Record<string, unknown>): WorkerRecord | undefined {
    const workerBotId = row['worker_bot_id'];
    const sessionId = row['worker_session_id'];
    const status = row['worker_status'];
    if (typeof workerBotId !== 'string' || workerBotId === '' || typeof sessionId !== 'string' || sessionId === '') {
        return undefined;
    }
    const statusText = typeof status === 'string' ? status : '';
    if (!(WORKER_STATUSES as readonly string[]).includes(statusText)) return undefined;
    return {
        workId: String(row['id']),
        workerBotId,
        sessionId,
        parentBotId: typeof row['owner_bot_id'] === 'string' ? row['owner_bot_id'] : '',
        fencingToken: Number(row['fencing_token'] ?? 0),
        status: statusText as WorkerStatus,
        heartbeatAt: Number(row['worker_heartbeat_at'] ?? 0),
        expiresAt: Number(row['worker_expires_at'] ?? 0),
        startedAt: Number(row['worker_started_at'] ?? 0),
        endedAt: nullableNumber(row['worker_ended_at']),
    };
}

export function createWorkerStore(db: DbWriter, options: WorkerStoreOptions) {
    const time = options.now ?? (() => Date.now());
    const ttlMs = options.ttlMs ?? WORKER_TTL_MS;
    const tx = options.transaction ?? (<T>(fn: () => T): T => fn());
    const warn =
        options.onWarn ??
        ((message: string, meta?: Record<string, unknown>) => {
            console.warn(message, meta ?? {});
        });

    const workRow = (workId: string): Record<string, unknown> | undefined =>
        db.prepare('SELECT * FROM work_works WHERE id = ?').get(workId) as Record<string, unknown> | undefined;

    const workerOrThrow = (workId: string, code: string, message: string): WorkerRecord => {
        const row = workRow(workId);
        if (row === undefined) throw workerError('worker/work-not-found', `Work 不存在：${workId}`);
        const worker = workerRowOf(row);
        if (worker === undefined) throw workerError(code, message);
        return worker;
    };

    /** 懒判过期：active 且 expires_at < now → expired + 事件；返回这次判掉的执行者 */
    const expireStale = (workId?: string): WorkerRecord[] => {
        const now = time();
        const rows = (
            workId === undefined
                ? db
                      .prepare(
                          "SELECT * FROM work_works WHERE worker_status = 'active' AND worker_expires_at < ?",
                      )
                      .all(now)
                : db
                      .prepare(
                          "SELECT * FROM work_works WHERE worker_status = 'active' AND worker_expires_at < ? AND id = ?",
                      )
                      .all(now, workId)
        ) as Array<Record<string, unknown>>;
        const expired: WorkerRecord[] = [];
        for (const raw of rows) {
            const worker = workerRowOf(raw);
            if (worker === undefined) continue;
            db.prepare(
                "UPDATE work_works SET worker_status = 'expired', worker_ended_at = ?, updated_at = ? " +
                    "WHERE id = ? AND worker_status = 'active' AND fencing_token = ?",
            ).run(now, now, worker.workId, worker.fencingToken);
            appendWorkEventRow(db, {
                eventId: `worker:expired:${worker.workId}:${String(worker.fencingToken)}`,
                workId: worker.workId,
                kind: 'worker_expired',
                actor: 'system',
                attempt: worker.fencingToken,
                at: now,
                data: { workerBotId: worker.workerBotId, sessionId: worker.sessionId },
            });
            expired.push({ ...worker, status: 'expired', endedAt: now });
        }
        if (expired.length > 0) {
            for (const id of new Set(expired.map((worker) => worker.workId))) {
                options.onLedgerChange?.(id);
                options.onWorkerChange?.(id);
            }
        }
        return expired;
    };

    /** 该 Work 当前的执行者（读路径先懒判过期） */
    const workerOf = (workId: string): WorkerRecord | undefined => {
        expireStale(workId);
        const row = workRow(workId);
        return row === undefined ? undefined : workerRowOf(row);
    };

    const assign = (input: WorkerAssignInput): WorkerAssignResult => {
        return tx(() => {
            const now = time();
            expireStale(input.workId);

            const row = workRow(input.workId);
            if (row === undefined) {
                throw workerError('worker/work-not-found', `Work 不存在：${input.workId}`);
            }
            // 幂等：同一 Work + 同一 requestId 且仍是当前这次执行 → 返回已存在的执行者
            if (
                typeof input.requestId === 'string' &&
                input.requestId !== '' &&
                row['review_request_id'] === input.requestId
            ) {
                const existing = workerRowOf(row);
                if (existing !== undefined && (existing.status === 'active' || existing.status === 'expired')) {
                    return { worker: existing, created: false };
                }
            }
            const ownerBotId = row['owner_bot_id'] == null ? undefined : String(row['owner_bot_id']);
            const parentBotId = input.parentBotId ?? ownerBotId;
            if (parentBotId === undefined || parentBotId === '') {
                throw workerError(
                    'worker/no-parent-bot',
                    `Work ${input.workId} 没有 owner bot（先设 work_works.owner_bot_id，或显式给 parentBotId）`,
                );
            }
            const parentType = options.botTypeOf(parentBotId);
            if (parentType === undefined) {
                throw workerError('worker/parent-not-found', `派活者 bot 不存在：${parentBotId}`);
            }
            if (parentType === 'worker') {
                throw workerError('worker/nested', `worker 不能再派 worker（先单级）：${parentBotId}`);
            }
            if (row['worker_status'] === 'active') {
                throw workerError(
                    'worker/active-exists',
                    `Work ${input.workId} 已有 active 执行者（${String(row['worker_bot_id'] ?? '')}）：先 revoke 或等过期`,
                );
            }
            // fencing token：每 Work 单调递增（从 1 开始，不回收）
            const fencingToken = Number(row['fencing_token'] ?? 0) + 1;
            const { botId, sessionId } = options.createWorker({ workId: input.workId, parentBotId });
            const expiresAt = now + ttlMs;
            db.prepare(
                'UPDATE work_works SET worker_bot_id = ?, worker_session_id = ?, fencing_token = ?, ' +
                    "worker_status = 'active', worker_heartbeat_at = ?, worker_expires_at = ?, worker_started_at = ?, " +
                    "worker_ended_at = NULL, review_state = 'not_requested', review_request_id = ?, " +
                    'review_revision = review_revision + 1, updated_at = ? WHERE id = ?',
            ).run(
                botId,
                sessionId,
                fencingToken,
                now,
                expiresAt,
                now,
                input.requestId ?? null,
                now,
                input.workId,
            );
            appendWorkEventRow(db, {
                eventId: `worker:assigned:${input.workId}:${String(fencingToken)}`,
                workId: input.workId,
                kind: 'worker_assigned',
                actor: parentBotId,
                attempt: fencingToken,
                at: now,
                data: {
                    workerBotId: botId,
                    sessionId,
                    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                },
            });
            options.onLedgerChange?.(input.workId);
            options.onWorkerChange?.(input.workId);
            const worker = workerOf(input.workId);
            if (worker === undefined) throw new Error(`执行者刚写入却查不到：${input.workId}`);
            return { worker, created: true };
        });
    };

    /** callerBotId 给了且是 worker → 只能是当前执行者（人 / owner bot 不做这层限制） */
    const assertCallerAllowed = (
        worker: WorkerRecord,
        callerBotId: string | undefined,
        action: 'heartbeat' | 'release' | 'write',
    ): void => {
        if (callerBotId === undefined) return;
        if (options.botTypeOf(callerBotId) !== 'worker') return;
        if (worker.workerBotId !== callerBotId) {
            throw workerError(
                'worker/not-holder',
                `worker ${callerBotId} 不是 Work ${worker.workId} 的当前执行者（当前 ${worker.workerBotId}），不能 ${action}`,
            );
        }
    };

    const requireTokenAndStatus = (workId: string, token: number | undefined, allowExpired: boolean): WorkerRecord => {
        const worker = workerOrThrow(
            workId,
            'worker/no-active',
            `Work ${workId} 当前没有执行者（从未派活 / 已释放）：fencing 写被拒`,
        );
        if (token !== undefined && worker.fencingToken !== token) {
            throw workerError(
                'worker/token-mismatch',
                `fencing token 不匹配：Work ${workId} 当前 token 是 ${worker.fencingToken}，收到 ${String(token)}（token 过期或已被接管）`,
            );
        }
        if (worker.status === 'revoked') {
            throw workerError('worker/revoked', `执行者已被回收（revoked）：Work ${workId}`);
        }
        if (worker.status === 'released') {
            throw workerError('worker/not-active', `执行者已释放（released）：Work ${workId}`);
        }
        if (worker.status === 'expired' && !allowExpired) {
            throw workerError('worker/not-active', `执行者已过期（expired）：Work ${workId}`);
        }
        return worker;
    };

    /**
     * 续期（心跳）：active → 推 expires_at；expired（失联但未被接管）→ 续回 active；
     * revoked / released 拒；已被新执行者接管（token 不是当前）拒。
     * 不再先 expireStale()：心跳本身不制造 expired 状态。心跳不广播 onWorkerChange。
     */
    const heartbeat = (input: { workId: string; token: number; callerBotId?: string }): WorkerRecord => {
        return tx(() => {
            const now = time();
            const worker = workerOrThrow(
                input.workId,
                'worker/no-active',
                `Work ${input.workId} 当前没有执行者，不能心跳`,
            );
            if (worker.status === 'revoked') {
                throw workerError('worker/revoked', `执行者已被回收（revoked），不能心跳：Work ${input.workId}`);
            }
            if (worker.status === 'released') {
                throw workerError('worker/not-active', `执行者已结束（released），不能心跳：Work ${input.workId}`);
            }
            if (worker.fencingToken !== input.token) {
                throw workerError(
                    'worker/token-mismatch',
                    `fencing token 不匹配：Work ${input.workId} 当前 token 是 ${worker.fencingToken}，收到 ${input.token}（token 过期或已被接管）`,
                );
            }
            assertCallerAllowed(worker, input.callerBotId, 'heartbeat');
            const expiresAt = now + ttlMs;
            db.prepare(
                "UPDATE work_works SET worker_status = 'active', worker_ended_at = NULL, worker_heartbeat_at = ?, " +
                    'worker_expires_at = ?, updated_at = ? WHERE id = ? AND fencing_token = ?',
            ).run(now, expiresAt, now, input.workId, input.token);
            return { ...worker, status: 'active', endedAt: null, heartbeatAt: now, expiresAt };
        });
    };

    const finish = (
        input: { workId: string; token?: number; callerBotId?: string },
        next: 'released' | 'revoked',
        reason?: string,
    ): WorkerRecord => {
        return tx(() => {
            const now = time();
            expireStale();
            const worker = requireTokenAndStatus(input.workId, input.token, false);
            assertCallerAllowed(worker, input.callerBotId, 'release');
            db.prepare(
                'UPDATE work_works SET worker_status = ?, worker_ended_at = ?, updated_at = ? ' +
                    'WHERE id = ? AND worker_status = ? AND fencing_token = ?',
            ).run(next, now, now, worker.workId, worker.status, worker.fencingToken);
            appendWorkEventRow(db, {
                eventId: `worker:${next}:${worker.workId}:${String(worker.fencingToken)}`,
                workId: worker.workId,
                kind: next === 'released' ? 'worker_released' : 'worker_revoked',
                actor: input.callerBotId ?? 'system',
                attempt: worker.fencingToken,
                at: now,
                data: {
                    workerBotId: worker.workerBotId,
                    sessionId: worker.sessionId,
                    ...(reason === undefined || reason === '' ? {} : { reason }),
                },
            });
            options.onLedgerChange?.(worker.workId);
            options.onWorkerChange?.(worker.workId);
            return { ...worker, status: next, endedAt: now };
        });
    };

    const release = (input: { workId: string; token?: number; callerBotId?: string }): WorkerRecord =>
        finish(input, 'released');

    const revoke = (input: { workId: string; reason?: string; callerBotId?: string }): WorkerRecord => {
        if (input.callerBotId !== undefined && options.botTypeOf(input.callerBotId) === 'worker') {
            throw workerError('worker/forbidden', `worker 不能 revoke 执行者：${input.callerBotId}`);
        }
        return finish({ workId: input.workId, ...(input.callerBotId === undefined ? {} : { callerBotId: input.callerBotId }) }, 'revoked', input.reason);
    };

    const list = (filter: WorkerListFilter = {}): WorkerRecord[] => {
        expireStale(filter.workId);
        const where: string[] = ['worker_bot_id IS NOT NULL'];
        const args: Array<string> = [];
        if (filter.workId !== undefined) {
            where.push('id = ?');
            args.push(filter.workId);
        }
        if (filter.workIds !== undefined) {
            if (filter.workIds.length === 0) return [];
            where.push(`id IN (${filter.workIds.map(() => '?').join(',')})`);
            args.push(...filter.workIds);
        }
        if (filter.workerBotId !== undefined) {
            where.push('worker_bot_id = ?');
            args.push(filter.workerBotId);
        }
        if (filter.parentBotId !== undefined) {
            where.push('owner_bot_id = ?');
            args.push(filter.parentBotId);
        }
        if (filter.status !== undefined) {
            where.push('worker_status = ?');
            args.push(filter.status);
        }
        const rows = db
            .prepare(`SELECT * FROM work_works WHERE ${where.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
            .all(...args) as Array<Record<string, unknown>>;
        return rows
            .map(workerRowOf)
            .filter((worker): worker is WorkerRecord => worker !== undefined);
    };

    const reclaimExpired = (input: { workId?: string } = {}): { expired: number; workers: WorkerRecord[] } => {
        const workers = expireStale(input.workId);
        return { expired: workers.length, workers };
    };

    /**
     * worker 写某条 WorkItem 的 deliverable / receipt（fencing）：
     * 必须带 `(workerBotId, fencingToken)` 且与该 Work 当前执行者一致；否则拒（旧 worker 被回收 / 重派后写不进去）。
     * expired（失联但未被接管）仍可补写（记 warn）；revoked / released 拒。
     */
    const write = (input: {
        workId: string;
        workitemId: string;
        workerBotId: string;
        fencingToken: number;
        deliverable?: string;
        receipt?: string;
    }): WorkerWriteResult => {
        return tx(() => {
            const now = time();
            expireStale(input.workId);
            const current = workerOf(input.workId);
            if (current === undefined) {
                throw workerError(
                    'worker/no-active',
                    `Work ${input.workId} 当前没有执行者（从未派活 / 已被删除）：fencing 写被拒`,
                );
            }
            if (current.workerBotId !== input.workerBotId) {
                throw workerError(
                    'worker/not-holder',
                    `执行者已被回收 / 已由别的 worker 接管：当前持有者 ${current.workerBotId}，不是 ${input.workerBotId}`,
                );
            }
            if (current.fencingToken !== input.fencingToken) {
                throw workerError(
                    'worker/token-mismatch',
                    `fencing token 过期：Work ${input.workId} 当前 token 是 ${current.fencingToken}，收到 ${input.fencingToken}`,
                );
            }
            if (current.status === 'revoked') {
                throw workerError(
                    'worker/revoked',
                    `执行者已被回收（revoked）：Work ${input.workId} 的 fencing 写被拒`,
                );
            }
            if (current.status === 'released') {
                throw workerError('worker/not-active', `执行者已释放（released）：Work ${input.workId} 的 fencing 写被拒`);
            }
            if (current.status === 'expired') {
                warn(
                    `[worker] 执行者已过期（expired）仍补写交付：Work ${input.workId}（worker ${input.workerBotId}，token ${current.fencingToken}）`,
                    {
                        workId: input.workId,
                        workerBotId: input.workerBotId,
                        fencingToken: current.fencingToken,
                    },
                );
            }
            const row = db
                .prepare('SELECT * FROM work_items WHERE work_id = ? AND id = ?')
                .get(input.workId, input.workitemId) as Record<string, unknown> | undefined;
            if (row === undefined) {
                throw workerError(
                    'worker/workitem-not-found',
                    `WorkItem 不存在：${input.workitemId}（work ${input.workId}）`,
                );
            }
            const deliverable = input.deliverable ?? String(row['deliverable'] ?? '');
            const receipt = input.receipt ?? String(row['receipt'] ?? '');
            db.prepare(
                'UPDATE work_items SET deliverable = ?, receipt = ?, updated_at = ? WHERE work_id = ? AND id = ?',
            ).run(deliverable, receipt, now, input.workId, input.workitemId);
            options.onLedgerChange?.(input.workId);
            options.onWorkerChange?.(input.workId);
            return { workId: input.workId, workitemId: input.workitemId, deliverable, receipt, updatedAt: now };
        });
    };

    /**
     * 按 worker Session（chat id）找它所属的 Work 执行者：
     *   · 当前执行者直接按 `work_works.worker_session_id` 命中；
     *   · 历史会话（被重派掉的旧 session）从 `work_events` 的 `worker_assigned` 里找，返回一条只读记录
     *     （status 按当前 token 是否仍是它决定 —— 旧会话拿到的不是 active，续租器会自己停）。
     */
    const ofSession = (sessionId: string): WorkerRecord | undefined => {
        const currentRow = db
            .prepare('SELECT * FROM work_works WHERE worker_session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
            .get(sessionId) as Record<string, unknown> | undefined;
        if (currentRow !== undefined) {
            const worker = workerRowOf(currentRow);
            if (worker !== undefined) {
                expireStale(worker.workId);
                return workerRowOf(workRow(worker.workId) ?? {}) ?? worker;
            }
        }
        const events = db
            .prepare("SELECT * FROM work_events WHERE kind = 'worker_assigned' ORDER BY seq DESC")
            .all() as Array<Record<string, unknown>>;
        for (const event of events) {
            let data: Record<string, unknown> | null = null;
            try {
                const raw = event['data'];
                data = typeof raw === 'string' && raw !== '' ? (JSON.parse(raw) as Record<string, unknown>) : null;
            } catch {
                data = null;
            }
            if (data === null || data['sessionId'] !== sessionId) continue;
            const workId = String(event['work_id']);
            const attempt = Number(event['attempt'] ?? 0);
            const row = workRow(workId);
            if (row === undefined) continue;
            const live = workerRowOf(row);
            if (live !== undefined && live.fencingToken === attempt && live.sessionId === sessionId) return live;
            return {
                workId,
                workerBotId: typeof data['workerBotId'] === 'string' ? data['workerBotId'] : '',
                sessionId,
                parentBotId: typeof row['owner_bot_id'] === 'string' ? row['owner_bot_id'] : '',
                fencingToken: attempt,
                status: 'released',
                heartbeatAt: Number(event['at'] ?? 0),
                expiresAt: 0,
                startedAt: Number(event['at'] ?? 0),
                endedAt: Number(event['at'] ?? 0),
            };
        }
        return undefined;
    };

    return { assign, heartbeat, release, revoke, list, reclaimExpired, write, expireStale, workerOf, ofSession };
}
