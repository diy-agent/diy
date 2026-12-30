// stepStore.ts —— work_steps 的持久化（交给 `@diy-agent/work/store` 的统一出口再导出）。
//
// 行为口径：
//   · 行是投影（当前状态），`work_events` 是 append-only 真相（kind 前缀 step.*，带 step_id）；
//   · type + data 严格校验（校验在 steps.ts）；未知键即错；
//   · 任何语义变更走 updateWorkStep：rev++、request_id 变、waiting 退回 open、旧回执对不上 → stale；
//   · 事件 kind 收敛为 6 个：created / updated / notified / receipt / done / cancelled。

import type { DbWriter } from '@diy-agent/sqlite';

import {
    WORK_STEP_STATUSES,
    WORK_STEP_TYPES,
    canStartStep,
    hasAfterCycle,
    isAfterSatisfied,
    nextWorkStepRetry,
    parseWorkStepData,
    receiptMatchesStep,
    requestIdOf,
    stepScanAction,
    validateWorkStepId,
    type WorkStepAddInput,
    type WorkStepData,
    type WorkStepNotifyInput,
    type WorkStepReceiptInput,
    type WorkStepRecord,
    type WorkStepScanAction,
    type WorkStepScanHit,
    type WorkStepStatus,
    type WorkStepType,
    type WorkStepUpdateInput,
    type WorkStepWaitData,
} from './steps.js';
import { appendWorkEventRow, type WorkEventInput, type WorkEventRecord } from './workEvents.js';
import { listWorkEventRows } from './workEvents.js';

const isType = (value: string): value is WorkStepType => (WORK_STEP_TYPES as readonly string[]).includes(value);
const isStatus = (value: string): value is WorkStepStatus =>
    (WORK_STEP_STATUSES as readonly string[]).includes(value);

function parseAfter(value: unknown): string[] {
    if (typeof value !== 'string' || value === '') return [];
    try {
        const parsed = JSON.parse(value) as unknown;
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
        return [];
    }
}

function readStepRow(row: Record<string, unknown>): WorkStepRecord {
    const typeRaw = String(row['type'] ?? '');
    if (!isType(typeRaw)) throw new Error(`work_steps.type 不合法：${typeRaw}`);
    const statusRaw = String(row['status'] ?? '');
    if (!isStatus(statusRaw)) throw new Error(`work_steps.status 不合法：${statusRaw}`);
    const dataRaw = row['data'];
    let parsedData: unknown = {};
    if (typeof dataRaw === 'string' && dataRaw !== '') {
        try {
            parsedData = JSON.parse(dataRaw) as unknown;
        } catch {
            parsedData = {};
        }
    }
    const dueRaw = row['due_at'];
    return {
        workId: String(row['work_id'] ?? ''),
        id: String(row['id'] ?? ''),
        title: String(row['title'] ?? ''),
        type: typeRaw,
        status: statusRaw,
        after: parseAfter(row['after']),
        dueAt: dueRaw === null || dueRaw === undefined ? null : Number(dueRaw),
        rev: Number(row['rev'] ?? 1),
        data: parseWorkStepData(typeRaw, parsedData),
        createdAt: Number(row['created_at'] ?? 0),
        updatedAt: Number(row['updated_at'] ?? 0),
    };
}

function assertTitle(title: string): string {
    const trimmed = title.trim();
    if (trimmed === '') throw new Error('step.title 不能为空');
    return title;
}

function assertAfter(after: readonly string[] | undefined, selfId: string): string[] {
    if (after === undefined) return [];
    const seen = new Set<string>();
    for (const dep of after) {
        if (dep.trim() === '') throw new Error('step.after 不能含空 id');
        if (dep === selfId) throw new Error(`step.after 不能依赖自己：${selfId}`);
        if (seen.has(dep)) throw new Error(`step.after 有重复 id：${dep}`);
        seen.add(dep);
    }
    return [...after];
}

function appendStepEvent(
    db: DbWriter,
    input: Omit<WorkEventInput, 'kind' | 'stepId' | 'at'> & { kind: string; stepId: string; at?: number },
): WorkEventRecord {
    return appendWorkEventRow(db, {
        ...input,
        kind: input.kind,
        stepId: input.stepId,
        at: input.at ?? Date.now(),
    }).row;
}

export type { WorkStepScanHit } from './steps.js';

