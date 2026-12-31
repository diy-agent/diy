// workState.ts —— **Work 主状态 × 评审态的读 / 显示口径唯一一处**（2026-12-30，Work #310）。
//
// 用户指出的冲突：`#195` 同时显示「已放弃」和「open」—— 把**评审态**（review_state=abandoned）
// 当成了 Work 的**生命周期态**。两者不是一回事：
//   · 生命周期态（主状态）：已归档 / 待验收 / 执行中 / 进行中 / 未开工 …（按事实**派生**，不落列）；
//   · 评审态（次要素）：未请审 / 待审 / 已通过 / 已打回 / 已合入 / **评审未结论**（abandoned）——
//     abandoned 只是「评审没收口就结束」，**不是** Work 已放弃 / 已归档。
//
// 谁用：导航蜂窝（nav/projects.tsx）与工作视图（BotSideColumn / BotCard）共用这一份，
// 不要再各写一套「待验收 / 待审 / 已归档」判据。

import type { WorkReviewState } from '@diy-agent/chat-transport-rpc';

import { botStateOf, type BotState } from './botState';

/** Work 主状态 = 已归档（closed）或蜂窝的 BotState（含 awaiting=待验收 / reviewing=待审） */
export type WorkMainState = 'archived' | BotState;

/** Work 主状态文案（卡片徽标 / 导航 hover 共用） */
export const WORK_MAIN_STATE_LABEL: Record<WorkMainState, string> = {
    archived: '已归档',
    error: '异常',
    asking: '待答',
    running: '执行中',
    awaiting: '待验收',
    reviewing: '待审',
    paused: '进行中',
    unstarted: '未开工',
};

/** 主状态文字色（design.md 四档状态色：emerald / sky / amber / destructive） */
export const WORK_MAIN_STATE_TONE: Record<WorkMainState, string> = {
    archived: 'text-muted-foreground',
    error: 'text-destructive',
    asking: 'text-sky-500',
    running: 'text-emerald-500',
    awaiting: 'text-amber-500',
    reviewing: 'text-sky-500',
    paused: 'text-muted-foreground',
    unstarted: 'text-muted-foreground',
};

/** Work 评审态六档文案（abandoned = 评审收口未结论，不是 Work 已放弃） */
export const WORK_REVIEW_STATE_LABEL: Record<WorkReviewState, string> = {
    not_requested: '未请审',
    pending: '待审',
    approved: '已通过',
    rejected: '已打回',
    merged: '已合入',
    abandoned: '评审未结论',
};

/** 评审态墨色（次要素：待审 sky、通过 / 合入 emerald、打回 destructive，其余 muted） */
export const WORK_REVIEW_STATE_TONE: Record<WorkReviewState, string> = {
    not_requested: 'text-muted-foreground',
    pending: 'text-sky-500',
    approved: 'text-emerald-500',
    rejected: 'text-destructive',
    merged: 'text-emerald-500',
    abandoned: 'text-muted-foreground',
};

/** Work 行里带的评审态（works 投影字段；缺键 / 不认识的值按 not_requested） */
export function workReviewStateOf(work: unknown): WorkReviewState {
    const value = (work as Record<string, unknown> | null | undefined)?.['reviewState'];
    return typeof value === 'string' && value in WORK_REVIEW_STATE_LABEL
        ? (value as WorkReviewState)
        : 'not_requested';
}

/** WorkItem 是否全部收口（有条目且全部 done/closed）→ 待验收 */
export function workItemsAwaitingAccept(rows: readonly { status?: string }[]): boolean {
    return rows.length > 0 && rows.every((row) => row.status === 'done' || row.status === 'closed');
}

export interface WorkStateFacts {
    /** Work 生命周期 status（closed = 已归档） */
    status?: string;
    reviewState?: string;
    /** WorkItem 总数 / 未 done-closed 的条数（undefined = 还没加载出来） */
    itemsTotal?: number;
    itemsOpen?: number;
    /** 执行者会话活动（服务端按 Work 投影） */
    activity?: { broken?: boolean; pendingAsks?: number; running?: boolean };
    /** 已开工（有执行者 / 租约） */
    started?: boolean;
}

/**
 * Work 主状态推导（唯一一份）：
 *   closed → archived；否则按共享 botStateOf 顺序：
 *   error > asking > running > awaiting（待验收）> reviewing（待审）> paused（进行中）> unstarted。
 */
export function workMainStateOf(facts: WorkStateFacts): WorkMainState {
    if (facts.status === 'closed') return 'archived';
    const awaitingAccept = facts.itemsTotal !== undefined && facts.itemsTotal > 0 && facts.itemsOpen === 0;
    const reviewPending = facts.reviewState === 'pending';
    return botStateOf({
        ...(facts.activity?.broken === undefined ? {} : { broken: facts.activity.broken }),
        ...(facts.activity?.pendingAsks === undefined ? {} : { pendingAsks: facts.activity.pendingAsks }),
        ...(facts.activity?.running === undefined ? {} : { running: facts.activity.running }),
        ...(awaitingAccept ? { awaitingAccept: true } : {}),
        ...(reviewPending ? { reviewPending: true } : {}),
        ...(facts.started === undefined ? {} : { started: facts.started }),
    });
}
