// pending.ts —— 父任务委派「待办读口」的纯聚合：一次看全（委派 + 最新回执 + 下一步动作提示）。
//
// 与 list / inbox / events 的关系：那三个是原始读口（不删），这里只是给父的便利视图 ——
// 把「哪条委派需要我做什么」直接算出来，省得父翻三个口自己拼（lab 实测父 24 次 run_code 大半在拼这个）。
// 事件仍是唯一真源：这里全部由 events + row 纯推导，不落库、不改状态。
import type { DelegationEventRow, DelegationRow } from './store.js';
import { latestArtifactVersionOf } from './review.js';

/** 父可下达的下一步动作（与 delegation RPC 的决策动作同名） */
export type DelegationNextAction = 'approve' | 'reject' | 'authorizeMerge' | 'reclaim';

const DECISION_KINDS: ReadonlySet<string> = new Set([
    'review-approved',
    'reject',
    'merge-authorized',
    'reclaimed',
]);
const RECEIPT_KINDS: ReadonlySet<string> = new Set([
    'review-request',
    'blocked',
    'settled',
    'failed',
    'stopped',
    'merged',
]);

export interface DelegationPendingItem {
    delegation: DelegationRow;
    /** 当前 attempt 的最后一条子侧回执（父待看的）；没有 = null */
    latestReceipt: DelegationEventRow | null;
    /** 最后一条父指令之后的子侧回执（按 seq 正序；新消息） */
    pendingEvents: DelegationEventRow[];
    /** 合法下一步动作（空 = 无需动作 / 已收口） */
    nextActions: DelegationNextAction[];
    /** 一句话提示（给父直接读；不替父做决定） */
    nextActionText: string;
    /** 当前可复核 / 可回收的产物版本（最新事件里的最大 artifactVersion） */
    artifactVersion: number | null;
}

export interface DelegationPendingView {
    parentTaskId: string;
    items: DelegationPendingItem[];
    /** 所有待处理回执（子侧回执，按 seq 正序） */
    events: DelegationEventRow[];
    /** 已读游标：本视图里最大 seq（传给 delegation.wait / inbox 的 sinceSeq） */
    cursor: number;
}

/** 单条委派的待办投影（纯函数） */
export function pendingItemOf(
    row: DelegationRow,
    allEvents: readonly DelegationEventRow[],
): DelegationPendingItem {
    const events = allEvents
        .filter((event) => event.delegationId === row.id && event.attempt === row.attempt)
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

    let nextActions: DelegationNextAction[] = [];
    let nextActionText = '';

    if (reclaimed) {
        nextActionText = '已由父任务回收，本 attempt 收口，无需动作。';
    } else if (latestReceipt === null) {
        nextActionText = '子任务尚未回报，继续等子侧请审 / 阻塞 / 结算回执。';
    } else if (latestReceipt.kind === 'review-request') {
        const receiptVersion = latestReceipt.artifactVersion;
        const after = events
            .filter((event) => event.seq > latestReceipt.seq)
            .slice()
            .sort((a, b) => a.seq - b.seq);
        // 2026-12-26（第二轮实验 F2）：按**最新一条决策**算，不按「曾经有过 approve」算 ——
        // 先 approve 后又 reject 的，最后动作是 reject → 该等子返工（不是再让父 approve 同一版）。
        const lastDecision = after.filter((event) => DECISION_KINDS.has(event.kind)).at(-1);
        const vtag = receiptVersion === null ? '' : ` v${String(receiptVersion)}`;
        if (lastDecision === undefined) {
            nextActions = ['approve', 'reject', 'authorizeMerge'];
            nextActionText = `子提交${vtag} 请审，可 approve / reject / authorizeMerge。`;
        } else if (lastDecision.kind === 'merge-authorized') {
            nextActions = [];
            nextActionText = `已授权合入${vtag}，等子回执 merged。`;
        } else if (lastDecision.kind === 'review-approved' && lastDecision.artifactVersion === receiptVersion) {
            nextActions = ['authorizeMerge', 'reject'];
            nextActionText = `已复核通过${vtag}，可 authorizeMerge 授权合入，或 reject 打回。`;
        } else if (lastDecision.kind === 'reject') {
            // 已打回、等子按 reason 返工后重新请审（同一版本不重复给动作，防对同一 v1 重复发指令）
            nextActions = [];
            // 2026-12-26（第三轮实验 F6）：把打回原因带上一行（父回顾时不用再翻 events）
            const decisionData = lastDecision.data;
            const rejectReason =
                decisionData !== null && typeof decisionData['reason'] === 'string'
                    ? decisionData['reason'].trim()
                    : '';
            nextActionText =
                `已打回${vtag}，等子返工后重新请审（子提交新版本会刷新此处）。` +
                (rejectReason === '' ? '' : `打回原因：${rejectReason}`);
        } else {
            // review-approved 但版本对不上（旧版审核）→ 回默认建议
            nextActions = ['approve', 'reject', 'authorizeMerge'];
            nextActionText = `子提交${vtag} 请审，可 approve / reject / authorizeMerge。`;
        }
    } else if (latestReceipt.kind === 'blocked') {
        nextActions = ['reject', 'reclaim'];
        nextActionText = '子报告阻塞：给原因 reject 打回，或 reclaim 回收。';
    } else if (latestReceipt.kind === 'merged') {
        nextActions = ['reclaim'];
        nextActionText = `子已按授权合入${version === null ? '' : ` v${String(version)}`}，核对后可 reclaim 回收。`;
    } else {
        // settled / failed / stopped：结算回执，等父回收
        nextActions = ['reclaim'];
        nextActionText = `子已结算（${latestReceipt.kind}），可 reclaim 回收。`;
    }

    return {
        delegation: row,
        latestReceipt,
        pendingEvents,
        nextActions,
        nextActionText,
        artifactVersion: version,
    };
}

/** 父任务的全部委派待办视图（纯函数） */
export function buildDelegationPending(input: {
    parentTaskId: string;
    rows: readonly DelegationRow[];
    events: readonly DelegationEventRow[];
}): DelegationPendingView {
    const rows = input.rows
        .filter((row) => row.parentTaskId === input.parentTaskId)
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt);
    const items = rows.map((row) => pendingItemOf(row, input.events));
    const cursor = input.events.reduce((max, event) => Math.max(max, event.seq), 0);
    return {
        parentTaskId: input.parentTaskId,
        items,
        events: input.events
            .filter((event) => RECEIPT_KINDS.has(event.kind))
            .slice()
            .sort((a, b) => a.seq - b.seq),
        cursor,
    };
}
