// 变量增量属于**模型步**，不属于「谁触发了这一轮」：prepareStep 每一步取一次。
//
// 用 MockLanguageModelV3 跑真实的 streamText 循环：第一模型步发 tool call，第二步收尾。
// 断言口径 = 上游实际收到的 prompt（`model.doStreamCalls[i].prompt`），不是内部函数。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool, type ModelMessage } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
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

const textReply = (text: string) =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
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
    color: '#000000',
    persona: '测试',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

const tools = {
    echo: tool({
        description: 'echo',
        inputSchema: z.object({}),
        execute: async () => 'ok',
    }),
};

describe('runAgent：每步取一次变量增量', () => {
    it('首个模型步与工具后的下一步都带各自的增量；每步成功收尾才 commit', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                const reply = call === 0 ? toolCallReply('c1') : textReply('done');
                call += 1;
                return Promise.resolve(reply);
            },
        });

        const deltas = ['vars:\n  task.body: 第一版', 'vars:\n  task.body: 第二版'];
        let deltaAt = 0;
        let commits = 0;

        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
            takeDelta: () => deltas[Math.min(deltaAt++, deltas.length - 1)]!,
            commitDelta: () => {
                commits += 1;
            },
        })) {
            /* 吃完 */
        }

        expect(model.doStreamCalls.length).toBe(2);
        const first = model.doStreamCalls[0]!.prompt;
        const second = model.doStreamCalls[1]!.prompt;
        expect(JSON.stringify(first.at(-1))).toContain('第一版');
        expect(JSON.stringify(second.at(-1))).toContain('第二版');
        // 两个模型步各 commit 一次（失败/重试不会走到这里）
        expect(commits).toBe(2);
    });

    it('探针：注入的 vars 增量随本步进 transcript，换轮重建 messages 仍能重放且只有一份', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: (() => {
                let call = 0;
                return () => {
                    const reply = call === 0 ? toolCallReply('c1') : textReply('done');
                    call += 1;
                    return Promise.resolve(reply);
                };
            })(),
        });
        const deltas = ['vars:\n  task.body: 第一版', 'vars:\n  task.body: 第二版'];
        let deltaAt = 0;
        /** 模拟 TurnEngine 的 produced：整个 transcript 就是 onStepTranscript 的交集 */
        const transcript: ModelMessage[] = [];
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
            takeDelta: () => deltas[Math.min(deltaAt++, deltas.length - 1)]!,
            commitDelta: () => {},
            onStepTranscript: (added) => {
                transcript.push(...added);
            },
        })) {
            /* 吃完 */
        }
        // 关键回归：注入的 vars 增量 user 消息必须出现在 transcript 里（否则下一轮重建 messages 就丢了）
        const deltaTexts = transcript
            .filter((message) => message.role === 'user')
            .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
        expect(deltaTexts).toEqual(deltas);

        // 换轮重建：transcript + 新的人话 → 两个增量仍在 prompt 里（各一份）
        const model2 = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(textReply('next')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model: model2,
            messages: [
                { role: 'user', content: '开始' },
                ...transcript,
                { role: 'user', content: '下一轮' },
            ],
            signal: new AbortController().signal,
            takeDelta: () => '',
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const promptJson = JSON.stringify(model2.doStreamCalls[0]!.prompt);
        expect(promptJson.split('第一版').length - 1).toBe(1);
        expect(promptJson.split('第二版').length - 1).toBe(1);
    });

    it('增量为空 ⇒ 不追加消息（前缀缓存不动）', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(textReply('done')),
        });
        const before = model.doStreamCalls.length;
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            takeDelta: () => '',
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const call = model.doStreamCalls[before]!;
        // system + 原来那条 user；没有额外的空信封
        expect(call.prompt).toHaveLength(2);
    });

    it('失败步的 vars 增量也落 transcript 并 commit（换轮重建前缀不断）', async () => {
        const delta = 'vars:\n  task.body: 第一版';
        let committed = 0;
        const transcript: ModelMessage[] = [];
        const infos: Array<{ contextDelta?: ModelMessage } | undefined> = [];
        // 第 1 次尝试：首步模型直接 reject（没走到 onStepFinish）
        const failing = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.reject(Object.assign(new Error('EPIPE'), { name: 'AI_APICallError' })),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model: failing,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            takeDelta: () => (committed === 0 ? delta : ''),
            commitDelta: () => {
                committed += 1;
            },
            onStepTranscript: (added, info) => {
                transcript.push(...added);
                infos.push(info);
            },
        })) {
            /* 吃完 */
        }
        // 2026-12-19：失败步发出去的那份增量必须落 transcript 并推进 cursor
        // （否则下一轮重建 messages 少了它，前缀从它那一条起全变、全价重算）
        expect(committed).toBe(1);
        expect(transcript).toHaveLength(1);
        // 宿主靠 info.contextDelta 认出那条增量消息（标 verbatim 用的）
        const deltaInfo = infos.find((info) => info?.contextDelta !== undefined);
        expect(deltaInfo?.contextDelta).toBe(transcript[0]);

        // 下一轮重建 messages：上一轮失败步的增量在历史里 → 与失败那次同一前缀，只是后面追加
        const nextModel = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(textReply('done')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model: nextModel,
            messages: [{ role: 'user', content: '开始' }, ...transcript, { role: 'user', content: '下一轮' }],
            signal: new AbortController().signal,
            takeDelta: () => '',
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const failedPrompt = failing.doStreamCalls[0]!.prompt;
        const nextPrompt = nextModel.doStreamCalls[0]!.prompt;
        expect(nextPrompt.slice(0, failedPrompt.length)).toEqual(failedPrompt);
        expect(nextPrompt.length).toBe(failedPrompt.length + 1);
    });

    it('同一步重试：失败步已 commit，重试不重复注入同一份增量', async () => {
        const delta = 'vars:\n  task.body: 第一版';
        let committed = 0;
        const transcript: ModelMessage[] = [];
        const failing = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.reject(Object.assign(new Error('EPIPE'), { name: 'AI_APICallError' })),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model: failing,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            takeDelta: () => (committed === 0 ? delta : ''),
            commitDelta: () => {
                committed += 1;
            },
            onStepTranscript: (added) => {
                transcript.push(...added);
            },
        })) {
            /* 吃完 */
        }
        expect(committed).toBe(1);
        expect(transcript).toHaveLength(1);

        // 重试：cursor 已推进（失败步 commit 过）⇒ takeDelta 返回空，不再注入一份重复的增量
        const okModel = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(textReply('done')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model: okModel,
            messages: [{ role: 'user', content: '开始' }, ...transcript],
            signal: new AbortController().signal,
            takeDelta: () => (committed === 0 ? delta : ''),
            commitDelta: () => {
                committed += 1;
            },
            onStepTranscript: (added) => {
                transcript.push(...added);
            },
        })) {
            /* 吃完 */
        }
        expect(committed).toBe(2);
        const deltaCount = transcript.filter((message) => message.role === 'user' && message.content === delta).length;
        expect(deltaCount).toBe(1);
        // 重试请求与失败那次是同一前缀（纯追加、零变化）
        expect(okModel.doStreamCalls[0]!.prompt).toEqual(failing.doStreamCalls[0]!.prompt);
    });
});
