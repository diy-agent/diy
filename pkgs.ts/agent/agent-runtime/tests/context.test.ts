// context.test.ts —— 结构化上下文：YAML 信封 / vars 步间增量 / 快照 / safe-agent 注入。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import type { Bot } from '@diy-agent/agent';
import { createAgentContext, createAgentRuntime, createSafeAgent, type AgentAdapter } from '@diy-agent/agent-runtime';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';

function collect(events$: ReturnType<ReturnType<typeof createAgentRuntime>['command']>): Promise<AgentEvent[]> {
    return new Promise((resolve, reject) => {
        const events: AgentEvent[] = [];
        events$.subscribe({
            next: (event) => events.push(event),
            error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
            complete: () => resolve(events),
        });
    });
}

describe('createAgentContext（结构化上下文机制）', () => {
    it('system 是 YAML 信封（help + vars）；值变化 → step 有增量，commit 后无增量', () => {
        let n = 1;
        const ctx = createAgentContext({
            sections: [
                { key: 'identity', help: { type: 'string', desc: '身份' }, value: () => '你是助手' },
                { key: 'counter', value: () => ({ n }) },
            ],
        });
        const system = ctx.system();
        expect(system).toContain('vars:');
        expect(system).toContain('你是助手');
        expect(system).toContain('counter');
        expect(system).toContain('n: 1');

        n = 2;
        const delta = ctx.step();
        expect(delta).toContain('counter');
        expect(delta).toContain('n: 2');
        ctx.commit();
        expect(ctx.step()).toBe('');
        expect(ctx.snapshot()).toMatchObject({ identity: '你是助手', counter: { n: 2 } });

        ctx.reset();
        expect(ctx.snapshot()).toBeUndefined();
    });

    it('runtime：snapshot.context + 每轮结束发 context.changed', async () => {
        let vars = { count: 0 };
        const adapter: AgentAdapter = {
            id: 'a',
            run(input) {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => {
                            vars = { count: vars.count + 1 };
                            observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                            observer.complete?.();
                        });
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({
            agents: { default: adapter },
            context: () => ({ vars, mounts: { 'skill:demo': { desc: '演示' } } }),
        });
        const snap0 = await runtime.snapshot('t1');
        expect(snap0.context).toEqual({ vars: { count: 0 }, mounts: { 'skill:demo': { desc: '演示' } } });
        const events = await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }));
        const changed = events.find((event) => event.type === 'context.changed');
        expect(changed).toEqual({
            type: 'context.changed',
            context: { vars: { count: 1 }, mounts: { 'skill:demo': { desc: '演示' } } },
        });
        expect((await runtime.snapshot('t1')).context?.vars).toEqual({ count: 1 });
    });
});

describe('safe-agent：contextSession 注入 system YAML 信封', () => {
    const usage: LanguageModelV3Usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    function textReply(text: string): LanguageModelV3StreamResult {
        const parts: LanguageModelV3StreamPart[] = [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: text },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
        ];
        return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
                start(controller) {
                    for (const part of parts) controller.enqueue(part);
                    controller.close();
                },
            }),
        };
    }
    const BOT: Bot = { id: 'demo-bot', name: '演示助手', color: '#123456', persona: '回答短。', modelKey: '' };

    it('system 里有 vars.identity / cwd；不再重复注入纯文本 identity', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        const contextSession = createAgentContext({
            sections: [
                { key: 'identity', value: () => '你是演示助手（来自 vars）' },
                { key: 'cwd', value: () => ({ path: '/tmp/demo' }) },
            ],
        });
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    contextSession,
                }),
            },
        });
        await collect(runtime.command({ threadId: 'demo', command: { type: 'user.message', text: '你好' } }));
        const prompt = model.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
        const system = prompt.find((message) => message.role === 'system');
        const systemText = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
        expect(systemText).toContain('vars:');
        expect(systemText).toContain('你是演示助手（来自 vars）');
        expect(systemText).toContain('/tmp/demo');
    });
});
