// workState.ts —— **Work 状态的读 / 显示口径唯一一处**（2026-12-30 Work #310；2027-01-01 #347 u1 方向 A：
// 「单一主状态枚举」→「事实 + 多标签」）。
//
// 为什么改（用户 2027-01-01 裁）：
//   · 旧 `workMainStateOf` / `botStateOf` 把多个**独立维度**压成一个枚举 ——
//     reviewing（待审）被 awaiting 盖住；started 口径在 BotSideColumn（有执行者）与蜂窝
//     cellStateOf（有租约）两处打架（#2/#3 蜂窝「未开工」、卡片「进行中」）。
//   · 现在：**事实 → 独立标签**（`workTagsOf(facts)`）：
//       已归档(closed) / 异常(broken) / 待答(pendingAsks>0) / 执行中(running) /
//       待验收(WorkItem 全 done/closed) / 待审(review_state=pending) / 已搁置(intent=parked) /
//       已开工 / 未开工。
//     各自独立、互不吞并（待审永远是独立标签，不再被待验收盖住）。
//   · 视觉选色（蜂窝一格只画一个色点 / 一个 hover）另用 `workVisualStateOf(tags)`：取第一优先，
//     **只是视觉选色，不改语义**；hover / 卡片仍把全部成立标签给全。
//   · **已开工口径统一在这里**（`workStartedOf`）：有执行者（worker_bot_id ?? owner_bot_id）
//     ∨ 有 WorkItem ∨ 有活动（lastActivityAt / updatedAt 等）—— 三样全没有才是未开工。
//     蜂窝 / 工作卡两个调用方都走它（cellStateOf 不再拿租约判开工）。
//
// 评审态六档（未请审 / 待审 / 已通过 / 已打回 / 已合入 / 评审未结论）仍由 WORK_REVIEW_STATE_* 出；
// abandoned = 评审收口未结论，**不是** Work 已放弃 / 已归档。

import type { WorkReviewState } from '@diy-agent/chat-transport-rpc';

import { botVisualStateOf, type BotState } from './botState';

/** 一条成立的 Work 标签（事实；独立维度，不排序、不互吞） */
export type WorkTag =
    | 'archived'
    | 'error'
    | 'asking'
    | 'running'
    | 'awaiting'
    | 'reviewing'
    | 'parked'
    | 'started'
    | 'unstarted';

/** 标签文案（卡片徽标 / 导航 hover 共用） */
export const WORK_TAG_LABEL: Record<WorkTag, string> = {
    archived: '已归档',
    error: '异常',
    asking: '待答',
    running: '执行中',
    awaiting: '待验收',
    reviewing: '待审',
    parked: '已搁置',
    started: '已开工',
    unstarted: '未开工',
};

/** 标签文字色（design.md 四档状态色：emerald / sky / amber / destructive；其余 muted） */
export const WORK_TAG_TONE: Record<WorkTag, string> = {
    archived: 'text-muted-foreground',
    error: 'text-destructive',
    asking: 'text-sky-500',
    running: 'text-emerald-500',
    awaiting: 'text-amber-500',
    reviewing: 'text-sky-500',
    parked: 'text-muted-foreground',
    started: 'text-muted-foreground',
    unstarted: 'text-muted-foreground',
};

/** 标签展示 / 视觉选色顺序（只用于排序，不吞语义）：归档 > 异常 > 待答 > 执行中 > 待验收 > 待审 > 已搁置 > 已开工 > 未开工 */
export const WORK_TAG_PRIORITY: readonly WorkTag[] = [
    'archived',
    'error',
    'asking',
    'running',
    'awaiting',
    'reviewing',
    'parked',
    'started',
    'unstarted',
];

/** 按展示顺序给标签排序（稳定；不认识的忽略） */
export function sortWorkTags(tags: readonly WorkTag[]): WorkTag[] {
    return WORK_TAG_PRIORITY.filter((tag) => tags.includes(tag));
}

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

/** Work 行里带的意图（#347 u1：works 投影字段；缺键 / 不认识按 active） */
export function workIntentOf(work: unknown): 'active' | 'parked' {
    const value = (work as Record<string, unknown> | null | undefined)?.['intent'];
    return value === 'parked' ? 'parked' : 'active';
}

/** WorkItem 是否全部收口（有条目且全部 done/closed）→ 待验收 */
export function workItemsAwaitingAccept(rows: readonly { status?: string }[]): boolean {
    return rows.length > 0 && rows.every((row) => row.status === 'done' || row.status === 'closed');
}

