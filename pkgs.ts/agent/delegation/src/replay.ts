// replay.ts —— 委派评审态的「一致性」纯判定：work_delegation_events 是审计历史，
// work_delegations.review_state 是当前评审态投影（与该 attempt 已有事件重放出来的状态对齐）。
//
// 边界（2026-12-29 u1 / C1 薄叠加）：
//   · `review_state` 是投影，不是纯事件重放的产物 —— 建行时的 not_requested、历史数据修正出的
//     abandoned（0 事件 + 租约终态 + 无交付）都不可由事件推导 ⇒ 只有「有事件」的行才做机检；
//   · `merged` / `abandoned` 是终态、`reclaimed` 封口：封口后的迟到事件只落审计不改评审态
//     （与 reviewStateTransition / projectReviewState 同一份规则）；
//   · **评审态与 lease 执行状态互抄是禁止的**：租约过期 / 释放 / 回收不影响已有交付的迟到评审。
import type { DelegationEventRow, DelegationReviewState, DelegationRow } from './store.js';
import { projectReviewState } from './review.js';

export interface DelegationReplayState {
    /** 由事件可推导出的评审态（derived=false 时就是行上的当前值） */
    reviewState: DelegationReviewState;
    /** 是否有事件可推（false = 0 事件行：不参与机检，避免把 not_requested / 数据修正的 abandoned 判成漂移） */
    derived: boolean;
}

/** 从事件重放当前 attempt 的评审态（没有事件返回行上的值，derived=false） */
export function replayDelegationState(
    row: DelegationRow,
    events: readonly DelegationEventRow[],
): DelegationReplayState {
    const relevant = events.filter((event) => event.delegationId === row.id && event.attempt === row.attempt);
    if (relevant.length === 0) return { reviewState: row.reviewState, derived: false };
    return { reviewState: projectReviewState(events, row.attempt), derived: true };
}

/** 重放一致性机检：事件推导出的评审态 == 行上缓存的 review_state（无法推导时返回 null 表示跳过） */
export function replayDrift(row: DelegationRow, events: readonly DelegationEventRow[]): { reviewState: string } | null {
    const replay = replayDelegationState(row, events);
    if (!replay.derived) return null;
    if (replay.reviewState === row.reviewState) return null;
    return { reviewState: `replay=${replay.reviewState} row=${row.reviewState}` };
}
