// prefix-retry.test.ts —— 发前预检未过（u10）的自愈路径。
//
// 现场：真请求体与上一条摘要相比是「意外破坏」（无已知换段借口）⇒ fetch 出口拦下不发。
// 这里锁三条：
//   · 认得出（run.failed 带 prefixBreak）⇒ 只换段（不删消息）+ 记一条换段 + 整轮重发，用户看不到失败条目；
//   · 预检拦截**不是重试**（请求根本没发出去）⇒ 不发 retry 事件、不记进 retries 账
//     （2026-12-22 用户报「每次发消息黄色 1/5 重试提示一闪而过」）；
//   · 真正的失败（gateway/500）仍广播「第 1/5 次重试」并记进 retries 账；
//   · 没带这个事实（别的失败）⇒ 不因为一句话就重试（认不出来别乱压）。
import { describe, expect, it } from 'vitest';

import type { RunOptions } from '@diy-agent/agent';
import { BASE_BACKOFF_MS, DEFAULT_MAX_STEPS, MAX_RETRIES, simpleCompactor } from '@diy-agent/agent';
import { TurnEngine, type SessionDeps, type SessionEvent, type Turn } from '@diy-agent/agent';
import type { AgentEvent, Bot, Item } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const BOT: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };

/** 一份能真的压出东西的种子（早期历史 + 工具输出） */
const SEED: NonNullable<ReturnType<NonNullable<SessionDeps['seed']>>> = {
    entries: [
        { message: { role: 'user' as const, content: '早期WorkItem' }, origin: 'public' as const, turn: 1 },
        {
            message: {
                role: 'assistant' as const,
                content: [{ type: 'tool-call' as const, toolCallId: 't1', toolName: 'read', input: {} }],
            },
            origin: 'self' as const,
            turn: 1,
        },
        {
            message: {
                role: 'tool' as const,
                content: [
                    {
                        type: 'tool-result' as const,
                        toolCallId: 't1',
                        toolName: 'read',
                        output: { type: 'text' as const, value: '工具输出'.repeat(500) },
                    },
                ],
            },
            origin: 'self' as const,
            turn: 1,
        },
        { message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: '结论' }] }, origin: 'self' as const, turn: 1 },
    ],
};

function makeSession(
    prefixTimes: number,
    opts: { flag?: boolean; gatewayTimes?: number; backoffMs?: number; emitBeforeFail?: boolean } = {},
) {
    const runs: RunOptions['messages'][] = [];
    const items: Item[] = [];
    const events: SessionEvent[] = [];
    const resets: string[] = [];
    let turn = 0;

    const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        const turnId = input.turnId ?? 'turn';
        runs.push(input.messages);
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        if (runs.length <= prefixTimes) {
            // 多步轮：本次尝试里先吐了字（attemptEmitted=true），后面某一步才被预检拦下
            if (opts.emitBeforeFail === true) {
                yield { seq: 1, type: 'text.delta', turnId, messageId: `msg-${runs.length}`, delta: '前面步骤的话' };
            }
            yield {
                seq: 2,
                type: 'run.failed',
                turnId,
                message: '缓存前缀预检未过（未发送）：params: reasoning_effort',
                ...(opts.flag === false ? {} : { prefixBreak: true as const }),
                facts: { origin: 'app', code: 'app/unknown', retryable: false } as never,
            };
            return;
        }
        if (opts.gatewayTimes !== undefined && runs.length <= prefixTimes + opts.gatewayTimes) {
            yield {
                seq: 2,
                type: 'run.failed',
                turnId,
                message: '上游服务端错误（500）',
                facts: { origin: 'gateway', code: 'gateway/500', retryable: true, httpStatus: 500 } as never,
            };
            return;
        }
        yield { seq: 2, type: 'text.delta', messageId: `msg-${runs.length}`, delta: `reply-${runs.length}` };
        input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: `reply-${runs.length}` }] }]);
        yield {
            seq: 3,
            type: 'run.finished',
            turnId,
            finishReason: 'stop',
            steps: 1,
            maxOutputTokens: input.maxOutputTokens ?? 0,
        };
        yield { seq: 4, type: 'run.completed', turnId };
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;

    const session = new TurnEngine({
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        bot: BOT,
        modelKey: 'm',
        seed: () => SEED,
        windowTokens: 1_000_000,
        compactor: simpleCompactor,
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        maxSteps: DEFAULT_MAX_STEPS,
        maxRetries: MAX_RETRIES,
        stallRetryBackoffMs: opts.backoffMs ?? BASE_BACKOFF_MS,
        run,
        onSegmentReset: (reason) => resets.push(reason),
    });
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
    });
    return { session, runs, items, events, resets };
}

