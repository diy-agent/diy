// tool-hard-timeout-runagent.test.ts —— 硬超时在 runAgent 里的接线（Work #330 u1）。
//
// 单元测试钉了 withToolHardTimeout 本身；这里钉「它真的被装上了」：
//   一个永不返回的工具 + `toolHardTimeoutMs: 30`（且 StallWatchdog 的 toolMs 关掉，
//   排除整轮 abort 的干扰）⇒ 到点变成一次工具级失败（`tool.completed.error` 带 `工具硬超时`），
//   这一轮的第二步照常跑完（`run.completed`）—— 不是整轮挂住 / 被掐。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool, type ToolSet } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import type { AgentEvent, Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000000',
    persona: '测试',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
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

const toolCallStream = (toolName: string): LanguageModelV3StreamResult =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 'tc1', toolName },
        { type: 'tool-input-delta', id: 'tc1', delta: '{}' },
        { type: 'tool-input-end', id: 'tc1' },
        { type: 'tool-call', toolCallId: 'tc1', toolName, input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);

const completedStream = (text: string): LanguageModelV3StreamResult =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);

describe('工具硬超时接线（runAgent）', () => {
    it('挂住的工具到点变成工具级失败，这一轮照常走完（不是整轮被杀）', async () => {
        const replies = [() => toolCallStream('hang'), () => completedStream('说完了')];
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                const reply = replies[Math.min(call, replies.length - 1)]!;
                call += 1;
                return Promise.resolve(reply());
            },
        });

        let toolSignalAborted = false;
        const hang = tool({
            description: '永不返回',
            inputSchema: z.object({}),
            execute: (_input, opts: { abortSignal?: AbortSignal }) => {
                opts.abortSignal?.addEventListener('abort', () => {
                    toolSignalAborted = true;
                });
                return new Promise(() => {});
            },
        });
        const tools: ToolSet = { hang };

        const events: AgentEvent[] = [];
        const t0 = Date.now();
        for await (const event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            // StallWatchdog 的工具段关掉（toolMs=0）：这条测的只是硬超时这一把
            stallTimeouts: { firstMs: 5_000, idleMs: 5_000, toolMs: 0 },
            tools,
            toolHardTimeoutMs: 30,
        })) {
            events.push(event);
        }

        expect(Date.now() - t0).toBeLessThan(3_000);
        const toolDone = events.find(
            (event): event is Extract<AgentEvent, { type: 'tool.completed' }> => event.type === 'tool.completed',
        );
        expect(toolDone?.name).toBe('hang');
        expect(toolDone?.error).toContain('工具硬超时');
        expect(toolSignalAborted).toBe(true);
        expect(events.some((event) => event.type === 'run.completed')).toBe(true);
        // 第二步照常跑完了（模型被调了两次）
        expect(call).toBe(2);
    });
});
