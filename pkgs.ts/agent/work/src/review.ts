// review.ts —— Work 评审 / 回执的纯规则（词表 + 状态转移 + 版本规则 + 通知文案 + 待办投影）。
//
// 2026-12-30 Work #281：原 `@diy-agent/delegation` 的纯规则搬进 `@diy-agent/work`。
// 没有「委派」这回事 —— 评审就是 Work 的一个状态：worker 交版本（review-request）→ 父 bot 复核
// （approve / reject / authorizeMerge / reclaim）→ merged / abandoned。当前评审态落 `work_works.review_state`，
// 事实历史落 `work_events`（append-only）。
//
// 边界：
//   · 这里只有纯函数 / 常量，不碰 store、不碰 subagent；
//   · `revision` = Work 行的并发版本；`artifactVersion` = 实际复核的产物版本 —— 两者不是一回事；
//   · 文案只陈述事实（复核结果 / 指令），**不替人做验收决定**（父复核 / 父回收 ≠ 人工验收）。

import type { WorkEventRecord, WorkReviewState } from './workEvents.js';

/** worker → 父的回执种类（父 inbox 读得到） */
export type WorkReceiptKind = 'review-request' | 'blocked' | 'settled' | 'failed' | 'stopped' | 'merged';

/** worker 主动回报允许的种类（settled / failed / stopped 由生命周期派生，不许 worker 自报） */
export type WorkReportKind = 'review-request' | 'blocked' | 'merged';

/** 父 → worker 的决策 / 指令种类 */
export type WorkDecisionKind = 'review-approved' | 'reject' | 'merge-authorized' | 'reclaimed';

export const WORK_REPORT_KINDS: readonly WorkReportKind[] = ['review-request', 'blocked', 'merged'];

export const WORK_RECEIPT_KINDS: readonly WorkReceiptKind[] = [
    'review-request',
    'blocked',
    'settled',
    'failed',
    'stopped',
    'merged',
];

export const WORK_DECISION_KINDS: readonly WorkDecisionKind[] = [
    'review-approved',
    'reject',
    'merge-authorized',
    'reclaimed',
];

const RECEIPT_LABEL: Readonly<Record<string, string>> = {
    'review-request': '交可审版本（请父复核）',
    blocked: '报告阻塞（需父做决定）',
    settled: '已结算',
    failed: '失败',
    stopped: '已停止',
    merged: '已按授权合入',
};

const versionTag = (version: number | null): string => (version === null ? '' : `，产物版本 v${String(version)}`);

