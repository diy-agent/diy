// activity.test.ts —— 「这个 bot 还活着吗」的判据（##46 a1，2026-12-07）。
//
// 锁的是两个真发生过的误判（改之前先看）：
//   · 用 `step.updated_at` 计时 → 干了 5 小时的 bot 在第 6 分钟被杀（fl-01a2457a）；
//   · 用「房间最后一条落库条目」计时 → **只跑工具的 bot 不出条目**，于是「在调工具」
//     与「死掉了」在磁盘上一模一样（fl-01a25142：跑了 1.4 小时被判「没有执行主体」）。
//
// 所以这一组用例的重点不是「判死能不能判」，而是**什么情况下绝不能判** ——
// 一个只在跑工具、一条 chat 条目都不出的 bot，在任何时长下都不该 stale。

import { describe, expect, it } from 'vitest';

import {
    ACTIVITY_SOURCE_TEXT,
    ActivityTracker,
    activityOf,
    activitySourceOf,
    forgetActivity,
    judgeStall,
    stallReasonText,
    touchActivity,
    waitedText,
} from '../src/activity';

const MIN = 60_000;
const START = 1_700_000_000_000;

describe('judgeStall：只跑工具、不出条目的 bot 永不被判 stale（a1）', () => {
    it('房间在忙 → 多久都不判死（活动轨为零也不判）', async () => {
        for (const elapsed of [1 * MIN, 10 * MIN, 60 * MIN, 6 * 60 * MIN]) {
            const verdict = judgeStall({
                now: START + elapsed,
                busy: true,
                startedAt: START,
                stallMs: 10 * MIN,
            });
            expect(verdict.stale).toBe(false);
        }
    });

    it('房间不忙、但有工具活动 → 计时从工具那一刻起算，窗口内不判死', async () => {
        // 现场：开跑 40 分钟，一条 chat 条目都没出（工具条目还在 trace 里没落库），
        // 但 20 秒前刚有一次工具调用。这不是「卡住」，这是「在干活」。
        const verdict = judgeStall({
            now: START + 40 * MIN,
            busy: false,
            startedAt: START,
            activity: { at: START + 40 * MIN - 20_000, source: 'tool', detail: 'bash' },
            lastItemAt: undefined,
            stallMs: 10 * MIN,
        });
        expect(verdict.stale).toBe(false);
        expect(verdict.waitedMs).toBe(20_000);
        expect(verdict.last?.source).toBe('tool');
    });

    it('工具一直在跑（每次都在窗口内）→ 连跑 6 小时也不算 stale', async () => {
        // **这条是本WorkItem的验收本体**：任何时长都不误判 stale。
        const stallMs = 10 * MIN;
        for (let elapsed = 0; elapsed <= 6 * 60 * MIN; elapsed += 5 * MIN) {
            const verdict = judgeStall({
                now: START + elapsed,
                busy: false,
                startedAt: START,
                // 每 5 分钟一次工具调用：永远在窗口内
                activity: { at: START + elapsed - MIN, source: 'tool', detail: 'bash' },
                stallMs,
            });
            expect(verdict.stale).toBe(false);
        }
    });

    it('真的没人了：没有任何活动 + 房间不忙 + 超窗口 → stale', async () => {
        const verdict = judgeStall({
            now: START + 11 * MIN,
            busy: false,
            startedAt: START,
            stallMs: 10 * MIN,
        });
        expect(verdict.stale).toBe(true);
        expect(verdict.reason).toContain('没有任何执行主体');
    });

    it('正好等于窗口 → 不判（用 > 而不是 >=，避免边界抖动）', async () => {
        expect(
            judgeStall({ now: START + 10 * MIN, busy: false, startedAt: START, stallMs: 10 * MIN }).stale,
        ).toBe(false);
        expect(
            judgeStall({ now: START + 10 * MIN + 1, busy: false, startedAt: START, stallMs: 10 * MIN }).stale,
        ).toBe(true);
    });

    it('进程重启后内存轨为空：靠落库条目时刻兜底，不立刻判死', async () => {
        // 重启后 `activityOf` 是空的，若只看它就会把**所有在跑的 run** 当场判死。
        const verdict = judgeStall({
            now: START + 3 * MIN,
            busy: false,
            startedAt: START,
            lastItemAt: START + 2 * MIN, // 2 分钟前还落过条目
            stallMs: 10 * MIN,
        });
        expect(verdict.stale).toBe(false);
        expect(verdict.since).toBe(START + 2 * MIN);
    });

    it('计时取最新证据：开跑时刻 / 活动轨 / 条目三者取 max', async () => {
        const verdict = judgeStall({
            now: START + 30 * MIN,
            busy: false,
            startedAt: START,
            activity: { at: START + 20 * MIN, source: 'request' },
            lastItemAt: START + 25 * MIN,
            stallMs: 10 * MIN,
        });
        expect(verdict.since).toBe(START + 25 * MIN);
        expect(verdict.waitedMs).toBe(5 * MIN);
        expect(verdict.stale).toBe(false);
    });
});

