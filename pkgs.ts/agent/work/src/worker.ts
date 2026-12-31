// worker.ts —— Work 的执行者（executor，2026-12-30 执行者建模 v3 / Work #305）。
//
// 定稿（Journal 3798，取代 #281 的 worker 生命周期模型）：
//   ① 执行者 = 唯一 bot：executor = worker_bot_id ?? owner_bot_id（不增列 / 不迁移，无「未分配」态）；
//   ② 删 worker 生命周期对外状态机（active/released/expired/revoked、心跳 / TTL / reclaim 语义）——
//      谁负责 = executor；在不在跑 = 该 bot 会话 activity（running/queued）；交付 = WorkItem done / review_state；
//   ③ 事件只写 executor_changed（from/to/reason）；旧 worker_assigned/released/expired/revoked 不迁移、读侧别名兼容；
//   ⑥ 换执行者仅 owner / 人 / Work 归档可触发（worker 只能报完成 review-request，不能换自己）；
//      fencing_token 留内部写保护（换人 +1，旧 token 的 work_worker_write 被拒）。
//
// 数据落点：`work_works` 上的 worker_bot_id / fencing_token / review_* 列。
// 2026-12-31 用户口径（合并 worker_session_id）：bot 是单 session 的 —— session 由执行者 bot 反查
// `agent_bots.domain_id`（1:1，createWorkerBot 里 sessionId 写在 domain_id 上），不再存
// `worker_session_id` 列；executor_changed 事件只带 from/to botId（不再带 fromSessionId/toSessionId）。
// 老库里的 worker_status / worker_heartbeat_at / worker_expires_at 等列不再读，也不再写。
//
// 分工（同 store.ts 的依赖倒置）：
//   · 本文件只认 db + 两个宿主端口（createWorker / botTypeOf），不 import entity-runtime；
//   · 建 worker bot / Session 由宿主（entity-runtime/db.ts）注入。

import type { DbWriter } from '@diy-agent/sqlite';

import { appendWorkEventRow, WORK_REVIEW_STATES, type WorkReviewState } from './workEvents.js';

export interface ExecutorRecord {
    /** Work（work_works.id）—— 执行者就是 Work 的属性（1:1） */
    workId: string;
    /** 当前执行者 bot = worker_bot_id ?? owner_bot_id（没有「未分配」态） */
    botId: string;
    /** 执行者会话：派了 worker → 该 bot 的单 session（由 botId 反查 domain_id）；owner 自做 → null */
    sessionId: string | null;
    /** 'worker' = 派了 worker；'owner' = 没派 worker（owner 自做） */
    kind: 'worker' | 'owner';
    /** 派了 worker 时是 worker bot id；owner 自做 = null */
    workerBotId: string | null;
    /** Work 的 owner bot（dir bot）；老数据可能为 null */
    ownerBotId: string | null;
    /** 兼容旧字段名：派活者 / owner bot id（= ownerBotId ?? ''） */
    parentBotId: string;
    /** 第几次换执行者（fencing token；换人 +1，从 1 开始，不回收） */
    fencingToken: number;
    /** Work 级评审态（当前值投影；历史在 work_events） */
    reviewState: WorkReviewState;
    /** Work 状态（open / closed）—— 读侧据此判断「归档的 Work 不算活动」（#309） */
    status: string;
    updatedAt: number;
}

/** 兼容旧名：底层读写执行者的代码仍可用 WorkerRecord */
export type WorkerRecord = ExecutorRecord;

export interface WorkerAssignInput {
    workId: string;
    /** 派活者（= Work 的 owner bot）；不给取 owner_bot_id */
    parentBotId?: string;
    /** 幂等键（写进 review_request_id 与 executor_changed 事件） */
    requestId?: string;
    /** 触发者 bot（worker 不能派 / 换执行者；不给 = 人 / 宿主自动路径） */
    callerBotId?: string;
    /** 换执行者原因（落 executor_changed.data.reason） */
    reason?: string;
}

export interface WorkerAssignResult {
    worker: ExecutorRecord;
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
}

