// botState.ts —— **bot 状态的可视化口径唯一一处**（2026-12-30 用户：头像颜色 / 状态色 / 闪烁这些
// 状态机函数都收敛到一处，不要这里对了、那里不对）。
//
// 2027-01-01（#347 u1 方向 A）：**不再用单一枚举吞掉独立维度** ——
//   · `botTagsOf(facts)`：事实 → 独立标签（error / asking / running / awaiting / reviewing / started / unstarted）；
//   · `botVisualStateOf(tags)`：视觉选色（一格只画一个色点 / 一个动效，取第一优先）——**视觉选色，不是语义主状态**。
// 语义标签并存（如 running + awaiting），只在画图时取第一优先。
//
// 谁用：
//   · 导航蜂窝（小格 / 丰富格）：格子的状态色 + 在跑动效；
//   · 工作视图的 bot 卡片（BotCard）：头像外圈的状态环 + 在跑动效；
//   · 任何要画「这个 bot 现在什么状态」的地方 —— 都用这里的推导与类名，别各写一套。
//
// 状态优先级（视觉选色）：
//   出错红（broken）> 待答 ?（pendingAsks）> 在跑绿（running）> 待验收（awaitingAccept）
//   > 待审（reviewPending）> 已开工淡（paused）> 未开工空框（unstarted）。
//
// 动效读 `statusMotion`（Theme 面板里选的那一份偏好；三种：breathe / spin / ping）。

import type { StatusMotion } from './statusMotion';

/** 视觉状态（名沿用蜂窝的 BeeState；awaiting=待验收，reviewing=待审；paused=已开工/已搁置的淡实心） */
export type BotState = 'error' | 'asking' | 'running' | 'awaiting' | 'reviewing' | 'paused' | 'unstarted';

/** 一条成立的 bot / Work 语义标签（独立维度） */
export type BotTag = 'error' | 'asking' | 'running' | 'awaiting' | 'reviewing' | 'started' | 'unstarted';

/** 推导输入：都是事实字段（缺省 = 不成立） */
export interface BotStateFacts {
    broken?: boolean;
    pendingAsks?: number;
    running?: boolean;
    /** 待验收（WorkItem 全部 done/closed，等人验收） */
    awaitingAccept?: boolean;
    /** 评审待复核（review_state = pending） */
    reviewPending?: boolean;
    /** 已开工（有执行者 / WorkItem / 活动；见 workState.workStartedOf） */
    started?: boolean;
}

/** 事实 → 独立标签（全部成立的标签并存；不做优先排序吞并） */
export function botTagsOf(facts: BotStateFacts): BotTag[] {
    const tags: BotTag[] = [];
    if (facts.broken === true) tags.push('error');
    if ((facts.pendingAsks ?? 0) > 0) tags.push('asking');
    if (facts.running === true) tags.push('running');
    if (facts.awaitingAccept === true) tags.push('awaiting');
    if (facts.reviewPending === true) tags.push('reviewing');
    tags.push(facts.started === true ? 'started' : 'unstarted');
    return tags;
}

/** 语义标签 → 视觉选色（一格只说一件事的**画法**，不是语义推论） */
export function botVisualStateOf(tags: readonly BotTag[]): BotState {
    if (tags.includes('error')) return 'error';
    if (tags.includes('asking')) return 'asking';
    if (tags.includes('running')) return 'running';
    if (tags.includes('awaiting')) return 'awaiting';
    if (tags.includes('reviewing')) return 'reviewing';
    if (tags.includes('started')) return 'paused';
    return 'unstarted';
}

/** 状态点（导航小格）：实心色点；未开工是虚线空框 */
export const BOT_STATE_DOT: Record<BotState, string> = {
    error: 'bg-destructive',
    asking: 'bg-sky-500',
    running: 'bg-emerald-500',
    awaiting: 'bg-amber-500',
    reviewing: 'bg-sky-500',
    paused: 'bg-emerald-500/30',
    unstarted: 'border border-dashed border-muted-foreground/50',
};

/** 状态环（头像 / 丰富格）：一圈状态色；未开工由调用方画虚线（见 BOT_STATE_DASHED） */
export const BOT_STATE_RING: Record<BotState, string> = {
    error: 'ring-2 ring-destructive',
    asking: 'ring-2 ring-sky-500',
    running: 'ring-2 ring-emerald-500',
    awaiting: 'ring-2 ring-amber-500',
    reviewing: 'ring-2 ring-sky-500',
    paused: 'ring-1 ring-foreground/20',
    unstarted: '',
};

/** 未开工的虚线描边（头像是虚线环，蜂窝是虚线框） */
export const BOT_STATE_DASHED = 'border border-dashed border-muted-foreground/50';
/** 头像虚线环的颜色（比上面淡一点，和头像的圆更搭） */
export const BOT_STATE_DASHED_RING = 'border border-dashed border-muted-foreground/70';

/** 在跑动效类（非 running = 空串） */
export function botStateMotionClass(state: BotState, motion: StatusMotion): string {
    if (state !== 'running') return '';
    if (motion === 'spin') return 'wb-status-spin';
    if (motion === 'breathe') return 'animate-pulse wb-status-glow';
    return '';
}

/** 在跑 ping（第三种动效）：多画一层扩散环（非 running + ping = false） */
export function botStatePings(state: BotState, motion: StatusMotion): boolean {
    return state === 'running' && motion === 'ping';
}
