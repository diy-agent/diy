// work-review.ts —— Work 评审 / 回执服务（2026-12-30 Work #281：取消 delegation，评审就是 Work 的状态）。
//
// 原 `@diy-agent/delegation` 的服务层并进组合根（不再有独立包 / 没有委派记录表）：
//   · 当前评审态在 `work_works.review_state`（+ review_request_id / review_revision）；
//   · 历史与回执在 `work_events`（append-only；幂等键 = event_id）；
//   · Work ↔ 执行者（worker）1:1；「父任务」就是这张 Work 所属的 owner bot（dir bot）。
//
// 口径（沿用原 delegation 行为）：
//   · 评审操作不因执行者过期而拒绝（fencing token 只护执行写入）；
//   · 父复核 / 回收不写 WorkItem 状态、不替人验收；
//   · `revision` 是 Work 行并发版本，`artifactVersion` 是实际复核的产物版本 —— 两者不混用。

import {
    WORK_REPORT_KINDS,
    WORK_RECEIPT_KINDS,
    WORK_DECISION_KINDS,
    buildWorkPending,
    eventOf,
    latestArtifactVersionOf,
    latestReviewOf,
    mergeAuthorizeText,
    reclaimText,
    receiptTextOf,
    reclaimedOf,
    receiptsOf,
    rejectCommandText,
    reviewStateTransition,
    shortHash,
    versionKey,
    type WorkEventRecord,
    type WorkPendingView,
    type WorkReportKind,
    type WorkReviewState,
    type WorkReviewSubject,
} from '@diy-agent/work';
import type { WorkEventInput, WorkRecord } from '@diy-agent/work/store';

export type MaybePromise<T> = T | Promise<T>;

/** 评审服务最小 store 面（AsyncStore 结构满足） */
export interface WorkReviewStorePort {
    workOf(id: string): MaybePromise<WorkRecord | undefined>;
    listWorkEvents(workId: string): MaybePromise<WorkEventRecord[]>;
    appendWorkEvent(input: WorkEventInput): MaybePromise<{ row: WorkEventRecord; created: boolean }>;
}

export interface WorkReviewDeps {
    store: WorkReviewStorePort;
    now?: () => number;
    /** 给父房间（owner dir bot 房）的 quiet 状态通知（回执 / 结算） */
    notifyParent?: (input: { work: WorkRecord; event: WorkEventRecord; text: string }) => void | Promise<void>;
    /** 给 worker 房间的指令通知（打回 / 授权合入唤醒；回收 quiet 只留痕） */
    notifyChild?: (input: {
        work: WorkRecord;
        event: WorkEventRecord;
        text: string;
        quiet: boolean;
    }) => void | Promise<void>;
    /** 收口钩子（merged / reclaimed）：上层据此停 worker / 收执行者 */
    onConcluded?: (input: { work: WorkRecord; cause: 'merged' | 'reclaimed' }) => void | Promise<void>;
}

export interface WorkReportInput {
    workId: string;
    kind: WorkReportKind;
    replyTo?: string | null;
    artifactVersion?: number | null;
    eventId?: string;
    data?: Record<string, unknown> | null;
    /** 是否给父房间发 quiet 通知（缺省 true；post_message 自带消息时传 false） */
    notifyParent?: boolean;
}

export interface WorkReportResult {
    event: WorkEventRecord;
    created: boolean;
    work: WorkRecord;
}