describe('发前预检未过的自愈', () => {
    it('第一次被预检拦下 ⇒ 只换段（不删消息）+ 记一条换段 + 整轮重发，最终成功', async () => {
        const h = makeSession(1);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        // #321：不再做 0 轮强制压缩删历史 —— 重发用的消息数不变、不落自动压缩卡
        expect(h.runs[1]!.length).toBe(h.runs[0]!.length);
        expect(h.events.some((event) => event.type === 'compact')).toBe(false);
        // 记了换段（BotRuntime 的预检白名单靠它放行重发）
        expect(h.resets).toHaveLength(1);
        expect(h.resets[0]).toContain('缓存前缀预检未过');
        // 预检拦截不是重试：请求根本没发出去 ⇒ 不发 retry 事件、不记进重试账
        // （2026-12-22 用户报「每次发消息黄色 1/5 重试提示一闪而过」）
        const retries = h.events.flatMap((event) => (event.type === 'retry' ? [event.retry] : []));
        expect(retries).toHaveLength(0);
        // 最终收尾成功（失败条目没有冒出来）
        const ends = h.events.filter((event) => event.type === 'turn.end');
        expect(ends).toHaveLength(1);
        expect(ends[0]!.type === 'turn.end' && ends[0]!.result.failed).toBe(false);
        expect(ends[0]!.type === 'turn.end' ? ends[0]!.result.retries : undefined).toBeUndefined();
    });

    it('真正的失败重试仍广播「第 1/5 次重试」并记进 retries 账', async () => {
        const h = makeSession(0, { gatewayTimes: 1, backoffMs: 0 });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        const retries = h.events.flatMap((event) => (event.type === 'retry' ? [event.retry] : []));
        expect(retries).toHaveLength(1);
        expect(retries[0]!.attempt).toBe(1);
        expect(retries[0]!.max).toBe(MAX_RETRIES);
        expect(retries[0]!.reason).toBe('上游服务端错误');
        const ends = h.events.filter((event) => event.type === 'turn.end');
        expect(ends).toHaveLength(1);
        const fact = ends[0]!.type === 'turn.end' ? ends[0]!.result.retries : undefined;
        expect(fact?.used).toBe(1);
        expect(fact?.items).toHaveLength(1);
    });

    it('没有 prefixBreak 这个事实 ⇒ 不重试（认不出来别乱压）', async () => {
        const h = makeSession(1, { flag: false });
        await h.session.post({ messageId: 'm1', text: '继续干活' });
        expect(h.runs).toHaveLength(1);
        expect(h.resets).toHaveLength(0);
    });

    it('本轮已产出（多步轮的第 N 步）后才被预检拦下 ⇒ 仍然静默重建重发（请求没发出去，重发安全）', async () => {
        const h = makeSession(1, { emitBeforeFail: true });
        await h.session.post({ messageId: 'm1', text: '继续干活' });
        // 预检拦下的请求根本没到上游：此前步骤的产出已在 transcript 里，重建重发不会重复跑
        expect(h.runs).toHaveLength(2);
        expect(h.resets).toHaveLength(1);
        expect(h.resets[0]).toContain('缓存前缀预检未过');
        const ends = h.events.filter((event) => event.type === 'turn.end');
        expect(ends).toHaveLength(1);
        expect(ends[0]!.type === 'turn.end' && ends[0]!.result.failed).toBe(false);
    });

    it('重建预算耗尽 ⇒ 报错收尾；整个过程一条消息都不删（不再静默删历史）', async () => {
        const h = makeSession(99);
        await h.session.post({ messageId: 'm1', text: '继续干活' });
        // 初次 + MAX_PREFIX_REBUILDS 次重建，之后不再重发
        expect(h.runs.length).toBeGreaterThanOrEqual(2);
        const ends = h.events.filter((event) => event.type === 'turn.end');
        expect(ends).toHaveLength(1);
        expect(ends[0]!.type === 'turn.end' && ends[0]!.result.failed).toBe(true);
        // 没有任何一次重发被删短（不再有「兜底压缩」）
        for (const msgs of h.runs) expect(msgs.length).toBe(h.runs[0]!.length);
        expect(h.events.some((event) => event.type === 'compact')).toBe(false);
    });
});