describe('判死原因必须写清「最后一次活动是什么、多久前」（a2 的一半）', () => {
    it('有活动：说清来源 + 时长', async () => {
        const text = stallReasonText({
            last: { at: START, source: 'tool', detail: 'bash' },
            waitedMs: 12 * MIN,
            stallMs: 10 * MIN,
        });
        expect(text).toContain('12 分钟前');
        expect(text).toContain('工具调用');
        expect(text).toContain('bash');
        expect(text).toContain('10 分钟'); // 窗口
    });

    it('没有任何活动：明确说「没有留下任何活动记录」，并给可能的两个原因', async () => {
        const text = stallReasonText({ last: undefined, waitedMs: 11 * MIN, stallMs: 10 * MIN });
        expect(text).toContain('活动记录');
        expect(text).toContain('进程重启');
        expect(text).toContain('指令根本没送到');
    });

    it('时长说法：秒 / 分 / 小时三档，不出现「0 分钟」', async () => {
        expect(waitedText(3_000)).toBe('3 秒');
        expect(waitedText(90_000)).toBe('2 分钟');
        expect(waitedText(3 * 60 * MIN)).toBe('3 小时');
        expect(waitedText(1)).toBe('1 秒');
    });
});

describe('activitySourceOf：哪类事件算心跳（漏一类就是一个新的误判）', () => {
    it('工具条目带工具名', async () => {
        expect(activitySourceOf({ type: 'item', item: { type: 'tool', data: { name: 'bash' } } })).toEqual({
            source: 'item',
            detail: '工具 bash',
        });
    });

    it('progress 里的 tool:<name> 是「只跑工具不出条目」唯一能看见的通道', async () => {
        expect(activitySourceOf({ type: 'progress', awaiting: 'tool:bash' })).toEqual({
            source: 'tool',
            detail: 'bash',
        });
    });

    it('progress 的模型流算「模型请求」', async () => {
        expect(activitySourceOf({ type: 'progress', awaiting: 'model-stream' })?.source).toBe('request');
    });

    it('turn.start / turn.end 算轮次', async () => {
        expect(activitySourceOf({ type: 'turn.start' })?.source).toBe('turn');
        expect(activitySourceOf({ type: 'turn.end' })?.source).toBe('turn');
    });

    it('busy / delivery / compact 不算活动（它们不代表「干了活」）', async () => {
        expect(activitySourceOf({ type: 'busy' })).toBeUndefined();
        expect(activitySourceOf({ type: 'delivery' })).toBeUndefined();
        expect(activitySourceOf({ type: 'compact' })).toBeUndefined();
        expect(activitySourceOf({ type: 'progress', awaiting: 'compact' })).toBeUndefined();
    });

    it('每个来源都有中文（加了来源忘配文案 = 界面空白）', async () => {
        for (const [key, text] of Object.entries(ACTIVITY_SOURCE_TEXT)) {
            expect(text.trim(), key).not.toBe('');
        }
    });
});

describe('ActivityTracker / 注册表', () => {
    it('活动轨单调前进：迟到的旧事实不改写「刚动过」', async () => {
        const tracker = new ActivityTracker();
        tracker.touch('tool', { at: 1000, detail: 'bash' });
        tracker.touch('item', { at: 500 }); // 迟到的旧事实
        expect(tracker.mark()).toEqual({ at: 1000, source: 'tool', detail: 'bash' });
    });

    it('注册表按 (房间, bot) 分开，并能整体清掉一个房间', async () => {
        touchActivity('r1', 'b1', 'tool', { at: 1000 });
        touchActivity('r1', 'b2', 'request', { at: 2000 });
        touchActivity('r2', 'b1', 'item', { at: 3000 });
        expect(activityOf('r1', 'b1')?.at).toBe(1000);
        expect(activityOf('r2', 'b1')?.at).toBe(3000);
        forgetActivity('r1');
        expect(activityOf('r1', 'b1')).toBeUndefined();
        expect(activityOf('r1', 'b2')).toBeUndefined();
        expect(activityOf('r2', 'b1')?.at).toBe(3000);
        forgetActivity('r2', 'b1');
        expect(activityOf('r2', 'b1')).toBeUndefined();
    });
});