export interface WorkerStoreOptions {
    /** 建 worker bot + Session；返回两者的 id（宿主实现：agent_bots 行 type=worker / parent_bot_id） */
    createWorker: (input: { workId: string; parentBotId: string }) => {
        botId: string;
        sessionId: string;
    };
    /** bot 的 type（agent_bots.type：project / worker / assistant / global）；undefined = 查无此 bot */
    botTypeOf: (botId: string) => string | null | undefined;
    /** 执行者 bot 反查它自己的单 session（agent_bots.domain_id）；查无 → null / undefined */
    sessionOfBot: (botId: string) => string | null | undefined;
    /** 按 session 反查它所属的 bot（agent_bots.domain_id → id）；查无 → null / undefined */
    botOfSession: (sessionId: string) => string | null | undefined;
    now?: () => number;
    /** 可重入事务（宿主注入；缺省直接跑） */
    transaction?: <T>(fn: () => T) => T;
    onLedgerChange?: (workId: string) => void;
    /** 执行者真的变了（assign / 归档回 owner / write）—— 宿主拿它往项目房广播 worker.changed */
    onWorkerChange?: (workId: string) => void;
}

function workerError(code: string, message: string): Error {
    return new Error(message, { cause: { code } });
}

function textOrNull(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

function reviewStateOf(value: unknown): WorkReviewState {
    return typeof value === 'string' && (WORK_REVIEW_STATES as readonly string[]).includes(value)
        ? (value as WorkReviewState)
        : 'not_requested';
}

/** 派生读模型：executor = worker_bot_id ?? owner_bot_id（不读 lifecycle 列；session 由 worker bot 反查） */
function executorRowOf(
    row: Record<string, unknown>,
    sessionOfBot: (botId: string) => string | null | undefined,
): ExecutorRecord {
    const workerBotId = textOrNull(row['worker_bot_id']);
    const ownerBotId = textOrNull(row['owner_bot_id']);
    const sessionId = workerBotId === null ? null : (textOrNull(sessionOfBot(workerBotId)) ?? null);
    const kind: ExecutorRecord['kind'] = workerBotId === null ? 'owner' : 'worker';
    return {
        workId: String(row['id']),
        botId: workerBotId ?? ownerBotId ?? '',
        sessionId,
        kind,
        workerBotId,
        ownerBotId,
        parentBotId: ownerBotId ?? '',
        fencingToken: Number(row['fencing_token'] ?? 0),
        reviewState: reviewStateOf(row['review_state']),
        status: typeof row['status'] === 'string' && row['status'] !== '' ? row['status'] : 'open',
        updatedAt: Number(row['updated_at'] ?? 0),
    };
}

interface ExecutorChangeTarget {
    botId: string | null;
    kind: 'worker' | 'owner' | 'none';
}

function targetOf(record: ExecutorRecord): ExecutorChangeTarget {
    if (record.botId === '') return { botId: null, kind: 'none' };
    return {
        botId: record.botId,
        kind: record.kind,
    };
}

export function createWorkerStore(db: DbWriter, options: WorkerStoreOptions) {
    const time = options.now ?? (() => Date.now());
    const tx = options.transaction ?? (<T>(fn: () => T): T => fn());

    const workRow = (workId: string): Record<string, unknown> | undefined =>
        db.prepare('SELECT * FROM work_works WHERE id = ?').get(workId) as Record<string, unknown> | undefined;

    const rowOf = (row: Record<string, unknown>): ExecutorRecord => executorRowOf(row, options.sessionOfBot);

    const executorOf = (workId: string): ExecutorRecord | undefined => {
        const row = workRow(workId);
        return row === undefined ? undefined : rowOf(row);
    };

    const assign = (input: WorkerAssignInput): WorkerAssignResult => {
        return tx(() => {
            const now = time();
            const row = workRow(input.workId);
            if (row === undefined) {
                throw workerError('worker/work-not-found', `Work 不存在：${input.workId}`);
            }
            // ⑥ 换执行者权限：worker 只能报完成（review-request），不能换自己 / 派新 worker
            if (input.callerBotId !== undefined && options.botTypeOf(input.callerBotId) === 'worker') {
                throw workerError(
                    'worker/forbidden',
                    `worker 不能派 / 换执行者：${input.callerBotId}（只能由 owner / 人或 Work 归档触发）`,
                );
            }
            // 幂等：同一 Work + 同一 requestId 且仍是当前这次执行 → 返回已存在的执行者
            if (
                typeof input.requestId === 'string' &&
                input.requestId !== '' &&
                row['review_request_id'] === input.requestId
            ) {
                const existing = rowOf(row);
                if (existing.kind === 'worker') return { worker: existing, created: false };
            }
            const ownerBotId = textOrNull(row['owner_bot_id']);
            const parentBotId = input.parentBotId ?? ownerBotId ?? undefined;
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
                throw workerError('worker/nested', `worker 不能再派 worker（单级）：${parentBotId}`);
            }
            const previous = rowOf(row);
            const from = targetOf(previous);
            // fencing token：每 Work 单调递增（从 1 开始，不回收）—— 换人 +1，旧 token 写被拒
            const fencingToken = Number(row['fencing_token'] ?? 0) + 1;
            const { botId } = options.createWorker({ workId: input.workId, parentBotId });
            db.prepare(
                'UPDATE work_works SET worker_bot_id = ?, fencing_token = ?, ' +
                    "review_state = 'not_requested', review_request_id = ?, review_revision = review_revision + 1, " +
                    'updated_at = ? WHERE id = ?',
            ).run(botId, fencingToken, input.requestId ?? null, now, input.workId);
            const reason =
                input.reason ??
                (from.kind === 'worker' ? '换执行者' : '派 worker（owner → worker）');
            appendWorkEventRow(db, {
                eventId: `executor:changed:${input.workId}:${String(fencingToken)}`,
                workId: input.workId,
                kind: 'executor_changed',
                actor: input.callerBotId ?? parentBotId,
                attempt: fencingToken,
                at: now,
                data: {
                    from: from.botId,
                    to: botId,
                    fromKind: from.kind,
                    toKind: 'worker',
                    reason,
                    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                },
            });
            options.onLedgerChange?.(input.workId);
            options.onWorkerChange?.(input.workId);
            const worker = executorOf(input.workId);
            if (worker === undefined) throw new Error(`执行者刚写入却查不到：${input.workId}`);
            return { worker, created: true };
        });
    };

    /**
     * Work 归档触发换执行者：执行者回 owner（清 worker_bot_id；fencing token +1）。
     * 只由 owner / 人 / Work 归档触发（归档走这里）；worker 自己不能调。
     */
    const resetToOwner = (input: { workId: string; callerBotId?: string; reason?: string }): ExecutorRecord => {
        return tx(() => {
            const now = time();
            const row = workRow(input.workId);
            if (row === undefined) {
                throw workerError('worker/work-not-found', `Work 不存在：${input.workId}`);
            }
            if (input.callerBotId !== undefined && options.botTypeOf(input.callerBotId) === 'worker') {
                throw workerError('worker/forbidden', `worker 不能换执行者：${input.callerBotId}`);
            }
            const previous = rowOf(row);
            if (previous.kind !== 'worker') return previous;
            const ownerBotId = previous.ownerBotId;
            const fencingToken = previous.fencingToken + 1;
            db.prepare('UPDATE work_works SET worker_bot_id = NULL, fencing_token = ?, updated_at = ? WHERE id = ?').run(
                fencingToken,
                now,
                input.workId,
            );
            appendWorkEventRow(db, {
                eventId: `executor:changed:${input.workId}:${String(fencingToken)}`,
                workId: input.workId,
                kind: 'executor_changed',
                actor: input.callerBotId ?? ownerBotId ?? 'system',
                attempt: fencingToken,
                at: now,
                data: {
                    from: previous.botId,
                    to: ownerBotId,
                    fromKind: 'worker',
                    toKind: 'owner',
                    reason: input.reason ?? 'Work 归档',
                },
            });
            options.onLedgerChange?.(input.workId);
            options.onWorkerChange?.(input.workId);
            const next = executorOf(input.workId);
            if (next === undefined) throw new Error(`执行者刚写入却查不到：${input.workId}`);
            return next;
        });
    };

    const list = (filter: WorkerListFilter = {}): ExecutorRecord[] => {
        const where: string[] = [];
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
        const rows = db
            .prepare(
                `SELECT * FROM work_works${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ` +
                    'ORDER BY created_at ASC, rowid ASC',
            )
            .all(...args) as Array<Record<string, unknown>>;
        return rows.map(rowOf).filter((executor) => executor.botId !== '');
    };

    /**
     * worker 写某条 WorkItem 的 deliverable / receipt（fencing）：
     * 必须带 `(workerBotId, fencingToken)` 且与该 Work 当前执行者（worker）一致；否则拒。
     * 没有生命周期状态机 —— 换执行者只靠为什么当前 token / bot 不是它（旧 token 永远被拒）。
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
            const current = executorOf(input.workId);
            if (current === undefined) {
                throw workerError('worker/work-not-found', `Work 不存在：${input.workId}`);
            }
            if (current.kind !== 'worker' || current.workerBotId !== input.workerBotId) {
                throw workerError(
                    'worker/not-holder',
                    `执行者已是别人（当前 ${current.botId || '(无)'}）：${input.workerBotId} 不是当前持有者，fencing 写被拒`,
                );
            }
            if (current.fencingToken !== input.fencingToken) {
                throw workerError(
                    'worker/token-mismatch',
                    `fencing token 过期：Work ${input.workId} 当前 token 是 ${current.fencingToken}，收到 ${input.fencingToken}`,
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
     * 按 worker Session（chat id）找它所属的 Work 执行者（2026-12-31 合并 worker_session_id 后）：
     *   · session 由 bot 反查：`botOfSession`（agent_bots.domain_id）→ worker bot id；
     *   · 当前执行者：按 `work_works.worker_bot_id = botId` 命中；
     *   · 历史会话（被换掉的旧 worker bot）：从 `work_events` 的 executor_changed（旧 worker_assigned 读侧兼容）
     *     里按 botId（to / workerBotId；老事件里的 toSessionId / fromSessionId / sessionId 也兼容）找，
     *     返回一条只读记录。
     */
    const ofSession = (sessionId: string): ExecutorRecord | undefined => {
        const botId = textOrNull(options.botOfSession(sessionId));
        if (botId !== null) {
            const currentRow = db
                .prepare('SELECT * FROM work_works WHERE worker_bot_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
                .get(botId) as Record<string, unknown> | undefined;
            if (currentRow !== undefined) return rowOf(currentRow);
        }
        const events = db
            .prepare("SELECT * FROM work_events WHERE kind IN ('executor_changed', 'worker_assigned') ORDER BY seq DESC")
            .all() as Array<Record<string, unknown>>;
        for (const event of events) {
            let data: Record<string, unknown> | null = null;
            try {
                const raw = event['data'];
                data = typeof raw === 'string' && raw !== '' ? (JSON.parse(raw) as Record<string, unknown>) : null;
            } catch {
                data = null;
            }
            if (data === null) continue;
            const kind = String(event['kind']);
            const legacyAssigned = kind === 'worker_assigned';
            const eventBotId = legacyAssigned
                ? typeof data['workerBotId'] === 'string'
                    ? data['workerBotId']
                    : ''
                : typeof data['to'] === 'string'
                  ? data['to']
                  : '';
            // 匹配：按 bot id（新事件 to / 旧 worker_assigned.workerBotId），或老事件里的 sessionId 字段
            const sessionMatched = legacyAssigned
                ? data['sessionId'] === sessionId
                : data['toSessionId'] === sessionId || data['fromSessionId'] === sessionId;
            const matched = (botId !== null && eventBotId === botId) || sessionMatched;
            if (!matched) continue;
            const workId = String(event['work_id']);
            const row = workRow(workId);
            if (row === undefined) continue;
            const live = rowOf(row);
            if (live.kind === 'worker' && (live.botId === eventBotId || live.sessionId === sessionId)) return live;
            const recordBotId = eventBotId !== '' ? eventBotId : (botId ?? '');
            return {
                workId,
                botId: recordBotId,
                sessionId,
                kind: 'worker',
                workerBotId: recordBotId === '' ? null : recordBotId,
                ownerBotId: live.ownerBotId,
                parentBotId: live.ownerBotId ?? '',
                fencingToken: Number(event['attempt'] ?? 0),
                reviewState: live.reviewState,
                status: live.status,
                updatedAt: Number(event['at'] ?? 0),
            };
        }
        return undefined;
    };

    return { assign, resetToOwner, list, write, executorOf, ofSession };
}