export interface WorkReviewService {
    report(input: WorkReportInput): Promise<WorkReportResult>;
    recordReviewRequest(input: {
        workId: string;
        messageId: string;
        replyTo?: string;
        artifactVersion?: number;
        kind?: WorkReportKind;
        data?: Record<string, unknown>;
    }): Promise<WorkEventRecord | undefined>;
    approve(input: {
        workId: string;
        artifactVersion?: number | null;
        replyTo?: string | null;
        eventId?: string;
        note?: string;
    }): Promise<WorkReportResult>;
    reject(input: {
        workId: string;
        reason: string;
        artifactVersion?: number | null;
        replyTo?: string | null;
        eventId?: string;
    }): Promise<WorkReportResult>;
    authorizeMerge(input: {
        workId: string;
        artifactVersion?: number | null;
        replyTo?: string | null;
        eventId?: string;
        note?: string;
    }): Promise<WorkReportResult>;
    reclaim(input: {
        workId: string;
        artifactVersion?: number | null;
        replyTo?: string | null;
        eventId?: string;
        note?: string;
    }): Promise<WorkReportResult>;
    inbox(input: { workId: string; sinceSeq?: number; limit?: number }): Promise<WorkEventRecord[]>;
    wait(input: {
        workId: string;
        sinceSeq?: number;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<{ timedOut: boolean; events: WorkEventRecord[]; nextSeq: number }>;
    pending(input: { workId: string }): Promise<WorkPendingView>;
    events(workId: string): Promise<WorkEventRecord[]>;
}

const reviewError = (code: string, message: string): Error => new Error(message, { cause: { code } });

const POLL_MS = 50;

export function reviewSubjectOf(work: WorkRecord): WorkReviewSubject {
    return {
        workId: work.id,
        workerBotId: work.workerBotId ?? null,
        workerSessionId: work.workerSessionId ?? null,
        attempt: work.fencingToken ?? 0,
        reviewState: work.reviewState ?? 'not_requested',
        requestId: work.reviewRequestId ?? null,
        createdAt: work.createdAt,
        updatedAt: work.updatedAt,
    };
}

const INBOX_KINDS: readonly string[] = [...WORK_RECEIPT_KINDS, ...WORK_DECISION_KINDS];

export function createWorkReviewService(deps: WorkReviewDeps): WorkReviewService {
    const now = deps.now ?? ((): number => Date.now());
    const wakers = new Set<() => void>();
    const wake = (): void => {
        for (const fn of [...wakers]) fn();
    };

    const requireWork = async (workId: string): Promise<WorkRecord> => {
        const work = await deps.store.workOf(workId);
        if (work === undefined) throw reviewError('work/not-found', `Work 不存在：${workId}`);
        return work;
    };

    const writeReceipt = async (input: {
        work: WorkRecord;
        events: readonly WorkEventRecord[];
        kind: string;
        actor?: string | null;
        replyTo?: string | null;
        artifactVersion?: number | null;
        eventId?: string;
        data?: Record<string, unknown> | null;
    }): Promise<{ event: WorkEventRecord; created: boolean; work: WorkRecord }> => {
        const attempt = input.work.fencingToken ?? 0;
        const current = input.work.reviewState ?? 'not_requested';
        const next = reviewStateTransition({
            current,
            kind: input.kind,
            sealed: reclaimedOf(input.events, attempt) !== undefined,
        });
        const { row, created } = await deps.store.appendWorkEvent({
            ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
            workId: input.work.id,
            kind: input.kind,
            actor: input.actor ?? null,
            attempt,
            ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
            ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
            at: now(),
            ...(input.data === undefined ? {} : { data: input.data }),
            ...(next === current ? {} : { reviewState: next as WorkReviewState }),
        });
        if (created) wake();
        const fresh = created ? await requireWork(input.work.id) : input.work;
        return { event: row, created, work: fresh };
    };

    const notifyOnce = async (
        to: 'parent' | 'child',
        work: WorkRecord,
        event: WorkEventRecord,
        text: string,
        quiet = false,
    ): Promise<void> => {
        const hook = to === 'parent' ? deps.notifyParent : deps.notifyChild;
        if (hook === undefined) return;
        try {
            if (to === 'parent') await deps.notifyParent?.({ work, event, text });
            else await deps.notifyChild?.({ work, event, text, quiet });
        } catch {
            /* 通知失败不改评审状态 / 回执：事件已落库，可用 RPC 读到 */
        }
    };

    const fireConcluded = async (work: WorkRecord, cause: 'merged' | 'reclaimed'): Promise<void> => {
        try {
            await deps.onConcluded?.({ work, cause });
        } catch {
            /* 钩子失败不挡收口 */
        }
    };

    const resolveVersion = (inputVersion: number | null | undefined, latest: WorkEventRecord | undefined): number | null => {
        const latestVersion = latest?.artifactVersion ?? null;
        if (inputVersion === undefined || inputVersion === null) return latestVersion;
        if (latestVersion !== null && inputVersion !== latestVersion) {
            throw reviewError(
                'work/artifact-stale',
                `产物版本已过期：最新请审版本 ${versionKey(latestVersion)}，传的是 ${versionKey(inputVersion)}（新提交使旧版本失效）`,
            );
        }
        return inputVersion;
    };

    const requireNotReclaimed = (work: WorkRecord, events: readonly WorkEventRecord[]): void => {
        const attempt = work.fencingToken ?? 0;
        if (reclaimedOf(events, attempt) !== undefined) {
            throw reviewError('work/reclaimed', `Work ${work.id} 本次执行已回收，不再接受新指令`);
        }
    };

    const report: WorkReviewService['report'] = async (input) => {
        if (!(WORK_REPORT_KINDS as readonly string[]).includes(input.kind)) {
            throw reviewError(
                'work/bad-receipt-kind',
                `回执种类不支持：${String(input.kind)}（可用：${WORK_REPORT_KINDS.join(' / ')}）`,
            );
        }
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        const attempt = work.fencingToken ?? 0;
        const replyTo = input.replyTo ?? null;
        let version = input.artifactVersion ?? null;
        if (replyTo !== null) {
            const referenced = eventOf(events, replyTo);
            if (referenced !== undefined && referenced.kind === 'merge-authorized' && version === null) {
                version = referenced.artifactVersion;
            }
        }
        if (input.kind === 'merged' && version === null) {
            throw reviewError('work/artifact-version-required', '合入回执必须带 artifactVersion（或 replyTo 指向授权合入指令）');
        }
        const eventId =
            input.eventId ??
            `report:${work.id}:${input.kind}:${String(attempt)}:${replyTo ?? '-'}:${versionKey(version)}`;
        const { event, created, work: fresh } = await writeReceipt({
            work,
            events,
            kind: input.kind,
            actor: work.workerBotId ?? null,
            replyTo,
            artifactVersion: version,
            eventId,
            data: {
                ...(input.data ?? {}),
                ...(version === null ? {} : { artifactVersion: version }),
            },
        });
        if (created && input.notifyParent !== false) {
            await notifyOnce('parent', fresh, event, receiptTextOf(reviewSubjectOf(fresh), event));
        }
        if (created && input.kind === 'merged') await fireConcluded(fresh, 'merged');
        return { event, created, work: fresh };
    };

    const recordReviewRequest: WorkReviewService['recordReviewRequest'] = async (input) => {
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        const kind: WorkReportKind = input.kind ?? 'review-request';
        const version = input.artifactVersion ?? null;
        const replyTo = input.replyTo ?? input.messageId;
        const { event } = await writeReceipt({
            work,
            events,
            kind,
            actor: work.workerBotId ?? null,
            replyTo,
            artifactVersion: version,
            eventId: `review:${work.id}:${input.messageId}`,
            data: {
                messageId: input.messageId,
                ...(kind === 'review-request' ? {} : { kind }),
                ...(input.data ?? {}),
            },
        });
        return event;
    };

    const approve: WorkReviewService['approve'] = async (input) => {
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        requireNotReclaimed(work, events);
        const latest = latestReviewOf(events);
        const version = resolveVersion(input.artifactVersion, latest);
        const replyTo = input.replyTo ?? latest?.eventId ?? null;
        const attempt = work.fencingToken ?? 0;
        const eventId =
            input.eventId ?? `approve:${work.id}:${String(attempt)}:${versionKey(version)}:${replyTo ?? '-'}`;
        return await writeReceipt({
            work,
            events,
            kind: 'review-approved',
            actor: work.ownerBotId ?? null,
            replyTo,
            artifactVersion: version,
            eventId,
            data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
        });
    };

    const reject: WorkReviewService['reject'] = async (input) => {
        const reason = input.reason.trim();
        if (reason === '') throw reviewError('work/reason-required', '打回必须写原因');
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        requireNotReclaimed(work, events);
        const latest = latestReviewOf(events);
        const version = resolveVersion(input.artifactVersion, latest);
        const replyTo = input.replyTo ?? latest?.eventId ?? null;
        const attempt = work.fencingToken ?? 0;
        const eventId =
            input.eventId ??
            `reject:${work.id}:${String(attempt)}:${versionKey(version)}:${replyTo ?? '-'}:${shortHash(reason)}`;
        const result = await writeReceipt({
            work,
            events,
            kind: 'reject',
            actor: work.ownerBotId ?? null,
            replyTo,
            artifactVersion: version,
            eventId,
            data: { reason, artifactVersion: version },
        });
        if (result.created) {
            await notifyOnce('child', result.work, result.event, rejectCommandText(reviewSubjectOf(result.work), result.event, reason));
        }
        return result;
    };

    const authorizeMerge: WorkReviewService['authorizeMerge'] = async (input) => {
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        requireNotReclaimed(work, events);
        const latest = latestReviewOf(events);
        if (latest === undefined) {
            throw reviewError('work/no-review-request', '还没有请审回执（review-request），不能授权合入');
        }
        const version = resolveVersion(input.artifactVersion, latest);
        if (version === null) {
            throw reviewError(
                'work/artifact-version-required',
                '请审回执未带产物版本（artifactVersion），授权合入需显式指定',
            );
        }
        const replyTo = input.replyTo ?? latest.eventId;
        const attempt = work.fencingToken ?? 0;
        const eventId = input.eventId ?? `merge-auth:${work.id}:${String(attempt)}:${versionKey(version)}`;
        const result = await writeReceipt({
            work,
            events,
            kind: 'merge-authorized',
            actor: work.ownerBotId ?? null,
            replyTo,
            artifactVersion: version,
            eventId,
            data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
        });
        if (result.created) {
            await notifyOnce('child', result.work, result.event, mergeAuthorizeText(reviewSubjectOf(result.work), result.event));
        }
        return result;
    };

    const reclaim: WorkReviewService['reclaim'] = async (input) => {
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(work.id);
        const attempt = work.fencingToken ?? 0;
        const version = input.artifactVersion ?? latestArtifactVersionOf(events);
        const eventId = input.eventId ?? `reclaim:${work.id}:${String(attempt)}:${versionKey(version)}`;
        const existing = eventOf(events, eventId);
        if (existing !== undefined) return { event: existing, created: false, work };
        const receipts = receiptsOf(events, attempt);
        if (receipts.length === 0) {
            throw reviewError(
                'work/no-receipt',
                '父回收需要先有 worker 侧回执（review-request / blocked / merged / settled 等）',
            );
        }
        const result = await writeReceipt({
            work,
            events,
            kind: 'reclaimed',
            actor: work.ownerBotId ?? null,
            replyTo: input.replyTo ?? null,
            artifactVersion: version,
            eventId,
            data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
        });
        if (result.created) {
            await notifyOnce('child', result.work, result.event, reclaimText(reviewSubjectOf(result.work), result.event), true);
            await fireConcluded(result.work, 'reclaimed');
        }
        return result;
    };

    const inbox: WorkReviewService['inbox'] = async (input) => {
        const events = await deps.store.listWorkEvents(input.workId);
        const filtered = events.filter((event) => INBOX_KINDS.includes(event.kind));
        const since = input.sinceSeq ?? 0;
        const sliced = filtered.filter((event) => event.seq > since);
        return input.limit === undefined ? sliced : sliced.slice(0, Math.max(0, Math.floor(input.limit)));
    };

    const wait: WorkReviewService['wait'] = async (input) => {
        const sinceSeq = input.sinceSeq ?? 0;
        const deadline = input.timeoutMs === undefined ? undefined : now() + input.timeoutMs;
        for (;;) {
            const events = await inbox({ workId: input.workId, ...(input.sinceSeq === undefined ? {} : { sinceSeq }) });
            if (events.length > 0) {
                return { timedOut: false, events, nextSeq: events.at(-1)?.seq ?? sinceSeq };
            }
            if (input.signal?.aborted === true) return { timedOut: true, events: [], nextSeq: sinceSeq };
            if (deadline !== undefined && now() >= deadline) return { timedOut: true, events: [], nextSeq: sinceSeq };
            await new Promise<void>((resolve) => {
                let done = false;
                const finish = (): void => {
                    if (done) return;
                    done = true;
                    wakers.delete(finish);
                    if (timer !== undefined) clearTimeout(timer);
                    input.signal?.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, POLL_MS);
                wakers.add(finish);
                input.signal?.addEventListener('abort', finish, { once: true });
            });
        }
    };

    const pending: WorkReviewService['pending'] = async (input) => {
        const work = await requireWork(input.workId);
        const events = await deps.store.listWorkEvents(input.workId);
        return buildWorkPending({ workId: input.workId, works: [reviewSubjectOf(work)], events });
    };

    return {
        report,
        recordReviewRequest,
        approve,
        reject,
        authorizeMerge,
        reclaim,
        inbox,
        wait,
        pending,
        events: async (workId) => await deps.store.listWorkEvents(workId),
    };
}
