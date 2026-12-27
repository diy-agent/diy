// retry-event.test.ts —— `retry` 事件（「第 N/M 次重试」那一行）的归约与显示算术。
//
// WorkItem原话（2026-12-06）：「重试策略可以指数退避策略重试 5 次，但需要显性化 UI 体现，
// 比如『第 1 次重试...』这种，并且显示特殊标志，代表并未出错退出，还在重试」。
//
// 锁四件事：
//   1. 归约：`retry` 按 **botId** 存（不按轮 —— 一个成员同时只有一轮在跑）；
//      重复的 retry 覆盖前一条（界面只显示最新那次的状态）；
//   2. `turn.end` 必须把它清掉 —— 「还在重试」挂在一个已经失败的轮子下面是最误导的形态；
//   3. 倒计时用**客户端收到时刻**（`at`）自走，不依赖服务端时钟；
//   4. 结算行的事实片段里出现「重试 N 次」，没重试过就不出现（不产生噪音）。

import { describe, expect, it } from 'vitest';

import { settleFactsOf } from '../src/end-footer';
import {
    canManualRetry,
    isRetryingAt,
    retryCountdownText,
    retryLineOf,
    retryRemainMsOf,
    retryWindowEndOf,
    RETRY_WINDOW_GRACE_MS,
} from '../src/retry';
import { applyEvent, emptyState, fromSnapshot } from '../src/reduce';
import type { StreamEvent } from '../src/types';

function retryEvent(overrides: Partial<Extract<StreamEvent, { kind: 'retry' }>> = {}): StreamEvent {
    return {
        kind: 'retry',
        botId: 'b1',
        turnId: 't1',
        attempt: 1,
        max: 5,
        code: 'gateway/500',
        reason: '上游服务端错误',
        delayMs: 2_000,
        at: 1_000_000,
        ...overrides,
    };
}

describe('reduce：retry 事实（实时的那一行）', () => {
    it('按 botId 存；不同成员互不覆盖', () => {
        let state = applyEvent(emptyState(), retryEvent({ botId: 'b1', attempt: 1 }));
        state = applyEvent(state, retryEvent({ botId: 'b2', attempt: 3, code: 'network/EPIPE' }));

        expect(state.retrying['b1']?.attempt).toBe(1);
        expect(state.retrying['b2']?.attempt).toBe(3);
        expect(state.retrying['b2']?.code).toBe('network/EPIPE');
    });

    it('同一个成员的第二次重试覆盖第一次（界面只显示最新那次）', () => {
        let state = applyEvent(emptyState(), retryEvent({ attempt: 1, delayMs: 2_000 }));
        state = applyEvent(state, retryEvent({ attempt: 2, delayMs: 4_000 }));
        expect(state.retrying['b1']?.attempt).toBe(2);
        expect(state.retrying['b1']?.delayMs).toBe(4_000);
    });

    it('turn.end 把它清掉（「还在重试」不能挂在已经结束的轮子下面）', () => {
        let state = applyEvent(emptyState(), retryEvent());
        expect(state.retrying['b1']).toBeDefined();
        state = applyEvent(state, { kind: 'turn.end', botId: 'b1', turnId: 't1', reason: { type: 'error' } });
        expect(state.retrying['b1']).toBeUndefined();
    });

    it('快照里没有它（ephemeral）：刷新后是空的，等下一次事件', () => {
        const state = fromSnapshot({ items: [], deliveries: [] });
        expect(state.retrying).toEqual({});
    });

    it('倒计时用客户端收到时刻，不是服务端 at（两边时钟不同）', () => {
        const before = Date.now();
        const state = applyEvent(emptyState(), retryEvent({ at: 0 }));
        const after = Date.now();
        const at = state.retrying['b1']!.at;
        expect(at).toBeGreaterThanOrEqual(before);
        expect(at).toBeLessThanOrEqual(after);
    });
});

describe('倒计时的算术（界面显示得准不准全看这两个函数）', () => {
    function retryState(overrides: Partial<import('../src/types').TurnRetry> = {}) {
        return {
            attempt: 2,
            max: 5,
            code: 'gateway/429',
            reason: '上游限流',
            delayMs: 4_000,
            at: 10_000,
            ...overrides,
        };
    }

    it('还剩 = at + delay - now；负数夹到 0（不显示「-3s 后」）', () => {
        expect(retryRemainMsOf(retryState(), 10_000)).toBe(4_000);
        expect(retryRemainMsOf(retryState(), 12_500)).toBe(1_500);
        expect(retryRemainMsOf(retryState(), 20_000)).toBe(0);
    });

    it('文案向上取整到秒（「0.2s 后」读起来像卡住了）', () => {
        expect(retryCountdownText(4_000)).toBe('4s');
        expect(retryCountdownText(2_500)).toBe('3s');
        expect(retryCountdownText(1)).toBe('1s');
        expect(retryCountdownText(0)).toBe('0s');
    });
});

