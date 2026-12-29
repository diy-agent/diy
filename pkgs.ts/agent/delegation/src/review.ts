// review.ts —— P0-4 可审回执闭环的纯规则（词表 + 去重键 + 版本规则 + 通知文案）。
//
// 边界：
//   · 这里只有纯函数 / 常量，不碰 store、不碰 subagent；
//   · `revision` = 委派记录并发版本（store 里的 CAS 字段），`artifactVersion` = 实际复核的产物版本 ——
//     两者不是一回事，本文件只用 artifactVersion；
//   · 文案只陈述事实（复核结果 / 指令），**不替人做验收决定**（父复核 / 父回收 ≠ 人工验收）。
import type { DelegationEventRow, DelegationReviewState, DelegationRow } from './store.js';

/** 子 → 父回执种类（父 inbox 读得到） */
export type DelegationReceiptKind = 'review-request' | 'blocked' | 'settled' | 'failed' | 'stopped' | 'merged';

/** 子侧主动回报允许的种类（settled / failed / stopped 由生命周期派生，不许子自报） */
export type DelegationReportKind = 'review-request' | 'blocked' | 'merged';

/** 父 → 子决策 / 指令种类 */
export type DelegationDecisionKind = 'review-approved' | 'reject' | 'merge-authorized' | 'reclaimed';

export const DELEGATION_REPORT_KINDS: readonly DelegationReportKind[] = ['review-request', 'blocked', 'merged'];

export const DELEGATION_RECEIPT_KINDS: readonly DelegationReceiptKind[] = [
    'review-request',
    'blocked',
    'settled',
    'failed',
    'stopped',
    'merged',
];

