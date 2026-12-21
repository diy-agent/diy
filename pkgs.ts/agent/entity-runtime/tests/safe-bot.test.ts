// safe-bot.test.ts —— 安全模式（内存）Bot：@diy-agent/agent 的公开 lib 装配面。
//
// 这里钉的是「别的 app 也能用」的判据（不经过 diy2 的迁移页）：
//   ① 身份 / 发言人 / 工具 / 上下文全部由宿主注入 —— 换个宿主（自定义 bot 身份 + human）照样成立；
//   ② 不碰任何存储：只依赖模型实例（或 modelKey 走 model-runtime 的模型配置）；
//   ③ 历史续接、界面回放、失败回滚、空话不跑模型，是 lib 自己保证的。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createSafeBot, DEFAULT_SAFE_HUMAN, safeBotAvailability, type Author, type Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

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

/** 问答式 mock：第 n 次调用按顺序回 replies[n] */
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

/** prompt 里的 content 可能是字符串或 parts 数组，取其文本 */
function textOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part) => (part as { type?: string; text?: string }).text ?? '').join('');
}

/** 另一个 app 的 bot 身份（不是迁移页的 MIGRATE_BOT） */
const APP_BOT: Bot = {
    id: 'demo-bot',
    name: '演示助手',
    color: '#123456',
    persona: '你在一个单页演示里，回答要短。',
    modelKey: '',
};

const APP_HUMAN: Author = { id: 'human:guest', name: '访客', color: '#888', role: 'human' };

describe('createSafeBot：安全模式（内存）bot', () => {
    it('宿主注入身份 / 发言人 / 工具 / 上下文；历史续接 + 界面回放', async () => {
        const model = scriptedModel([
            () => toolCallReply('lookup'),
            () => textReply('查到值是 42'),
            () => textReply('还是 42'),
        ]);
        const bot = createSafeBot({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: APP_BOT,
            human: APP_HUMAN,
            tools: {
                lookup: tool({
                    description: '查一个值',
                    inputSchema: z.object({}),
                    execute: async () => ({ value: 42 }),
                }),
            },
            toolsHint: { lookup: '查值用 lookup' },
            context: () => '当前是单页演示态。',
            model,
        });

        const first = await bot.say('查一下值', new AbortController().signal);
        expect(first.failed).toBeUndefined();
        expect(first.text).toBe('查到值是 42');

        // 第一轮第二个模型请求：system 里带宿主注入的 context 与身份人设；工具返回进 prompt
        const prompt = model.doStreamCalls[1]!.prompt as Array<{ role: string; content: unknown }>;
        const system = prompt.find((message) => message.role === 'system');
        expect(textOf(system?.content)).toContain('当前是单页演示态。');
        expect(textOf(system?.content)).toContain('你在一个单页演示里，回答要短。');
        expect(JSON.stringify(prompt)).toContain('42');

        // 人说的话包成信封，from 是宿主指定的发言人（不是硬编码的 human:我）
        const user = prompt.find((message) => message.role === 'user');
        const envelope = load(textOf(user?.content)) as { chat?: Array<{ from: string; text: string }> };
        // 信封的 from 是发言人的 @ 键（chatItemOf 用 name 派生）；这里换成了宿主的发言人，
        // 不再是默认的 human:我
        expect(envelope.chat).toEqual([{ from: 'human:访客', text: '查一下值' }]);

        // 第二句：历史里带着上一轮（2 条 user + 1 轮 assistant + tool）
        const second = await bot.say('再说一遍', new AbortController().signal);
        expect(second.text).toBe('还是 42');
        const secondPrompt = model.doStreamCalls[2]!.prompt as Array<{ role: string }>;
        expect(secondPrompt.filter((message) => message.role === 'user')).toHaveLength(2);

        expect(bot.turns).toEqual([
            { role: 'human', text: '查一下值' },
            { role: 'bot', text: '查到值是 42' },
            { role: 'human', text: '再说一遍' },
            { role: 'bot', text: '还是 42' },
        ]);
    });

    it('这一轮失败：原因带回，历史回滚到这一句之前（不 poison 下一句）', async () => {
        const failing = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.reject(new Error('网关 500')),
        });
        const bot = createSafeBot({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: APP_BOT,
            human: DEFAULT_SAFE_HUMAN,
            model: failing,
        });

        const reply = await bot.say('在吗？', new AbortController().signal);
        expect(reply.failed).toBeDefined();
        expect(bot.history).toHaveLength(0);
        expect(bot.turns).toEqual([]);
    });

    it('空话不跑模型；reset 清空对话', async () => {
        const model = scriptedModel([() => textReply('收到')]);
        const bot = createSafeBot({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: APP_BOT,
            human: DEFAULT_SAFE_HUMAN,
            model,
        });

        expect(await bot.say('   ', new AbortController().signal)).toEqual({ text: '' });
        expect(model.doStreamCalls).toHaveLength(0);

        await bot.say('你好', new AbortController().signal);
        expect(bot.turns).toHaveLength(2);
        bot.reset();
        expect(bot.turns).toEqual([]);
        expect(bot.history).toEqual([]);
    });

    it('可带初始 history / turns（宿主恢复上一次内存对话）', async () => {
        const model = scriptedModel([() => textReply('继续')]);
        const bot = createSafeBot({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: APP_BOT,
            human: DEFAULT_SAFE_HUMAN,
            model,
            turns: [
                { role: 'human', text: '上一句' },
                { role: 'bot', text: '上一答' },
            ],
        });
        await bot.say('下一句', new AbortController().signal);
        expect(bot.turns).toHaveLength(4);
        expect(bot.turns[0]).toEqual({ role: 'human', text: '上一句' });
    });
});

describe('safeBotAvailability：只看模型配置（不碰库）', () => {
    it('没有数据根 / 没有 defaultModel 时给出原因', async () => {
        const noHome = safeBotAvailability({});
        expect(noHome.available).toBe(false);
        expect(noHome.reason).toBeDefined();
    });
});
