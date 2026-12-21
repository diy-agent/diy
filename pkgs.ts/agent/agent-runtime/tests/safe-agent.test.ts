// safe-agent.test.ts —— createSafeAgent：安全模式（内存）Bot 接进 runtime 的端到端。
//
// 钉三件事：
//   ① 真跑 runAgent（MockLanguageModelV3）：text.delta / assistant 条目 / run.finished；
//   ② 宿主注入工具 → tool.call / tool.result，且工具返回进第二次模型请求；
//   ③ 历史续接：第二轮发给模型的消息带着上一轮的 user + assistant（来自 store 的条目）。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import type { Bot } from '@diy-agent/agent';
import { createAgentRuntime, createSafeAgent } from '@diy-agent/agent-runtime';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';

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

function textReply(text: string): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);
}

function toolCallReply(toolName: string, input: Record<string, unknown> = {}): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 'c1', toolName },
        { type: 'tool-input-delta', id: 'c1', delta: JSON.stringify(input) },
        { type: 'tool-input-end', id: 'c1' },
        { type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify(input) },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);
}

function scriptedModel(replies: Array<() => LanguageModelV3StreamResult>): MockLanguageModelV3 {
    let index = 0;
    return new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'm',
        doStream: () => {
            const reply = replies[Math.min(index, replies.length - 1)]!;
            index += 1;
            return Promise.resolve(reply());
        },
    });
}

const BOT: Bot = {
    id: 'demo-bot',
    name: '演示助手',
    color: '#123456',
    persona: '你在一个单页演示里，回答要短。',
    modelKey: '',
};

function collect(
    runtime: ReturnType<typeof createAgentRuntime>,
    threadId: string,
    text: string,
): Promise<AgentEvent[]> {
    return new Promise((resolve, reject) => {
        const events: AgentEvent[] = [];
        runtime
            .command({ threadId, command: { type: 'user.message', text } })
            .subscribe({
                next: (event) => events.push(event),
                error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
                complete: () => resolve(events),
            });
    });
}

