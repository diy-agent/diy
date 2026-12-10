// liveStatusLine.test.tsx —— 运行中那一条状态行（执行中 / 已用 / 本轮用量）。
//
// 用户 2026-12-09 的三条实测：
//   1. 「执行中 213s · 疑似卡住 · 可中止 / 已用 3m33s」—— 同一行两份时长，重复；
//   2. 有时变成「已用 5m30s · 1.4M tokens · $0.036」，有时又只剩时长 —— 形态在跳；
//   3. 有账本消息时它在账本上面 / 下面之间跳 —— 宿主在换（这条由 chat-core 的
//      `typing.test` 钉住位置；这里只管这一行自己怎么写）。
//
// 口径（用户选定）：**只显示本轮**，本轮还没有用量就不显示（不拿累计 / 0 顶替）。

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimelineEntry, TurnRetryState } from '@diy-agent/chat-core';

import { LiveStatusLine } from '../src/components/LiveStatusLine';
import { runningLineOf } from '../src/components/RunningIndicator';

// 「重试中」那一支要的是一份 `retry` 事实（真链路里由 store 给）—— 这里直接塞，
// 不为了测一行文案去造一整个房间 / 连接。
const mocks = vi.hoisted(() => ({ retry: undefined as TurnRetryState | undefined }));
vi.mock('../src/components/useBotRetry', () => ({ useBotRetry: () => mocks.retry }));

beforeEach(() => {
    mocks.retry = undefined;
});

const bot = { id: 'b1', name: 'diy', color: '#111', role: 'bot' as const };

function entry(overrides: Partial<TimelineEntry>): TimelineEntry {
    return {
        key: 'typing:b1:t1',
        kind: 'typing',
        turnId: 't1',
        author: bot,
        parts: [],
        streaming: true,
        deliveries: [],
        at: Date.now() - 12_000,
        ...overrides,
    } as TimelineEntry;
}

describe('LiveStatusLine', () => {
    it('左侧只说「执行中」，秒数只在右侧出现一次', () => {
        const html = renderToStaticMarkup(<LiveStatusLine entry={entry({})} roomId="r1" />);
        expect(html).toContain('执行中');
        expect(html).toContain('已用');
        // 同一行里不该有第二份秒数（旧的「执行中 213s」）
        expect(html).not.toMatch(/执行中\s*\d+s/);
    });

    it('本轮还没有用量：只写「已用」，不拿 0 / 累计顶替', () => {
        const html = renderToStaticMarkup(<LiveStatusLine entry={entry({})} roomId="r1" />);
        expect(html).toContain('已用');
        expect(html).not.toContain('tokens');
        expect(html).not.toContain('$');
        expect(html).not.toContain('累计');
    });

    it('本轮已报用量：tokens 与费用跟在「已用」后面（用户看到的那种形态）', () => {
        const html = renderToStaticMarkup(
            <LiveStatusLine
                entry={entry({
                    turn: {
                        startedAt: Date.now() - 330_000,
                        usage: { inputTokens: 1_200_000, outputTokens: 200_000 },
                        cost: 0.036,
                    },
                })}
                roomId="r1"
            />,
        );
        expect(html).toContain('1.4M tokens');
        expect(html).toContain('$0.036');
    });

    it('多成员房间：名字写在「执行中」前面（谁在跑）', () => {
        const html = renderToStaticMarkup(<LiveStatusLine entry={entry({})} roomId="r1" name="小满" />);
        expect(html).toContain('小满 执行中');
    });

    it('停这一轮：给了 onStopBot 才有按钮，且按钮在文案左侧', () => {
        const html = renderToStaticMarkup(
            <LiveStatusLine entry={entry({})} roomId="r1" onStopBot={() => undefined} />,
        );
        expect(html).toContain('aria-label="停这一轮"');
        expect(html.indexOf('aria-label="停这一轮"')).toBeLessThan(html.indexOf('执行中'));
    });

    // 2026-12-11 用户报：「第 1/5 次重试 … 重试后如果继续，状态并没有消失」。
    // 根因：store 里的 `retrying` 只由 `turn.end` 清，而一轮能跑几分钟 ——
    // 那行「第 1/5 次重试 · 0s 后」于是从重试那一刻一直挂到整轮结束。
    // 现在只在**这次退避的窗口内**显示（`isRetryingAt`）。
    it('重试的退避窗口内：左侧写「第 N/M 次重试」而不是「执行中」', () => {
        mocks.retry = {
            attempt: 1,
            max: 5,
            code: 'network/unreachable',
            reason: '请求没送达',
            delayMs: 2_000,
            at: Date.now(),
        };
        const html = renderToStaticMarkup(<LiveStatusLine entry={entry({})} roomId="r1" />);
        expect(html).toContain('第 1/5 次重试');
        expect(html).not.toContain('执行中');
    });

    it('退避窗口过了（重发已发出、在等首字）：交回「执行中」，不挂「第 1/5 次重试」', () => {
        mocks.retry = {
            attempt: 1,
            max: 5,
            code: 'network/unreachable',
            reason: '请求没送达',
            delayMs: 2_000,
            at: Date.now() - 300_000,
        };
        const html = renderToStaticMarkup(<LiveStatusLine entry={entry({})} roomId="r1" />);
        expect(html).not.toContain('次重试');
        expect(html).toContain('执行中');
    });
});

describe('runningLineOf（这一行左边那句的唯一实现）', () => {
    it('没 progress 时只是「执行中」四个字，不带任何秒数', () => {
        expect(runningLineOf(undefined, 0)).toBe('执行中');
        expect(runningLineOf(undefined, 0, '修复UI')).toBe('修复UI 执行中');
    });
});