/** 稳定的短哈希（去重键里带原因文本时用；FNV-1a 32 位，纯函数、无依赖） */
export function shortHash(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

/** 评审态终态：merged（已合入）/ abandoned（评审没收口就结束）—— 后续迟到事件不再改评审态 */
const TERMINAL_REVIEW_STATES: ReadonlySet<WorkReviewState> = new Set(['merged', 'abandoned']);

/**
 * 评审态转移（纯函数）：给当前评审态 + 新写的事件种类，算出下一个评审态。
 *
 *   · review-request → pending（worker 交可审版本）
 *   · review-approved → approved（父复核通过）
 *   · reject → rejected（父打回；worker 返工后重新请审会再回 pending）
 *   · merged → merged（worker 回报按授权合入；终态）
 *   · reclaimed → 还没结论（not_requested / pending）就记 abandoned；已有 approved / rejected 等保留（回收只是收口）
 *   · 其它（blocked / settled / failed / stopped / merge-authorized）不改评审态
 *
 * `sealed = true`（该 attempt 已有 reclaimed 事件）：回收后迟到的事件只落审计，不再改评审态。
 */
export function reviewStateTransition(input: {
    current: WorkReviewState;
    kind: string;
    sealed?: boolean;
}): WorkReviewState {
    const { current, kind } = input;
    if (TERMINAL_REVIEW_STATES.has(current)) return current;
    if (input.sealed === true) return current;
    switch (kind) {
        case 'review-request':
            return 'pending';
        case 'review-approved':
            return 'approved';
        case 'reject':
            return 'rejected';
        case 'merged':
            return 'merged';
        case 'reclaimed':
            return current === 'not_requested' || current === 'pending' ? 'abandoned' : current;
        default:
            return current;
    }
}

/**
 * 从事件投影某个 attempt 的评审态（纯函数；只给「有事件可推」的行用）。
 * 规则与 reviewStateTransition 同源：按 seq 正序喂；merged / abandoned 终态短路；
 * 遇到 reclaimed 后封口（之后的迟到事件不改评审态）。
 */
export function projectReviewState(events: readonly WorkEventRecord[], attempt: number): WorkReviewState {
    const relevant = events
        .filter((event) => event.attempt === attempt)
        .slice()
        .sort((a, b) => a.seq - b.seq);
    let state: WorkReviewState = 'not_requested';
    let sealed = false;
    for (const event of relevant) {
        state = reviewStateTransition({ current: state, kind: event.kind, sealed });
        if (TERMINAL_REVIEW_STATES.has(state)) break;
        if (event.kind === 'reclaimed') sealed = true;
    }
    return state;
}

/** 最新一条请审回执（按 seq 取最大；没有 = undefined） */
export function latestReviewOf(events: readonly WorkEventRecord[]): WorkEventRecord | undefined {
    let latest: WorkEventRecord | undefined;
    for (const event of events) {
        if (event.kind !== 'review-request') continue;
        if (latest === undefined || event.seq > latest.seq) latest = event;
    }
    return latest;
}

/** 该 Work 已知的最新产物版本（各事件 artifactVersion 的最大值；没有 = null） */
export function latestArtifactVersionOf(events: readonly WorkEventRecord[]): number | null {
    let version: number | null = null;
    for (const event of events) {
        if (event.artifactVersion === null || event.artifactVersion === undefined) continue;
        if (version === null || event.artifactVersion > version) version = event.artifactVersion;
    }
    return version;
}

/** 该 attempt 是否已被父回收（回收后不再接受新指令） */
export function reclaimedOf(events: readonly WorkEventRecord[], attempt: number): WorkEventRecord | undefined {
    return events.find((event) => event.kind === 'reclaimed' && event.attempt === attempt);
}

/** 该 attempt 的 worker 侧回执（父回收的前提：至少有一条回执） */
export function receiptsOf(events: readonly WorkEventRecord[], attempt: number): WorkEventRecord[] {
    return events.filter(
        (event) => event.attempt === attempt && (WORK_RECEIPT_KINDS as readonly string[]).includes(event.kind),
    );
}

/** 按 eventId 找已落的事件（幂等 / 继承版本用） */
export function eventOf(events: readonly WorkEventRecord[], eventId: string): WorkEventRecord | undefined {
    return events.find((event) => event.eventId === eventId);
}

export const versionKey = (version: number | null): string => (version === null ? '-' : `v${String(version)}`);

/** 评审 / 通知需要的最小 Work 视图（WorkRecord 结构满足） */
export interface WorkReviewSubject {
    workId: string;
    workerBotId: string | null;
    workerSessionId: string | null;
    attempt: number;
    reviewState: WorkReviewState;
    requestId: string | null;
    createdAt: number;
    updatedAt: number;
}

/** 回执通知文案（落父房间 quiet 系统条目；口径：只陈述事实，不替人验收） */
export function receiptTextOf(work: WorkReviewSubject, event: WorkEventRecord): string {
    const label = RECEIPT_LABEL[event.kind] ?? event.kind;
    return (
        `【Work 回执】Work ${work.workId} 的执行者 ${work.workerSessionId ?? '(无会话)'}` +
        `（第 ${String(work.attempt)} 次执行${versionTag(event.artifactVersion)}）${label}。` +
        '请父复核（不会自动改 WorkItem 状态；答复走 works.reviewApprove / reviewReject / reviewAuthorizeMerge / reviewReclaim）。'
    );
}

/** 打回指令文案（落 worker 房间） */
export function rejectCommandText(work: WorkReviewSubject, event: WorkEventRecord, reason: string): string {
    const trimmed = reason.trim();
    const reasonText = /[。.!?！？）」]$/.test(trimmed) ? trimmed : `${trimmed}。`;
    return (
        `【父复核 · 打回】Work ${work.workId} 第 ${String(work.attempt)} 次执行${versionTag(event.artifactVersion)} 未通过复核：` +
        `${reasonText}请按原因修改后重新请审（post_message to:'parent' 带 artifactVersion，或用 works.reviewReport）。` +
        '这是父 bot 的复核记录，不代表人工验收结论。'
    );
}

/** 授权合入指令文案（落 worker 房间） */
export function mergeAuthorizeText(work: WorkReviewSubject, event: WorkEventRecord): string {
    return (
        `【父复核 · 授权合入】Work ${work.workId} 第 ${String(work.attempt)} 次执行${versionTag(event.artifactVersion)} 已获合入授权` +
        `（指令事件 ${event.eventId ?? '-'}）。合入后请回执：works.reviewReport kind=merged（或用 post_message kind=merged）` +
        `并带 replyTo=${event.eventId ?? '-'} / artifactVersion${event.artifactVersion === null ? '' : `=${String(event.artifactVersion)}`}。` +
        '若 repo 侧检查 / 权限未过，请回报 blocked，不要强行合入。'
    );
}

/** 回收通知文案（落 worker 房间） */
export function reclaimText(work: WorkReviewSubject, event: WorkEventRecord): string {
    return (
        `【父回收】Work ${work.workId} 第 ${String(work.attempt)} 次执行${versionTag(event.artifactVersion)} 已由父任务回收` +
        `（回执事件 ${event.eventId ?? '-'}），本次执行收口、无需再回报。` +
        '父回收是父 bot 的交接记录，不等于人工验收 / 父批已收。'
    );
}

// ── 父任务「待办评审」聚合视图（纯函数）──────────────────────────────────

export type WorkNextAction = 'approve' | 'reject' | 'authorizeMerge' | 'reclaim';

const DECISION_KINDS: ReadonlySet<string> = new Set(WORK_DECISION_KINDS);
const RECEIPT_KINDS: ReadonlySet<string> = new Set(WORK_RECEIPT_KINDS);

export interface WorkPendingItem {
    work: WorkReviewSubject;
    latestReceipt: WorkEventRecord | null;
    pendingEvents: WorkEventRecord[];
    nextActions: WorkNextAction[];
    nextActionText: string;
    artifactVersion: number | null;
}

export interface WorkPendingView {
    workId: string;
    items: WorkPendingItem[];
    events: WorkEventRecord[];
    cursor: number;
}

export function pendingItemOf(work: WorkReviewSubject, allEvents: readonly WorkEventRecord[]): WorkPendingItem {
    const events = allEvents
        .filter((event) => event.workId === work.workId && event.attempt === work.attempt)
        .slice()
        .sort((a, b) => a.seq - b.seq);
    const receipts = events.filter((event) => RECEIPT_KINDS.has(event.kind));
    const latestReceipt = receipts.at(-1) ?? null;
    const lastDecisionSeq = events
        .filter((event) => DECISION_KINDS.has(event.kind))
        .map((event) => event.seq)
        .reduce((max, seq) => Math.max(max, seq), 0);
    const pendingEvents = receipts.filter((event) => event.seq > lastDecisionSeq);
    const version = latestArtifactVersionOf(events);
    const reclaimed = events.some((event) => event.kind === 'reclaimed');

    let nextActions: WorkNextAction[] = [];
    let nextActionText = '';

    if (reclaimed) {
        nextActionText = '已由父任务回收，本次执行收口，无需动作。';
    } else if (latestReceipt === null) {
        nextActionText = '执行者尚未回报，继续等 worker 请审 / 阻塞 / 结算回执。';
    } else if (latestReceipt.kind === 'review-request') {
        const receiptVersion = latestReceipt.artifactVersion;
        const after = events
            .filter((event) => event.seq > latestReceipt.seq)
            .slice()
            .sort((a, b) => a.seq - b.seq);
        const lastDecision = after.filter((event) => DECISION_KINDS.has(event.kind)).at(-1);
        const vtag = receiptVersion === null ? '' : ` v${String(receiptVersion)}`;
        if (lastDecision === undefined) {
            nextActions = ['approve', 'reject', 'authorizeMerge'];
            nextActionText = `worker 提交${vtag} 请审，可 approve / reject / authorizeMerge。`;
        } else if (lastDecision.kind === 'merge-authorized') {
            nextActions = [];
            nextActionText = `已授权合入${vtag}，等 worker 回执 merged。`;
        } else if (lastDecision.kind === 'review-approved' && lastDecision.artifactVersion === receiptVersion) {
            nextActions = ['authorizeMerge', 'reject'];
            nextActionText = `已复核通过${vtag}，可 authorizeMerge 授权合入，或 reject 打回。`;
        } else if (lastDecision.kind === 'reject') {
            nextActions = [];
            const decisionData = lastDecision.data;
            const rejectReason =
                decisionData !== null && typeof decisionData['reason'] === 'string'
                    ? decisionData['reason'].trim()
                    : '';
            nextActionText =
                `已打回${vtag}，等 worker 返工后重新请审（提交新版本会刷新此处）。` +
                (rejectReason === '' ? '' : `打回原因：${rejectReason}`);
        } else {
            nextActions = ['approve', 'reject', 'authorizeMerge'];
            nextActionText = `worker 提交${vtag} 请审，可 approve / reject / authorizeMerge。`;
        }
    } else if (latestReceipt.kind === 'blocked') {
        nextActions = ['reject', 'reclaim'];
        nextActionText = 'worker 报告阻塞：给原因 reject 打回，或 reclaim 回收。';
    } else if (latestReceipt.kind === 'merged') {
        nextActions = ['reclaim'];
        nextActionText = `worker 已按授权合入${version === null ? '' : ` v${String(version)}`}，核对后可 reclaim 回收。`;
    } else {
        nextActions = ['reclaim'];
        nextActionText = `worker 已结算（${latestReceipt.kind}），可 reclaim 回收。`;
    }

    return {
        work,
        latestReceipt,
        pendingEvents,
        nextActions,
        nextActionText,
        artifactVersion: version,
    };
}

export function buildWorkPending(input: {
    workId: string;
    works: readonly WorkReviewSubject[];
    events: readonly WorkEventRecord[];
}): WorkPendingView {
    const works = input.works
        .filter((work) => work.workId === input.workId)
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt);
    const items = works.map((work) => pendingItemOf(work, input.events));
    const cursor = input.events.reduce((max, event) => Math.max(max, event.seq), 0);
    return {
        workId: input.workId,
        items,
        events: input.events
            .filter((event) => RECEIPT_KINDS.has(event.kind))
            .slice()
            .sort((a, b) => a.seq - b.seq),
        cursor,
    };
}