describe('createSafeAgent + createAgentRuntime（安全模式：内存 store）', () => {
    it('真跑一轮：text.delta → assistant 条目（author 用 bot 身份）→ run.finished', async () => {
        const model = scriptedModel([() => textReply('你好，我在')]);
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    context: () => '当前是演示态。',
                }),
            },
        });
        const events = await collect(runtime, 'demo', '在吗');

        // progress / turn.usage 是轮内递减节流的遥测（UI 状态行 / 实时花费用），单独验；内容事件按固定顺序
        const contentTypes = events
            .map((event) => event.type)
            .filter((type) => type !== 'progress' && type !== 'turn.usage');
        expect(contentTypes).toEqual([
            'item', // user 条目
            'run.started',
            'text.delta',
            'context.usage', // 上下文占用（最后一步 inputTokens）
            'item', // step 明细（执行视图）
            'item', // assistant 条目
            'run.finished',
        ]);
        const progress = events.filter((event) => event.type === 'progress');
        expect(progress.length).toBeGreaterThan(0);
        expect(progress[0]!.type === 'progress' && progress[0]!.awaiting).toBe('model-first');
        expect(progress.some((event) => event.type === 'progress' && event.alive)).toBe(true);
        const usage = events.filter((event) => event.type === 'turn.usage');
        expect(usage.length).toBe(1);
        expect(usage[0]!.type === 'turn.usage' && usage[0]!.running?.usage.inputTokens).toBeGreaterThan(0);
        const textDelta = events.find((event) => event.type === 'text.delta');
        expect(textDelta?.type === 'text.delta' && textDelta.delta).toBe('你好，我在');

        const snapshot = await runtime.snapshot('demo');
        const chatItems = snapshot.items.filter((item) => item.type === 'chat');
        expect(chatItems.map((item) => item.text)).toEqual(['在吗', '你好，我在']);
        expect(chatItems[1]!.author).toEqual({ id: 'demo-bot', name: '演示助手', color: '#123456', role: 'bot' });
        // 条目间夹着 step 明细（执行视图）
        expect(snapshot.items.some((item) => item.type === 'step')).toBe(true);

        // 第一份 system：宿主注入的 context + 身份（vars.identity）
        const prompt = model.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
        const system = prompt.find((message) => message.role === 'system');
        const systemText = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
        expect(systemText).toContain('当前是演示态。');
        expect(systemText).toContain('演示助手');
    });

    it('宿主注入的工具：tool.call / tool.result，工具返回进第二次模型请求', async () => {
        const model = scriptedModel([() => toolCallReply('lookup'), () => textReply('查到 42')]);
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    tools: {
                        lookup: tool({
                            description: '查一个值',
                            inputSchema: z.object({}),
                            execute: async () => ({ value: 42 }),
                        }),
                    },
                    toolsHint: { lookup: '查值用 lookup' },
                }),
            },
        });
        const events = await collect(runtime, 'demo', '查一下');

        const toolCall = events.find((event) => event.type === 'tool.call');
        expect(toolCall?.type === 'tool.call' && toolCall.name).toBe('lookup');
        const toolResult = events.find((event) => event.type === 'tool.result');
        expect(toolResult?.type === 'tool.result' && toolResult.isError).toBeUndefined();
        expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('42');
    });

    it('第二轮历史续接：发给模型的消息带着上一轮 user + assistant', async () => {
        const model = scriptedModel([() => textReply('第一答'), () => textReply('第二答')]);
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                }),
            },
        });
        await collect(runtime, 'demo', '第一问');
        await collect(runtime, 'demo', '第二问');

        const secondPrompt = model.doStreamCalls[1]!.prompt as Array<{ role: string }>;
        expect(secondPrompt.filter((message) => message.role === 'user')).toHaveLength(2);
        expect(secondPrompt.filter((message) => message.role === 'assistant')).toHaveLength(1);
    });

    it('模型失败：流以 run.failed 收尾（不是静默完成）', async () => {
        const failing = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.reject(new Error('网关 500')),
        });
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model: failing,
                }),
            },
        });
        const events = await collect(runtime, 'demo', '在吗');
        const failed = events.find((event) => event.type === 'run.failed');
        expect(failed?.type === 'run.failed' && failed.message).toContain('500');
        const snapshot = await runtime.snapshot('demo');
        // user + error 条目（失败没有 assistant 条目，但 error 条目落 store：刷新后失败仍可见）
        expect(snapshot.items).toHaveLength(2);
        expect(snapshot.items[1]?.type).toBe('error');
        expect(snapshot.items[1]?.text).toContain('500');
    });

    it('每步明细：step 条目（step 序号 / usage / status）落进 store，snapshot 读得到', async () => {
        const model = scriptedModel([() => textReply('好')]);
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                }),
            },
        });
        await collect(runtime, 'demo', '你好');
        const snapshot = await runtime.snapshot('demo');
        const steps = snapshot.items.filter((item) => item.type === 'step');
        expect(steps).toHaveLength(1);
        expect(steps[0]!.id).toMatch(/^step-/);
        const info = steps[0]!.data?.['stepInfo'] as
            | { step?: number; status?: string; usage?: { inputTokens?: number; outputTokens?: number } }
            | undefined;
        expect(info?.step).toBe(0);
        expect(info?.status).toBe('ok');
        expect(info?.usage?.inputTokens).toBe(10);
        expect(info?.usage?.outputTokens).toBe(5);
    });
});

describe('safe-agent：model.set 的 reasoningEffort 透传到模型请求', () => {
    it('model.set reasoningEffort=high → providerOptions 里带上（键 = provider）', async () => {
        const seen: Array<Record<string, unknown> | undefined> = [];
        const model = new MockLanguageModelV3({
            provider: 'p',
            modelId: 'm',
            doStream: (options) => {
                seen.push(options.providerOptions as Record<string, unknown> | undefined);
                return Promise.resolve(textReply('ok'));
            },
        });
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    modelKey: 'acc@p/m',
                    model,
                }),
            },
            models: [{ modelKey: 'acc@p/m', provider: 'p', account: 'acc', model: 'm', efforts: ['low', 'high'] }],
        });
        await new Promise<void>((resolve, reject) => {
            runtime
                .command({ threadId: 'demo', command: { type: 'model.set', modelKey: 'acc@p/m', reasoningEffort: 'high' } })
                .subscribe({ complete: () => resolve(), error: reject });
        });
        await collect(runtime, 'demo', '在吗');
        expect(seen[0]).toEqual({ p: { reasoningEffort: 'high' } });
    });
});
