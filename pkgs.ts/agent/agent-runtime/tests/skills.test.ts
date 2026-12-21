// skills.test.ts —— 技能：快照清单 / skill.load 命令 / `/skill:<名>` 引用与注入。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentSkillContent } from '@diy-agent/agent-protocol';
import type { Bot } from '@diy-agent/agent';
import { createAgentRuntime, createSafeAgent, type AgentAdapter, type AgentSkillProvider } from '@diy-agent/agent-runtime';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';

const SKILLS: AgentSkillProvider = {
    list: () => [{ name: 'demo', desc: '演示技能', source: 'custom', userInvocable: true }],
    load: (name): AgentSkillContent | undefined =>
        name === 'demo'
            ? { name: 'demo', desc: '演示技能', source: 'custom', content: '回答开头写 [demo-skill]' }
            : undefined,
};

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

describe('skills：清单 / skill.load / /skill 引用', () => {
    it('snapshot 带 skills；skill.load 回 skill.loaded（未知技能回 error）', async () => {
        const runtime = createAgentRuntime({ agents: {}, skills: SKILLS });
        expect((await runtime.snapshot('t1')).skills).toEqual([
            { name: 'demo', desc: '演示技能', source: 'custom', userInvocable: true },
        ]);
        const loaded = await collect(
            runtime.command({ threadId: 't1', command: { type: 'skill.load', name: 'demo' } }),
        );
        expect(loaded).toEqual([
            {
                type: 'skill.loaded',
                name: 'demo',
                skill: { name: 'demo', desc: '演示技能', source: 'custom', content: '回答开头写 [demo-skill]' },
            },
        ]);
        const missing = await collect(
            runtime.command({ threadId: 't1', command: { type: 'skill.load', name: 'nope' } }),
        );
        expect(missing[0]).toMatchObject({ type: 'skill.loaded', name: 'nope', error: expect.stringContaining('nope') });
    });

    it('user.message 里的 /skill:<名> → user item.data.skills + 传给 adapter 的 input.skills', async () => {
        const seen: unknown[] = [];
        const adapter: AgentAdapter = {
            id: 'a',
            run(input) {
                seen.push(input.skills);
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
        const runtime = createAgentRuntime({ agents: { default: adapter }, skills: SKILLS });
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '/skill:demo 你好' } }));
        expect(seen[0]).toEqual([
            { name: 'demo', desc: '演示技能', source: 'custom', content: '回答开头写 [demo-skill]' },
        ]);
        const snapshot = await runtime.snapshot('t1');
        const user = snapshot.items.find((item) => item.type === 'chat' && item.author?.role === 'human');
        expect(user?.data?.['skills']).toEqual([
            { name: 'demo', desc: '演示技能', source: 'custom', content: '回答开头写 [demo-skill]' },
        ]);
    });
});

describe('safe-agent：技能索引 + 引用正文进 system；skill 工具可用', () => {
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

    it('system 含技能索引；/skill:demo 时含正文；工具表里有 skill', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        const runtime = createAgentRuntime({
            agents: {
                default: createSafeAgent({
                    pricing: builtinModelPricing(),
                    providerStrategies: builtinProviderStrategies(),
                    bot: BOT,
                    model,
                    skills: SKILLS,
                }),
            },
            skills: SKILLS,
        });
        await collect(runtime.command({ threadId: 'demo', command: { type: 'user.message', text: '/skill:demo 你好' } }));
        const call = model.doStreamCalls[0]!;
        const prompt = call.prompt as Array<{ role: string; content: unknown }>;
        const system = prompt.find((message) => message.role === 'system');
        const systemText = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
        expect(systemText).toContain('demo：演示技能');
        expect(systemText).toContain('回答开头写 [demo-skill]');
        expect(call.tools?.some((tool) => tool.name === 'skill')).toBe(true);
    });
});
