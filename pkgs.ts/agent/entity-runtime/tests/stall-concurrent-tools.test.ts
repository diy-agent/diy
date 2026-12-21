// stall-concurrent-tools.test.ts —— 同一个 step 里并发多个工具时，看门狗不能把「兄弟返回」当成「上游有进展」。
//
// 2026-12-13 真事（#93 turn-mxl0tmxo）：一步里 `job`（3ms 返回）与 `bash`（60005ms）并发；
// `job` 一返回就把计时从 tool 段（30 分钟）降到块间线（60 秒），还在跑的 `bash` 满 60 秒被判成
// 「等模型回话时 60 秒没有进展」。这个测试用 MockLanguageModelV3 + 真 runAgent 锁住：
//   1. 兄弟先返回、另一个还在跑 ⇒ 这一轮照常跑完（不落 run.failed）；
//   2. 真的超过 toolMs ⇒ 仍然要掐，而且要说清是哪个工具（`stall.toolName` + 文案里带名字）。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import type { AgentEvent, Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** 一步里要两个工具：fast 立刻回，slow 拖 ms 才回（真实并发由 ai-sdk 决定，串行也只是先后差别） */
function twoToolCallReply(): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 'c-fast', toolName: 'fast' },
        { type: 'tool-input-delta', id: 'c-fast', delta: '{}' },
        { type: 'tool-input-end', id: 'c-fast' },
        { type: 'tool-call', toolCallId: 'c-fast', toolName: 'fast', input: '{}' },
        { type: 'tool-input-start', id: 'c-slow', toolName: 'slow' },
        { type: 'tool-input-delta', id: 'c-slow', delta: '{}' },
        { type: 'tool-input-end', id: 'c-slow' },
        { type: 'tool-call', toolCallId: 'c-slow', toolName: 'slow', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);
}

const textReply = () =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '做完了' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

async function runWith(slowMs: number, stallTimeouts: { firstMs: number; idleMs: number; toolMs: number }) {
    let call = 0;
    const model = new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'model',
        doStream: () => {
            const reply = call === 0 ? twoToolCallReply : textReply;
            call += 1;
            return Promise.resolve(reply());
        },
    });
    const tools = {
        fast: tool({ description: 'fast', inputSchema: z.object({}), execute: async () => 'ok' }),
        slow: tool({
            description: 'slow',
            inputSchema: z.object({}),
            execute: async () => {
                await sleep(slowMs);
                return 'ok';
            },
        }),
    };
    const events: AgentEvent[] = [];
    for await (const event of runAgent({
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        bot,
        modelKey: 'stub/model',
        model,
        messages: [{ role: 'user', content: '两个工具一起跑' }],
        signal: new AbortController().signal,
        tools,
        stallTimeouts,
    })) {
        events.push(event);
    }
    return events;
}

describe('runAgent：同一步并发工具 × 停摆看门狗', () => {
    it('兄弟先返回、另一个还在跑：走 tool 段，不被 60 秒块间线掐掉', async () => {
        // idleMs=40 远小于 slow 的 120ms：老行为在这里必被判成「等模型回话时」中止
        const events = await runWith(120, { firstMs: 2_000, idleMs: 40, toolMs: 5_000 });
        const failed = events.find((event) => event.type === 'run.failed');
        expect(failed).toBeUndefined();
        expect(events.some((event) => event.type === 'run.finished')).toBe(true);
    });

    it('真超过 toolMs 仍然要掐，且说清是哪个工具在跑', async () => {
        const events = await runWith(400, { firstMs: 2_000, idleMs: 2_000, toolMs: 80 });
        const failed = events.find((event) => event.type === 'run.failed');
        expect(failed).toBeDefined();
        expect(failed?.type === 'run.failed' ? failed.stall?.phase : undefined).toBe('tool');
        expect(failed?.type === 'run.failed' ? failed.stall?.toolName : undefined).toBe('slow');
        expect(failed?.message).toContain('slow');
    });
});