/** 已开工判定的输入事实 */
export interface WorkStartedFacts {
    /** 有执行者（worker_bot_id ?? owner_bot_id 非空） */
    hasExecutor?: boolean;
    /** WorkItem 总数（> 0 即「有 WorkItem」） */
    itemsTotal?: number;
    /** 有 WorkItem（不知道总数时的显式事实） */
    hasItems?: boolean;
    /** 有活动（显式事实） */
    hasActivity?: boolean;
    /** 最后活动时刻（> 0 即有活动） */
    lastActivityAt?: number;
    /** Work 行最后更新时间（> 0 即有活动） */
    updatedAt?: number;
    /** 显式事实（老调用方兼容） */
    started?: boolean;
}

/**
 * 已开工判据（**唯一一处**）：有执行者 ∨ 有 WorkItem ∨ 有活动；
 * 三样全没有才是未开工（蜂窝 / 工作卡共用，cellStateOf 不再拿租约判开工）。
 */
export function workStartedOf(facts: WorkStartedFacts): boolean {
    if (facts.started === true) return true;
    if (facts.hasExecutor === true) return true;
    if (facts.hasItems === true) return true;
    if ((facts.itemsTotal ?? 0) > 0) return true;
    if (facts.hasActivity === true) return true;
    if ((facts.lastActivityAt ?? 0) > 0) return true;
    if ((facts.updatedAt ?? 0) > 0) return true;
    return false;
}

/** 状态事实输入（全部是事实字段；缺省 = 不成立） */
export interface WorkStateFacts extends WorkStartedFacts {
    /** Work 生命周期 status（closed = 已归档） */
    status?: string;
    reviewState?: string;
    /** Work 意图（parked = 已搁置） */
    intent?: string;
    /** WorkItem 总数 / 未 done-closed 的条数（undefined = 还没加载出来） */
    itemsTotal?: number;
    itemsOpen?: number;
    /** 执行者会话活动（服务端按 Work 投影） */
    activity?: { broken?: boolean; pendingAsks?: number; running?: boolean };
}

/**
 * Work 标签推导（**唯一一份语义**）：返回**全部成立**的独立标签（按展示顺序排序）。
 *   closed → 只出 archived（归档后其它运行事实不再有意义；评审态仍由评审徽标展示）；
 *   否则各自独立：error / asking / running / awaiting / reviewing / parked + started|unstarted。
 */
export function workTagsOf(facts: WorkStateFacts): WorkTag[] {
    if (facts.status === 'closed') return ['archived'];
    const tags: WorkTag[] = [];
    const act = facts.activity;
    if (act?.broken === true) tags.push('error');
    if ((act?.pendingAsks ?? 0) > 0) tags.push('asking');
    if (act?.running === true) tags.push('running');
    const awaitingAccept =
        facts.itemsTotal !== undefined && facts.itemsTotal > 0 && (facts.itemsOpen ?? 0) === 0;
    if (awaitingAccept) tags.push('awaiting');
    if (facts.reviewState === 'pending') tags.push('reviewing');
    if (facts.intent === 'parked') tags.push('parked');
    tags.push(workStartedOf(facts) ? 'started' : 'unstarted');
    return sortWorkTags(tags);
}

/**
 * 视觉选色（蜂窝一格只画一个色点 / 一个 hover；**不是语义主状态**）：
 * 取第一优先成立的标签映射到视觉态：error > asking > running > awaiting > reviewing >
 * 已开工/已搁置（paused 淡实心）> 未开工（unstarted 空框）。
 */
export function workVisualStateOf(tags: readonly WorkTag[]): BotState {
    if (tags.includes('error')) return 'error';
    if (tags.includes('asking')) return 'asking';
    if (tags.includes('running')) return 'running';
    if (tags.includes('awaiting')) return 'awaiting';
    if (tags.includes('reviewing')) return 'reviewing';
    return botVisualStateOf(tags.includes('started') ? ['started'] : ['unstarted']);
}

/** 从 Work 行（works.list / 投影）提取状态事实（不含 activity / items —— 那两个由调用方补） */
export function workFactsOf(work: unknown): WorkStateFacts {
    const row = (work ?? {}) as Record<string, unknown>;
    const text = (key: string): string | undefined => {
        const value = row[key];
        return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const num = (key: string): number | undefined => {
        const value = row[key];
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    };
    const hasExecutor =
        text('workerBotId') !== undefined || text('ownerBotId') !== undefined || text('executorBotId') !== undefined;
    return {
        ...(text('status') === undefined ? {} : { status: text('status') }),
        reviewState: workReviewStateOf(work),
        intent: workIntentOf(work),
        hasExecutor,
        ...(num('lastActivityAt') === undefined ? {} : { lastActivityAt: num('lastActivityAt') }),
        ...(num('updatedAt') === undefined ? {} : { updatedAt: num('updatedAt') }),
    };
}
