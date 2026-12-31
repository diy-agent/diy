// workState.test.ts —— Work 主状态 × 评审态的统一口径（Work #310 u1/u2）。
//
// 钉：
//   · abandoned 是评审态「评审未结论」（不是 Work 已放弃 / 已归档）；
//   · 主状态按生命周期 + WorkItem 收口 + 评审待审 + 执行者活动统一派生；
//   · 待验收（WorkItem 全 done/closed）优先于待审 / 进行中，但低于 出错 / 待答 / 在跑。

import { describe, expect, it } from 'vitest';

import {
    WORK_MAIN_STATE_LABEL,
    WORK_REVIEW_STATE_LABEL,
    workItemsAwaitingAccept,
    workMainStateOf,
    workReviewStateOf,
} from '../src/workState';

describe('Work 主状态 / 评审态口径（#310 u1）', () => {
    it('abandoned 显示为「评审未结论」，不是 Work 已放弃', () => {
        expect(WORK_REVIEW_STATE_LABEL.abandoned).toBe('评审未结论');
        expect(WORK_REVIEW_STATE_LABEL.abandoned).not.toBe('已放弃');
        expect(WORK_REVIEW_STATE_LABEL.pending).toBe('待审');
        expect(WORK_REVIEW_STATE_LABEL.merged).toBe('已合入');
    });

    it('closed → 已归档（不受评审态影响）', () => {
        expect(workMainStateOf({ status: 'closed', reviewState: 'abandoned' })).toBe('archived');
        expect(WORK_MAIN_STATE_LABEL.archived).toBe('已归档');
    });

    it('open Work 的 abandoned 评审态不改变主状态（不会变成已归档）', () => {
        const state = workMainStateOf({
            status: 'open',
            reviewState: 'abandoned',
            itemsTotal: 2,
            itemsOpen: 1,
            started: true,
        });
        expect(state).toBe('paused');
        expect(WORK_MAIN_STATE_LABEL[state]).toBe('进行中');
    });

    it('主状态优先级：error > asking > running > awaiting > reviewing > paused > unstarted', () => {
        const base = { status: 'open', itemsTotal: 3, itemsOpen: 0 } as const;
        expect(workMainStateOf({ ...base, activity: { broken: true, pendingAsks: 2, running: true } })).toBe('error');
        expect(workMainStateOf({ ...base, activity: { pendingAsks: 2, running: true } })).toBe('asking');
        expect(workMainStateOf({ ...base, activity: { running: true } })).toBe('running');
        expect(workMainStateOf({ ...base, reviewState: 'pending' })).toBe('awaiting');
        expect(workMainStateOf({ status: 'open', itemsTotal: 3, itemsOpen: 1, reviewState: 'pending' })).toBe(
            'reviewing',
        );
        expect(workMainStateOf({ status: 'open', itemsTotal: 3, itemsOpen: 1, started: true })).toBe('paused');
        expect(workMainStateOf({ status: 'open', itemsTotal: 3, itemsOpen: 1 })).toBe('unstarted');
    });

    it('待验收判据：有条目且全部 done/closed；空账本 / 未加载不算待验收', () => {
        expect(workItemsAwaitingAccept([{ status: 'done' }, { status: 'closed' }])).toBe(true);
        expect(workItemsAwaitingAccept([{ status: 'done' }, { status: 'open' }])).toBe(false);
        expect(workItemsAwaitingAccept([])).toBe(false);
        expect(workMainStateOf({ status: 'open' })).not.toBe('awaiting');
        expect(workMainStateOf({ status: 'open', itemsTotal: 0, itemsOpen: 0 })).not.toBe('awaiting');
    });

    it('workReviewStateOf：缺键 / 非法的按 not_requested，合法值原样', () => {
        expect(workReviewStateOf({})).toBe('not_requested');
        expect(workReviewStateOf({ reviewState: 'bogus' })).toBe('not_requested');
        expect(workReviewStateOf({ reviewState: 'abandoned' })).toBe('abandoned');
        expect(workReviewStateOf(null)).toBe('not_requested');
    });
});
