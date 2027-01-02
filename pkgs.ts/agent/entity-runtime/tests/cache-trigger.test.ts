// cache-trigger.test.ts —— 缓存过期触发的行为测试（不止纯函数）。
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import type { ModelMessage } from 'ai';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';
import { HUMAN, makeChat, sleep, waitFor } from './support/harness';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function stream(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult {
    return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
            },
        }),
    };
}

const textReply = () =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'done' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);

const toolCallReply = (callId: string) =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: callId, toolName: 'echo' },
        { type: 'tool-input-delta', id: callId, delta: '{}' },
        { type: 'tool-input-end', id: callId },
        { type: 'tool-call', toolCallId: callId, toolName: 'echo', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000',
    persona: '测试',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

const tools = { echo: tool({ description: 'echo', inputSchema: z.object({}), execute: async () => 'ok' }) };

describe('缓存过期触发', () => {
    it('agent 每步判定：idle ≥ TTL 且上下文够大 → onWatermark(cache-expired) 只触发一次', async () => {
        let call = 0;
        const kinds: string[] = [];
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(call++ === 0 ? toolCallReply('c1') : textReply()),
        });
        const messages: ModelMessage[] = [{ role: 'user', content: 'hi' }];
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages,
            signal: new AbortController().signal,
            tools,
            windowTokens: 1_000_000,
            cacheTtlMsOf: () => 1_000,
            initialLastRequestEndedAt: Date.now() - 2_000,
            cacheCompactMinTokens: 1,
            onWatermark: async (kind) => {
                kinds.push(kind);
            },
        })) {
            /* 吃完 */
        }
        expect(model.doStreamCalls.length).toBe(2);
        expect(kinds).toEqual(['cache-expired']);
    });

    it('turn-engine 轮首缓存过期压一次，同轮 step 0 不重复压（reason/source 正确）', async () => {
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 1,
            cacheCompactMinTokens: 1,
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compactsOf = () =>
            h
                .items()
                .map((item) => (item.type === 'notice' ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact : undefined))
                .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compactsOf()).toHaveLength(0);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = compactsOf();
        expect(compacts).toHaveLength(1);
        expect(compacts[0]?.reason).toContain('缓存 TTL');
        expect(compacts[0]?.reasonCode).toBe('cache-ttl-estimated');
        expect(compacts[0]?.source).toBe('cache-state');
        // 决策数据进卡（#321 §4.4）：idle / ttl / ttlSource / providerTtl
        const data = compacts[0]?.data as Record<string, unknown> | undefined;
        expect(data?.ttlMs).toBe(1);
        expect(data?.ttlSource).toBe('estimated');
        expect(typeof data?.idleMs).toBe('number');
    });

    it('命中率降幅边缘（f(gap) ≥ p*）→ 轮首压缩，原因码 cache-hit-drop + 数据入卡', async () => {
        const facts = {
            ttlMs: 60_000,
            source: 'estimated' as const,
            provider: 'stub',
            estimated: true,
            observations: 200,
            incidents: 2,
            fallbackMs: 24 * 60 * 60_000,
            lowerMs: 5 * 60_000,
            missProbAt: () => 0.25,
            bucketHitRateAt: () => 0.75,
            targetFailRate: 0.1,
        };
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 60_000,
            cacheTtlFactsOf: () => facts,
            cacheCompactMinTokens: 1,
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = h
            .items()
            .map((item) =>
                item.type === 'notice'
                    ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                    : undefined,
            )
            .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compacts).toHaveLength(1);
        expect(compacts[0]?.reasonCode).toBe('cache-hit-drop');
        expect(compacts[0]?.reason).toContain('命中率降幅');
        const data = compacts[0]?.data as Record<string, unknown>;
        expect(data.missProb).toBe(0.25);
        expect(data.bucketHitRate).toBe(0.75);
        expect(data.missProbThreshold).toBe(0.1);
        expect((data.providerTtl as Record<string, unknown>).incidents).toBe(2);
    });

    it('缓存 TTL 走兜底（无历史数据）→ 原因码 cache-ttl-fallback', async () => {
        const facts = {
            ttlMs: 1,
            source: 'fallback' as const,
            provider: 'stub',
            estimated: false,
            observations: 0,
            incidents: 0,
            fallbackMs: 1,
            lowerMs: 5 * 60_000,
            missProbAt: () => undefined,
            bucketHitRateAt: () => undefined,
            targetFailRate: 0.1,
        };
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 1,
            cacheTtlFactsOf: () => facts,
            cacheCompactMinTokens: 1,
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = h
            .items()
            .map((item) =>
                item.type === 'notice'
                    ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                    : undefined,
            )
            .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compacts).toHaveLength(1);
        expect(compacts[0]?.reasonCode).toBe('cache-ttl-fallback');
        expect(compacts[0]?.reason).toContain('兜底');
        expect((compacts[0]?.data as Record<string, unknown>).ttlSource).toBe('fallback');
    });

    it('idle 起点用请求**结束**时刻（#321）：请求本身耗掉的时长不算缓存空闲', async () => {
        let call = 0;
        const kinds: string[] = [];
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: async () => {
                const n = call++;
                // 第一次请求本身耗时 600ms（> TTL 500ms）：拿「请求开始」算就会误判为缓存过期
                if (n === 0) {
                    await sleep(600);
                    return toolCallReply('c1');
                }
                return textReply();
            },
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: 'hi' }],
            signal: new AbortController().signal,
            tools,
            windowTokens: 1_000_000,
            cacheTtlMsOf: () => 500,
            cacheCompactMinTokens: 1,
            onWatermark: async (kind) => {
                kinds.push(kind);
            },
        })) {
            /* 吃完 */
        }
        expect(model.doStreamCalls.length).toBe(2);
        expect(kinds).toEqual([]);
    });

    it('工具执行耗时让 idle ≥ TTL ⇒ 仍然触发 cache-expired（按结束时刻算）', async () => {
        let call = 0;
        const kinds: string[] = [];
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(call++ === 0 ? toolCallReply('c1') : textReply()),
        });
        const slowTools = {
            echo: tool({
                description: 'echo',
                inputSchema: z.object({}),
                execute: async () => {
                    await sleep(600);
                    return 'ok';
                },
            }),
        };
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: 'hi' }],
            signal: new AbortController().signal,
            tools: slowTools,
            windowTokens: 1_000_000,
            cacheTtlMsOf: () => 500,
            cacheCompactMinTokens: 1,
            onWatermark: async (kind) => {
                kinds.push(kind);
            },
        })) {
            /* 吃完 */
        }
        expect(model.doStreamCalls.length).toBe(2);
        expect(kinds).toEqual(['cache-expired']);
    });

    it('跨轮（停了很久的新一轮）自动压缩（Work #348 u4）：idle ≥ TTL 且上下文 ≥100k 才命中；默认找回记忆（不调 LLM）', async () => {
        // 不传 cacheCompactMinTokens ⇒ 默认 100_000（CACHE_COMPACT_MIN_TOKENS）；TTL 1ms ⇒ 空闲 10ms 就超
        const h = await makeChat({ realAgent: true, mockReply: 'ok', cacheTtlMsOf: () => 1 });
        const compactsOf = () =>
            h
                .items()
                .map((item) =>
                    item.type === 'notice'
                        ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                        : undefined,
                )
                .filter((c): c is Record<string, unknown> => c !== undefined);
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        // 空闲够久但上下文只有几 tok（< 100k）⇒ 不触发（Cache-ttl 要「idle ≥ TTL 且 tokens ≥ 100k」两条同时成立）
        expect(compactsOf()).toHaveLength(0);

        // 堆过 100k token（CJK 1 字 ≈ 1 token）→ 下一轮轮首命中 cache-ttl
        await h.chat.say({ text: '字'.repeat(110_000), author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 20_000);
        await sleep(10);
        await h.chat.say({ text: '最后一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 20_000);
        const compacts = compactsOf();
        expect(compacts).toHaveLength(1);
        expect(compacts[0]?.reasonCode).toBe('cache-ttl-estimated');
        // 默认 strategy = fold（找回记忆）：simple-drop —— 不调 LLM，没有摘要（不会因 auto 烧钱）
        const events = (await h.chat.sessionInfo())?.compactions ?? [];
        expect(events).toHaveLength(1);
        expect(events[0]?.strategy).toBe('simple-drop');
        expect(events[0]?.summarized).toBe(false);
        expect(events[0]?.summaryUsage).toBeUndefined();
        expect(events[0]?.summary).toBeUndefined();
        expect(compacts[0]?.summary).toBeUndefined();
    }, 30_000);
});
