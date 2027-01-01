// workState.test.ts —— Work 状态口径（#310：评审态不是归档；#347 u1 方向 A：事实 + 多标签）。
//
// 钉：
//   · abandoned 是评审态「评审未结论」（不是 Work 已放弃 / 已归档）；
//   · 不再用单一主状态枚举吞独立维度：workTagsOf 返回全部成立标签（待审永远是独立标签，
//     不被待验收盖住；parked=已搁置；closed=已归档）；
//   · 已开工口径统一：有执行者 ∨ 有 WorkItem ∨ 有活动（三样全没有才未开工）；
//   · 视觉选色 workVisualStateOf 只是取第一优先（不是语义）。

import { describe, expect, it } from 'vitest';

import {
    WORK_REVIEW_STATE_LABEL,
    WORK_TAG_LABEL,
    WORK_TAG_PRIORITY,
    sortWorkTags,
    workFactsOf,
    workIntentOf,
    workItemsAwaitingAccept,
    workReviewStateOf,
    workStartedOf,
    workTagsOf,
    workVisualStateOf,
} from '../src/workState';
import { botTagsOf, botVisualStateOf } from '../src/botState';

describe('Work 状态 / 评审态口径（#310 + #347 u1 多标签）', () => {
    it('abandoned 显示为「评审未结论」，不是 Work 已放弃', () => {
        expect(WORK_REVIEW_STATE_LABEL.abandoned).toBe('评审未结论');
        expect(WORK_REVIEW_STATE_LABEL.abandoned).not.toBe('已放弃');
        expect(WORK_REVIEW_STATE_LABEL.pending).toBe('待审');
        expect(WORK_REVIEW_STATE_LABEL.merged).toBe('已合入');
    });

    it('closed → 只有一个「已归档」标签（不受评审态影响）', () => {
        expect(workTagsOf({ status: 'closed', reviewState: 'abandoned' })).toEqual(['archived']);
        expect(WORK_TAG_LABEL.archived).toBe('已归档');
    });

    it('open Work 的 abandoned 评审态不改变标签（不会变成已归档）', () => {
        const tags = workTagsOf({
            status: 'open',
            reviewState: 'abandoned',
            itemsTotal: 2,
            itemsOpen: 1,
            hasExecutor: true,
        });
        expect(tags).not.toContain('archived');
        expect(tags).toEqual(['started']);
    });

    it('独立标签并存：待审不被待验收盖住；待答 / 执行中 / 异常 / 已搁置 各自露出', () => {
        // 待验收 + 待审 同时成立 → 两个标签都在（旧版 awaiting 会盖掉 reviewing；有 WorkItem → 也已开工）
        expect(
            workTagsOf({ status: 'open', itemsTotal: 3, itemsOpen: 0, reviewState: 'pending' }),
        ).toEqual(['awaiting', 'reviewing', 'started']);
        // 待验收 + 待审 + 有执行者
        expect(
            workTagsOf({
                status: 'open',
                itemsTotal: 3,
                itemsOpen: 0,
                reviewState: 'pending',
                hasExecutor: true,
            }),
        ).toEqual(['awaiting', 'reviewing', 'started']);
        // 异常 / 待答 / 执行中 同时成立 → 三个标签都在
        expect(
            workTagsOf({
                status: 'open',
                activity: { broken: true, pendingAsks: 2, running: true },
            }),
        ).toEqual(['error', 'asking', 'running', 'unstarted']);
        // intent=parked → 已搁置标签（#347 u1）
        expect(workTagsOf({ status: 'open', intent: 'parked', hasExecutor: true })).toEqual([
            'parked',
            'started',
        ]);
    });

    it('待验收判据：有条目且全部 done/closed；空账本 / 未加载不算待验收', () => {
        expect(workItemsAwaitingAccept([{ status: 'done' }, { status: 'closed' }])).toBe(true);
        expect(workItemsAwaitingAccept([{ status: 'done' }, { status: 'open' }])).toBe(false);
        expect(workItemsAwaitingAccept([])).toBe(false);
        expect(workTagsOf({ status: 'open' })).not.toContain('awaiting');
        expect(workTagsOf({ status: 'open', itemsTotal: 0, itemsOpen: 0 })).not.toContain('awaiting');
    });

    it('已开工口径（唯一一处）：有执行者 ∨ 有 WorkItem ∨ 有活动；三样全没有才未开工', () => {
        expect(workStartedOf({})).toBe(false);
        expect(workStartedOf({ hasExecutor: false, itemsTotal: 0, updatedAt: 0 })).toBe(false);
        expect(workStartedOf({ hasExecutor: true })).toBe(true);
        expect(workStartedOf({ itemsTotal: 2 })).toBe(true);
        expect(workStartedOf({ updatedAt: 1000 })).toBe(true);
        expect(workStartedOf({ lastActivityAt: 1000 })).toBe(true);
        expect(workStartedOf({ hasActivity: true })).toBe(true);
        // 三样全没有 → 未开工带缺什么的人话
        const facts = { status: 'open' } as const;
        expect(workTagsOf(facts)).toContain('unstarted');
        expect(workVisualStateOf(workTagsOf(facts))).toBe('unstarted');
    });

    it('视觉选色只是取第一优先（不改语义）', () => {
        expect(WORK_TAG_PRIORITY[0]).toBe('archived');
        expect(sortWorkTags(['started', 'error', 'reviewing'])).toEqual(['error', 'reviewing', 'started']);
        expect(workVisualStateOf(['error', 'asking', 'running', 'started'])).toBe('error');
        expect(workVisualStateOf(['asking', 'running', 'started'])).toBe('asking');
        expect(workVisualStateOf(['running', 'started'])).toBe('running');
        expect(workVisualStateOf(['awaiting', 'reviewing', 'started'])).toBe('awaiting');
        expect(workVisualStateOf(['reviewing', 'started'])).toBe('reviewing');
        expect(workVisualStateOf(['parked', 'started'])).toBe('paused');
        expect(workVisualStateOf(['started'])).toBe('paused');
        expect(workVisualStateOf(['unstarted'])).toBe('unstarted');
    });

    it('workReviewStateOf / workIntentOf：缺键 / 非法值回落默认', () => {
        expect(workReviewStateOf({})).toBe('not_requested');
        expect(workReviewStateOf({ reviewState: 'bogus' })).toBe('not_requested');
        expect(workReviewStateOf({ reviewState: 'abandoned' })).toBe('abandoned');
        expect(workReviewStateOf(null)).toBe('not_requested');
        expect(workIntentOf({})).toBe('active');
        expect(workIntentOf({ intent: 'parked' })).toBe('parked');
        expect(workIntentOf({ intent: 'bogus' })).toBe('active');
    });

    it('workFactsOf 从 Work 行提取事实（执行者 / 活动 / 意图 / 评审态）', () => {
        const facts = workFactsOf({
            status: 'open',
            reviewState: 'pending',
            intent: 'parked',
            ownerBotId: 'bot-owner',
            updatedAt: 1700000000000,
            lastActivityAt: 1700000005000,
        });
        expect(facts).toMatchObject({
            status: 'open',
            reviewState: 'pending',
            intent: 'parked',
            hasExecutor: true,
            updatedAt: 1700000000000,
            lastActivityAt: 1700000005000,
        });
        expect(workFactsOf({ status: 'open' })).toMatchObject({ reviewState: 'not_requested', intent: 'active', hasExecutor: false });
    });

    it('botState：botTagsOf 多标签并存 + botVisualStateOf 视觉选色', () => {
        expect(botTagsOf({ broken: true, pendingAsks: 1, running: true, started: true })).toEqual([
            'error',
            'asking',
            'running',
            'started',
        ]);
        expect(botVisualStateOf(['error', 'asking', 'running', 'started'])).toBe('error');
        expect(botVisualStateOf(['asking', 'running', 'started'])).toBe('asking');
        expect(botVisualStateOf(['running', 'started'])).toBe('running');
        expect(botVisualStateOf(['started'])).toBe('paused');
        expect(botVisualStateOf(['unstarted'])).toBe('unstarted');
    });
});