describe('失败卡上要不要给「重试」按钮（WorkItem第一句的那半句）', () => {
    // WorkItem原话：「无法识别的错误就不要重试了，直接停下报错，**但提供重试按钮供人去点即可**」
    // 这是两件事：自动重试看 `retryable`，人工重试看「有没有可重发的那句话」。

    it('有可重发的人话 ⇒ 给按钮（与可不可自动重试无关）', () => {
        expect(canManualRetry('看看这个报错')).toBe(true);
    });

    it('**不可重试**的错误也照样给**（这条曾经是 bug）**', () => {
        // 400 / 401 / app-unknown 的 `facts.retryable === false`：
        // 自动重试确实不该做（重试一百次也不会成功），但人可能有别的判断（刚改了配置、
        // 刚换了 key、上游真的只是抖了一下）—— WorkItem要的就是这条路留着。
        // 判据函数根本不认识 facts，所以「认不出的错误照样有按钮」是结构上成立的，
        // 不依赖调用方记得别加 retryable 判断。
        expect(canManualRetry('帮我看下这个 400')).toBe(true);
    });

    it('没有可重发的原文 ⇒ 不给按钮（点了没反应比没有按钮更糟）', () => {
        expect(canManualRetry(undefined)).toBe(false);
        // 只有附件、没有文字的那一轮：重发会把图丢了 —— 宁可不出按钮
        expect(canManualRetry('   ')).toBe(false);
    });
});

describe('「重试中」那一行的排版（界面唯一出处）', () => {
    function state(overrides: Partial<import('../src/types').TurnRetry> = {}) {
        return {
            attempt: 2,
            max: 5,
            code: 'gateway/429',
            reason: '上游限流',
            delayMs: 4_000,
            at: 0,
            ...overrides,
        };
    }

    it('三个信息缺一不可：第几次 / 为什么 / 还要等多久', () => {
        expect(retryLineOf(state(), 4_000)).toBe('第 2/5 次重试 · 上游限流 · 4s 后');
    });

    it('用**剩余**时间而不是 delayMs（两者刚发起时才相等）', () => {
        // 同一个 retry，走过 3 秒：同一份事实，显示的等待要跟着走
        expect(retryLineOf(state(), 1_000)).toBe('第 2/5 次重试 · 上游限流 · 1s 后');
    });

    it('delayMs=0（超窗那种压完立刻发）说「立刻重发」，不显示「0s 后」', () => {
        expect(retryLineOf(state({ reason: '上下文超窗（压完重发）', delayMs: 0 }), 0)).toBe(
            '第 2/5 次重试 · 上下文超窗（压完重发） · 立刻重发',
        );
    });

    it('倒计时归零说「正在重发」而不是「0s 后」（后者读起来像卡住）', () => {
        expect(retryLineOf(state({ delayMs: 2_000 }), 0)).toBe('第 2/5 次重试 · 上游限流 · 正在重发');
    });

});

describe('「重试中」的显示窗口（2026-12-11：重试后状态不消失）', () => {
    // 用户原话：「重试后如果继续，状态并没有消失，不知道是不是 bug，会不会继续重试？」
    // 实测那个任务的 journal：第 1 次重试（at≈23:58:53，delayMs=2000）之后这一轮继续跑到了
    // 00:02:18（request / usage 一直在涨），而 store 里的 `retrying` 只由 `turn.end` 清 ——
    // 整整 3 分半界面上都写着「第 1/5 次重试」。
    //
    // 判据：只有「这次退避还没走完」才算在重试；窗口一过就交回 `RunningIndicator`
    // （重发已发出、在等首字 —— 那是「执行中」，不是「还在等下一次」。）

    const state = {
        attempt: 1,
        max: 5,
        code: 'network/unreachable',
        reason: '请求没送达',
        delayMs: 2_000,
        at: 1_000_000,
    };

    it('退避窗口内 = 在重试', () => {
        expect(isRetryingAt(state, 1_000_000)).toBe(true);
        expect(isRetryingAt(state, 1_001_000)).toBe(true);
    });

    it('窗口走完就交回「执行中」（这一轮再跑 3 分钟也不该再挂这行）', () => {
        expect(retryWindowEndOf(state)).toBe(1_000_000 + 2_000 + RETRY_WINDOW_GRACE_MS);
        expect(isRetryingAt(state, 1_003_500)).toBe(false);
        expect(isRetryingAt(state, 1_180_000)).toBe(false);
    });

    it('没有重试事实 = 不显示', () => {
        expect(isRetryingAt(undefined, 1_000_000)).toBe(false);
    });

    it('又失败一次会重新打开窗口（attempt 更大、delayMs 更长）', () => {
        const second = { ...state, attempt: 2, delayMs: 4_000, at: 1_005_000 };
        expect(isRetryingAt(second, 1_006_000)).toBe(true);
        expect(isRetryingAt(second, 1_009_500)).toBe(true);
        expect(isRetryingAt(second, 1_011_000)).toBe(false);
    });
});

describe('结算行：重试次数是「为什么这轮这么久」的答案', () => {
    const base = { startedAt: 0, endedAt: 60_000 };

    it('重试过就写「重试 N 次」', () => {
        const facts = settleFactsOf({
            ...base,
            retries: { used: 2, max: 5, exhausted: false, items: [] },
        });
        expect(facts).toContain('重试 2 次');
    });

    it('没重试过什么都不写（不产生「重试 0 次」这种噪音）', () => {
        expect(settleFactsOf({ ...base, retries: { used: 0, max: 5, exhausted: true, items: [] } })).not.toContain(
            '重试 0 次',
        );
        expect(settleFactsOf(base).some((fact) => fact.includes('重试'))).toBe(false);
    });
});