export const DELEGATION_DECISION_KINDS: readonly DelegationDecisionKind[] = [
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
const TERMINAL_REVIEW_STATES: ReadonlySet<DelegationReviewState> = new Set(['merged', 'abandoned']);

/**
 * 评审态转移（纯函数）：给当前评审态 + 新写的事件种类，算出下一个评审态。
 *
 *   · review-request → pending（子交可审版本）
 *   · review-approved → approved（父复核通过）
 *   · reject → rejected（父打回；子返工后重新请审会再回 pending）
 *   · merged → merged（子回报按授权合入；终态）
 *   · reclaimed → 还没结论（not_requested / pending）就记 abandoned；已有 approved / rejected 等保留（回收只是收口）
 *   · 其它（blocked / settled / failed / stopped / merge-authorized）不改评审态
 *
 * `sealed = true`（该委派当前 attempt 已有 reclaimed 事件）：回收后迟到的事件只落审计，不再改评审态。
 */
export function reviewStateTransition(input: {
    current: DelegationReviewState;
    kind: string;
    sealed?: boolean;
}): DelegationReviewState {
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
 * 从事件投影当前 attempt 的评审态（纯函数；只给「有事件可推」的行用）。
 *
 * 规则与 reviewStateTransition 同源：按 seq 正序喂；merged / abandoned 终态短路；
 * 遇到 reclaimed 后封口（之后的迟到事件不改评审态）。
 */
export function projectReviewState(events: readonly DelegationEventRow[], attempt: number): DelegationReviewState {
    const relevant = events
        .filter((event) => event.attempt === attempt)
        .slice()
        .sort((a, b) => a.seq - b.seq);
    let state: DelegationReviewState = 'not_requested';
    let sealed = false;
    for (const event of relevant) {
        state = reviewStateTransition({ current: state, kind: event.kind, sealed });
        if (TERMINAL_REVIEW_STATES.has(state)) break;
        if (event.kind === 'reclaimed') sealed = true;
    }
    return state;
}

/** 最新一条请审回执（按 seq 取最大；没有 = undefined） */
export function latestReviewOf(events: readonly DelegationEventRow[]): DelegationEventRow | undefined {
    let latest: DelegationEventRow | undefined;
    for (const event of events) {
        if (event.kind !== 'review-request') continue;
        if (latest === undefined || event.seq > latest.seq) latest = event;
    }
    return latest;
}

/** 该委派已知的最新产物版本（各事件 artifactVersion 的最大值；没有 = null） */
export function latestArtifactVersionOf(events: readonly DelegationEventRow[]): number | null {
    let version: number | null = null;
    for (const event of events) {
        if (event.artifactVersion === null || event.artifactVersion === undefined) continue;
        if (version === null || event.artifactVersion > version) version = event.artifactVersion;
    }
    return version;
}

/** 该 attempt 是否已被父回收（回收后委派收口：不再接受新指令） */
export function reclaimedOf(events: readonly DelegationEventRow[], attempt: number): DelegationEventRow | undefined {
    return events.find((event) => event.kind === 'reclaimed' && event.attempt === attempt);
}

/** 该委派该 attempt 的子侧回执（父回收的前提：至少有一条回执） */
export function receiptsOf(events: readonly DelegationEventRow[], attempt: number): DelegationEventRow[] {
    return events.filter(
        (event) => event.attempt === attempt && (DELEGATION_RECEIPT_KINDS as readonly string[]).includes(event.kind),
    );
}

/** 按 eventId 找已落的事件（幂等 / 继承版本用） */
export function eventOf(events: readonly DelegationEventRow[], eventId: string): DelegationEventRow | undefined {
    return events.find((event) => event.eventId === eventId);
}

export const versionKey = (version: number | null): string => (version === null ? '-' : `v${String(version)}`);

/** 回执通知文案（落父房间 quiet 系统条目；口径：只陈述事实，不替人验收） */
export function receiptTextOf(row: DelegationRow, event: DelegationEventRow): string {
    const label = RECEIPT_LABEL[event.kind] ?? event.kind;
    return (
        `【委派回执】子任务 ${row.childTaskId ?? '(未建)'}（委派 ${row.id}，第 ${String(row.attempt)} 次尝试` +
        `${versionTag(event.artifactVersion)}）${label}。` +
        '请父复核（不会自动改父WorkItem状态；答复走 delegation.approve / reject / authorizeMerge / reclaim）。'
    );
}

/** 打回指令文案（落子房间 quiet 系统条目） */
export function rejectCommandText(row: DelegationRow, event: DelegationEventRow, reason: string): string {
    // 2026-12-26（第三轮实验 F3）：reason 已带句末标点（。 / . / !）时不再补一个（否则出现「。。」）
    const trimmed = reason.trim();
    const reasonText = /[。.!?！？）」]$/.test(trimmed) ? trimmed : `${trimmed}。`;
    return (
        `【父复核 · 打回】委派 ${row.id} 第 ${String(row.attempt)} 次尝试${versionTag(event.artifactVersion)} 未通过复核：` +
        `${reasonText}请按原因修改后重新请审（post_message to:'parent' 带 artifactVersion，或用 delegation.report）。` +
        '这是父 bot 的复核记录，不代表人工验收结论。'
    );
}

/** 授权合入指令文案（落子房间 quiet 系统条目） */
export function mergeAuthorizeText(row: DelegationRow, event: DelegationEventRow): string {
    return (
        `【父复核 · 授权合入】委派 ${row.id} 第 ${String(row.attempt)} 次尝试${versionTag(event.artifactVersion)} 已获合入授权` +
        `（指令事件 ${event.eventId}）。合入后请回执：delegation.report kind=merged（或用 post_message kind=merged）` +
        `并带 replyTo=${event.eventId} / artifactVersion${event.artifactVersion === null ? '' : `=${String(event.artifactVersion)}`}。` +
        '若 repo 侧检查 / 权限未过，请回报 blocked，不要强行合入。'
    );
}

/** 回收通知文案（落子房间 quiet 系统条目） */
export function reclaimText(row: DelegationRow, event: DelegationEventRow): string {
    return (
        `【父回收】委派 ${row.id} 第 ${String(row.attempt)} 次尝试${versionTag(event.artifactVersion)} 已由父任务回收` +
        `（回执事件 ${event.eventId}），本委派收口、无需再回报。` +
        '父回收是父 bot 的交接记录，不等于人工验收 / 父批已收。'
    );
}
