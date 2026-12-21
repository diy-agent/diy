// compact.test.ts —— 历史压缩：compactItems 纯函数 + compact 命令 + context.usage + 自动水位。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentItem } from '@diy-agent/agent-protocol';
import { compactItems, createAgentRuntime, createSafeAgent, type AgentAdapter } from '@diy-agent/agent-runtime';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function textModel(): MockLanguageModelV3 {
    return new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'm',
        doStream: () =>
            Promise.resolve({
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                    start(controller) {
                        for (const part of [
                            { type: 'stream-start', warnings: [] },
                            { type: 'text-start', id: 't' },
                            { type: 'text-delta', id: 't', delta: '好' },
                            { type: 'text-end', id: 't' },
                            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
                        ] as LanguageModelV3StreamPart[]) {
                            controller.enqueue(part);
                        }
                        controller.close();
                    },
                }),
            } as LanguageModelV3StreamResult),
    });
}

const BOT = { id: 'b', name: 'B', color: '#000', persona: '', modelKey: '' };

function collect(observable: ReturnType<ReturnType<typeof createAgentRuntime>['command']>): Promise<AgentEvent[]> {
    return new Promise((resolve, reject) => {
        const events: AgentEvent[] = [];
        observable.subscribe({
            next: (event) => events.push(event),
            error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
            complete: () => resolve(events),
        });
    });
}

const chat = (id: string, role: 'human' | 'bot', seq: number): AgentItem => ({
    id,
    seq,
    at: seq,
    type: 'chat',
    author: { id: role, name: role, role },
    text: id,
});

describe('compactItems', () => {
    it('保留最近 keepTurns 轮 chat；更早的折叠为摘要；非 chat 条目保留', () => {
        const items: AgentItem[] = [
            chat('h1', 'human', 1),
            chat('b1', 'bot', 2),
            { id: 'step-1', seq: 3, at: 3, type: 'step', data: {} },
            chat('h2', 'human', 4),
            chat('b2', 'bot', 5),
            chat('h3', 'human', 6),
            chat('b3', 'bot', 7),
        ];
        const result = compactItems(items, { keepTurns: 2 });
        expect(result.dropped).toBe(2);
        expect(result.items[0]!.type).toBe('compact');
        expect(result.items[0]!.text).toContain('2 条');
        expect(result.items.filter((i) => i.type === 'chat').map((i) => i.id)).toEqual(['h2', 'b2', 'h3', 'b3']);
        expect(result.items.some((i) => i.id === 'step-1')).toBe(true);
        expect(compactItems(items, { keepTurns: 5 }).dropped).toBe(0);
    });

    it('keepTurns = 0 折叠全部 chat，只留摘要（含只有一轮对话时）', () => {
        const items: AgentItem[] = [chat('h1', 'human', 1), chat('b1', 'bot', 2)];
        const result = compactItems(items, { keepTurns: 0 });
        expect(result.dropped).toBe(2);
        expect(result.items).toHaveLength(1);
        expect(result.items[0]!.type).toBe('compact');
    });
});

describe('runtime：compact 命令 + context.usage + 自动水位', () => {
    it('compact 命令：折叠历史并落库（snapshot 摘要 + 保留），emit item + notice', async () => {
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model: textModel(),
                }),
            },
        });
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '第一问' } }));
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '第二问' } }));

        const events = await collect(runtime.command({ threadId: 't1', command: { type: 'compact', keepTurns: 1 } }));
        expect(events.some((event) => event.type === 'item' && event.item.type === 'compact')).toBe(true);
        expect(events.some((event) => event.type === 'notice' && event.kind === 'compacted')).toBe(true);

        const snapshot = await runtime.snapshot('t1');
        expect(snapshot.items[0]!.type).toBe('compact');
        const texts = snapshot.items.filter((i) => i.type === 'chat').map((i) => i.text);
        expect(texts).toEqual(['第二问', '好']);
    });

    it('safe-agent 产出 context.usage（tokens = 最后一步 inputTokens）', async () => {
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model: textModel(),
                }),
            },
        });
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'user.message', text: '在吗' } }),
        );
        const ctx = events.find((event) => event.type === 'context.usage');
        expect(ctx?.type === 'context.usage' && ctx.tokens).toBe(10);
    });

    it('自动水位：上一步 context tokens ≥ triggerTokens → 下一次 user.message 前自动折叠', async () => {
        const adapter: AgentAdapter = {
            id: 'a',
            run(input) {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => {
                            observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                            observer.next?.({ type: 'context.usage', runId: input.runId, tokens: 100 });
                            observer.complete?.();
                        });
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({ agents: { default: adapter }, compact: { triggerTokens: 50, keepTurns: 1 } });
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '一' } }));
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '二' } }));
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'user.message', text: '三' } }),
        );
        expect(
            events.some((event) => event.type === 'notice' && event.kind === 'compacted' && event.text.includes('自动折叠')),
        ).toBe(true);
        const snapshot = await runtime.snapshot('t1');
        expect(snapshot.items.some((item) => item.type === 'compact')).toBe(true);
    });
});

describe('compact reset', () => {
    it('compact reset: true → 清空上下文并提示已清零', async () => {
        const adapter: AgentAdapter = {
            id: 'a',
            run(input) {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => {
                            observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                            observer.complete?.();
                        });
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }));
        expect((await runtime.snapshot('t1')).items.length).toBeGreaterThan(0);
        const events = await collect(runtime.command({ threadId: 't1', command: { type: 'compact', reset: true } }));
        expect(events.some((event) => event.type === 'notice' && event.kind === 'reset')).toBe(true);
        expect((await runtime.snapshot('t1')).items).toEqual([]);
    });
});