export function createWorkStepsStore(db: DbWriter) {
    const listWorkSteps = (workId: string): WorkStepRecord[] => {
        const rows = db
            .prepare('SELECT * FROM work_steps WHERE work_id = ? ORDER BY created_at ASC, rowid ASC')
            .all(workId) as Array<Record<string, unknown>>;
        return rows.map(readStepRow);
    };

    const workStepOf = (workId: string, id: string): WorkStepRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_steps WHERE work_id = ? AND id = ?').get(workId, id) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readStepRow(row);
    };

    const addWorkStep = (input: WorkStepAddInput): WorkStepRecord => {
        const workExists = db.prepare('SELECT 1 AS x FROM work_works WHERE id = ?').get(input.workId);
        if (workExists === undefined) throw new Error(`Work 不存在：${input.workId}`);
        validateWorkStepId(input.id);
        assertTitle(input.title);
        const data = parseWorkStepData(input.type, input.data);
        const after = assertAfter(input.after, input.id);
        if (workStepOf(input.workId, input.id) !== undefined) {
            throw new Error(`step 已存在：${input.workId}/${input.id}`);
        }
        const existing = listWorkSteps(input.workId);
        const existingIds = new Set(existing.map((step) => step.id));
        for (const dep of after) {
            if (!existingIds.has(dep)) throw new Error(`step.after 指向不存在的 step：${dep}`);
        }
        if (hasAfterCycle(input.id, after, existing)) {
            throw new Error(`step.after 形成循环依赖：${input.id} → ${after.join(' / ')}`);
        }
        const now = Date.now();
        const step: WorkStepRecord = {
            workId: input.workId,
            id: input.id,
            title: input.title,
            type: input.type,
            status: 'open',
            after,
            dueAt: input.dueAt ?? null,
            rev: 1,
            data,
            createdAt: now,
            updatedAt: now,
        };
        db.prepare(
            'INSERT INTO work_steps (work_id, id, title, type, status, after, due_at, rev, data, created_at, updated_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
            step.workId,
            step.id,
            step.title,
            step.type,
            step.status,
            JSON.stringify(step.after),
            step.dueAt,
            step.rev,
            JSON.stringify(step.data),
            step.createdAt,
            step.updatedAt,
        );
        appendStepEvent(db, {
            eventId: `step:${step.workId}:${step.id}:created`,
            workId: step.workId,
            kind: 'step.created',
            stepId: step.id,
            at: now,
            data: {
                title: step.title,
                type: step.type,
                after: step.after,
                dueAt: step.dueAt,
                rev: step.rev,
                data: step.data,
            },
        });
        return step;
    };

    const updateWorkStep = (input: WorkStepUpdateInput): WorkStepRecord => {
        const previous = workStepOf(input.workId, input.id);
        if (previous === undefined) throw new Error(`step 不存在：${input.workId}/${input.id}`);
        if (previous.status === 'done' || previous.status === 'cancelled') {
            throw new Error(`step 已 ${previous.status}，不能再改：${input.workId}/${input.id}`);
        }
        const title = input.title === undefined ? previous.title : assertTitle(input.title);
        const after = input.after === undefined ? previous.after : assertAfter(input.after, input.id);
        const dueAt = input.dueAt === undefined ? previous.dueAt : input.dueAt;
        const nextData: WorkStepData =
            input.data === undefined ? previous.data : parseWorkStepData(previous.type, input.data);
        const sameAfter =
            after.length === previous.after.length && after.every((dep, index) => dep === previous.after[index]);
        const sameData = JSON.stringify(nextData) === JSON.stringify(previous.data);
        // 完全没变 = 不做事（不误伤 rev / waiting / attempts）
        if (title === previous.title && sameAfter && dueAt === previous.dueAt && sameData) return previous;
        if (!sameAfter) {
            const existing = listWorkSteps(input.workId);
            const existingIds = new Set(existing.map((step) => step.id));
            for (const dep of after) {
                if (!existingIds.has(dep)) throw new Error(`step.after 指向不存在的 step：${dep}`);
            }
            if (hasAfterCycle(input.id, after, existing)) {
                throw new Error(`step.after 形成循环依赖：${input.id} → ${after.join(' / ')}`);
            }
        }
        let data: WorkStepData = nextData;
        // rev++ ⇒ 新 request_id；若原来在等回执，旧回执作废，退回 open（重试归零）
        const rev = previous.rev + 1;
        let status: WorkStepStatus = previous.status === 'waiting' ? 'open' : previous.status;
        if (previous.type === 'wait') {
            const waitData = data as WorkStepWaitData;
            if (waitData.retry !== undefined) {
                data = {
                    ...waitData,
                    retry: { attempts: 0, max: waitData.retry.max },
                };
            }
        }
        const now = Date.now();
        db.prepare(
            'UPDATE work_steps SET title = ?, status = ?, after = ?, due_at = ?, rev = ?, data = ?, updated_at = ? ' +
                'WHERE work_id = ? AND id = ?',
        ).run(
            title,
            status,
            JSON.stringify(after),
            dueAt,
            rev,
            JSON.stringify(data),
            now,
            input.workId,
            input.id,
        );
        appendStepEvent(db, {
            eventId: null,
            workId: input.workId,
            kind: 'step.updated',
            stepId: input.id,
            at: now,
            data: { rev, title, after, dueAt, data },
        });
        return {
            ...previous,
            title,
            status,
            after,
            dueAt,
            rev,
            data,
            updatedAt: now,
        };
    };

    /** 记录一次通知（sent / nudge / escalate）；wait 改状态为 waiting；do 只记事件（不改状态，仅推 updated_at 以标记本次超时已升级） */
    const notifyWorkStep = (input: WorkStepNotifyInput): WorkStepRecord => {
        const previous = workStepOf(input.workId, input.id);
        if (previous === undefined) throw new Error(`step 不存在：${input.workId}/${input.id}`);
        if (previous.status === 'done' || previous.status === 'cancelled') {
            throw new Error(`step 已 ${previous.status}，不能再通知：${input.workId}/${input.id}`);
        }
        if (previous.type === 'do') {
            // do 没有 waiting / retry：只记一条 step.notified 事件（如 open + dueAt 到期后的 escalate）
            const now = Date.now();
            db.prepare('UPDATE work_steps SET updated_at = ? WHERE work_id = ? AND id = ?').run(now, input.workId, input.id);
            appendStepEvent(db, {
                eventId: null,
                workId: input.workId,
                kind: 'step.notified',
                stepId: input.id,
                actor: input.actor ?? null,
                at: now,
                data: {
                    reason: input.reason,
                    ...(input.note === undefined ? {} : { note: input.note }),
                    requestId: requestIdOf(previous),
                },
            });
            return { ...previous, updatedAt: now };
        }
        const waitData = previous.data as WorkStepWaitData;
        const nextAt = input.reason === 'escalate' ? undefined : input.nextAt === null ? undefined : input.nextAt;
        const nextRetry = input.resetAttempts === true
            ? {
                  attempts: 0,
                  max: waitData.retry?.max ?? 1,
                  ...(nextAt === undefined ? {} : { nextAt }),
              }
            : nextWorkStepRetry(waitData.retry, input.reason, nextAt);
        const data: WorkStepWaitData = { ...waitData, retry: nextRetry };
        const now = Date.now();
        db.prepare(
            'UPDATE work_steps SET status = ?, data = ?, updated_at = ? WHERE work_id = ? AND id = ?',
        ).run('waiting', JSON.stringify(data), now, input.workId, input.id);
        appendStepEvent(db, {
            eventId: null,
            workId: input.workId,
            kind: 'step.notified',
            stepId: input.id,
            actor: input.actor ?? null,
            at: now,
            data: {
                reason: input.reason,
                attempt: nextRetry.attempts,
                ...(nextAt === undefined ? {} : { nextAt }),
                ...(input.note === undefined ? {} : { note: input.note }),
                requestId: requestIdOf(previous),
            },
        });
        return { ...previous, status: 'waiting', data, updatedAt: now };
    };

    /** 记一条回执；匹配当前 rev 才把 step 标 done，不匹配只记 stale 事件 */
    const recordWorkStepReceipt = (
        input: WorkStepReceiptInput,
    ): { step: WorkStepRecord; accepted: boolean } => {
        const previous = workStepOf(input.workId, input.id);
        if (previous === undefined) throw new Error(`step 不存在：${input.workId}/${input.id}`);
        const accepted = receiptMatchesStep(previous, input.requestId);
        const now = Date.now();
        // 同 requestId 重投幂等：回执事件用派生 eventId，重复投不再多记 / 不再重复 done
        const receiptEventId = `step:${input.workId}:${input.id}:receipt:${input.requestId}`;
        const receiptAppended = appendWorkEventRow(db, {
            eventId: receiptEventId,
            workId: input.workId,
            kind: 'step.receipt',
            stepId: input.id,
            actor: input.actor ?? null,
            at: now,
            replyTo: input.replyTo ?? null,
            artifactVersion: input.artifactVersion ?? null,
            data: {
                requestId: input.requestId,
                accepted,
                ...(input.note === undefined ? {} : { note: input.note }),
            },
        });
        if (!receiptAppended.created) {
            // 同一 requestId 重投：返回与首次一致的结果（幂等）
            const wasAccepted = receiptAppended.row.data?.['accepted'] === true;
            return { step: previous, accepted: wasAccepted && previous.status === 'done' };
        }
        if (!accepted) return { step: previous, accepted: false };
        db.prepare('UPDATE work_steps SET status = ?, updated_at = ? WHERE work_id = ? AND id = ?').run(
            'done',
            now,
            input.workId,
            input.id,
        );
        appendWorkEventRow(db, {
            eventId: `step:${input.workId}:${input.id}:done:${input.requestId}`,
            workId: input.workId,
            kind: 'step.done',
            stepId: input.id,
            actor: input.actor ?? null,
            at: now,
            replyTo: input.replyTo ?? null,
            artifactVersion: input.artifactVersion ?? null,
            data: { by: 'receipt', requestId: input.requestId },
        });
        return { step: { ...previous, status: 'done', updatedAt: now }, accepted: true };
    };

    /** 本地步骤/manual 完成（open/waiting → done）；after 未满足拒（force=true 强制放行——如 escalate ask 的「跳过」） */
    const completeWorkStep = (input: {
        workId: string;
        id: string;
        actor?: string;
        evidence?: string;
        force?: boolean;
    }): WorkStepRecord => {
        const previous = workStepOf(input.workId, input.id);
        if (previous === undefined) throw new Error(`step 不存在：${input.workId}/${input.id}`);
        if (previous.status === 'done') return previous;
        if (previous.status === 'cancelled') throw new Error(`step 已 cancelled，不能 done：${input.workId}/${input.id}`);
        if (input.force !== true) {
            const byId = new Map(listWorkSteps(input.workId).map((step) => [step.id, step]));
            if (!isAfterSatisfied(previous, byId)) {
                const pending = previous.after.filter((dep) => {
                    const target = byId.get(dep);
                    return target === undefined || (target.status !== 'done' && target.status !== 'cancelled');
                });
                throw new Error(`step 的前置未完成（after: ${pending.join(' / ')}）：不能完成 ${input.id}`);
            }
        }
        const now = Date.now();
        db.prepare('UPDATE work_steps SET status = ?, updated_at = ? WHERE work_id = ? AND id = ?').run(
            'done',
            now,
            input.workId,
            input.id,
        );
        appendStepEvent(db, {
            eventId: null,
            workId: input.workId,
            kind: 'step.done',
            stepId: input.id,
            actor: input.actor ?? null,
            at: now,
            data: { by: 'manual', ...(input.evidence === undefined ? {} : { evidence: input.evidence }) },
        });
        return { ...previous, status: 'done', updatedAt: now };
    };

    /** 取消（软取消；行留着，事件留痕） */
    const cancelWorkStep = (input: { workId: string; id: string; actor?: string; reason?: string }): WorkStepRecord => {
        const previous = workStepOf(input.workId, input.id);
        if (previous === undefined) throw new Error(`step 不存在：${input.workId}/${input.id}`);
        if (previous.status === 'cancelled') return previous;
        if (previous.status === 'done') throw new Error(`step 已 done，不能取消：${input.workId}/${input.id}`);
        const now = Date.now();
        db.prepare('UPDATE work_steps SET status = ?, updated_at = ? WHERE work_id = ? AND id = ?').run(
            'cancelled',
            now,
            input.workId,
            input.id,
        );
        appendStepEvent(db, {
            eventId: null,
            workId: input.workId,
            kind: 'step.cancelled',
            stepId: input.id,
            actor: input.actor ?? null,
            at: now,
            data: { ...(input.reason === undefined ? {} : { reason: input.reason }) },
        });
        return { ...previous, status: 'cancelled', updatedAt: now };
    };

    /** 扫描到期 step（wait+waiting 到期 / open+dueAt 过期），返回需要 nudge/escalate 的 */
    const scanWorkSteps = (now: number = Date.now()): WorkStepScanHit[] => {
        const rows = db
            .prepare(
                "SELECT * FROM work_steps WHERE (type = 'wait' AND status = 'waiting') " +
                    "OR (status = 'open' AND due_at IS NOT NULL AND due_at <= ?)",
            )
            .all(now) as Array<Record<string, unknown>>;
        const escalatedStmt = db.prepare(
            "SELECT 1 AS x FROM work_events WHERE work_id = ? AND step_id = ? AND kind = 'step.notified' " +
                "AND at >= ? AND json_extract(data, '$.reason') = 'escalate' LIMIT 1",
        );
        const hits: WorkStepScanHit[] = [];
        for (const row of rows) {
            const step = readStepRow(row);
            const action = stepScanAction(step, now);
            if (action === 'none') continue;
            // open 超时 escalate 一次就够：本次定义（updated_at 之后）已记过 escalate → 不再刷
            if (step.status === 'open' && escalatedStmt.get(step.workId, step.id, step.updatedAt) !== undefined) {
                continue;
            }
            hits.push({ step, action });
        }
        return hits;
    };

    const listStepEvents = (workId: string, stepId: string): WorkEventRecord[] =>
        listWorkEventRows(db, { workId, stepId });

    return {
        addWorkStep,
        updateWorkStep,
        notifyWorkStep,
        recordWorkStepReceipt,
        completeWorkStep,
        cancelWorkStep,
        listWorkSteps,
        workStepOf,
        scanWorkSteps,
        listStepEvents,
        /** 纯判定转出口（给调用方少一层 import） */
        canStartStep,
    };
}
