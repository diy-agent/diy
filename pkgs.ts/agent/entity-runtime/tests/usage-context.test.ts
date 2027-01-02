// usage-context.test.ts —— 两个用量口径必须分开：整轮之和（计费）vs 最后一步（压缩水位）
//
// 为什么要有：`result.usage` / `result.totalUsage` 都是**各步之和**（AI SDK 官方注释），
// 一步就把整份上下文重发一遍 —— 40 步的正常轮次会报出 850 万 token。把它当上下文水位，
// 压缩判据（窗口 − max(10%,16k)）就会在真实上下文只有 20 万时误触发
// （2026-11-28 实证：turn=102 刚启动就压了一次，还为此花了 18 秒摘要）。
//
// 这里用 MockLanguageModelV3 跑一个两步循环，锁三件事：
//   ① `onUsage` 拿到各步之和（计费口径）；
//   ② `onContextUsage` 只拿到最后一步（水位口径）；
//   ③ 两者不共用同一个回调（共用就必然有一边是错的）。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0): LanguageModelV3Usage {
    return {
        inputTokens: { total: input, noCache: input - cacheRead - cacheWrite, cacheRead, cacheWrite },
        outputTokens: { total: output, text: output, reasoning: 0 },
    };
}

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

/** 第 1 步：调工具（上下文 100 万？不 —— 这里用 100） */
const toolCallReply = (callId: string) =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: callId, toolName: 'echo' },
        { type: 'tool-input-delta', id: callId, delta: '{}' },
        { type: 'tool-input-end', id: callId },
        { type: 'tool-call', toolCallId: callId, toolName: 'echo', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: usage(100, 10) },
    ]);

/** 第 2 步：说完（这一步的输入才是「当前上下文多大」） */
const textReply = () =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '说完了' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(200, 20) },
    ]);

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

const tools = {
    echo: tool({ description: 'echo', inputSchema: z.object({}), execute: async () => 'ok' }),
};

describe('runAgent：用量两个口径', () => {
    it('onUsage = 各步之和；onContextUsage = 最后一步', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                call += 1;
                return Promise.resolve(call === 1 ? toolCallReply('c1') : textReply());
            },
        });
        let total: { inputTokens: number; outputTokens: number } | undefined;
        let context: { inputTokens: number; outputTokens: number } | undefined;

        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
            maxSteps: 5,
            onUsage: (value) => {
                total = value;
            },
            onContextUsage: (value) => {
                context = value;
            },
        })) {
            // 只看收尾回调
        }

        // 缓存两桶 + 推理桶恒带（上游明确报 0 也是事实）：计价侧靠「字段缺席」区分「不可测」，不靠 0
        expect(total).toEqual({
            inputTokens: 300,
            outputTokens: 30,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
        });
        // 上下文水位口径不需要缓存桶（那是「这一次请求多大」，不是钱）
        expect(context).toEqual({ inputTokens: 200, outputTokens: 20 });
    });

    it('onUsage 把缓存读写透传出来（多步各桶分别求和）', async () => {
        // 为什么这条必测：`inputTokens` 是**总输入**（含缓存），命中价只到普通输入的 1/10 ——
        // 缓存两桶不上来，下游只能按全价算，DeepSeek 长会话会高估一个量级。
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                call += 1;
                return Promise.resolve(
                    call === 1
                        ? stream([
                              { type: 'stream-start', warnings: [] },
                              { type: 'tool-input-start', id: 'c1', toolName: 'echo' },
                              { type: 'tool-input-delta', id: 'c1', delta: '{}' },
                              { type: 'tool-input-end', id: 'c1' },
                              { type: 'tool-call', toolCallId: 'c1', toolName: 'echo', input: '{}' },
                              {
                                  type: 'finish',
                                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                                  usage: usage(1000, 10, 800, 0),
                              },
                          ])
                        : stream([
                              { type: 'stream-start', warnings: [] },
                              { type: 'text-start', id: 't' },
                              { type: 'text-delta', id: 't', delta: '好了' },
                              { type: 'text-end', id: 't' },
                              {
                                  type: 'finish',
                                  finishReason: { unified: 'stop', raw: 'stop' },
                                  usage: usage(1200, 20, 0, 300),
                              },
                          ]),
                );
            },
        });
        let total: { cacheReadTokens?: number; cacheWriteTokens?: number } | undefined;

        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
            maxSteps: 5,
            onUsage: (value) => {
                total = value;
            },
        })) {
            // 只看收尾回调
        }

        expect(total?.cacheReadTokens).toBe(800);
        expect(total?.cacheWriteTokens).toBe(300);
    });
});
