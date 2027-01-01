// waterline.test.ts —— 轮内水位在**真跑出来的循环里**生效（不是只有单元函数对）。
//
// #348 起口径：轮内到线 ⇒ **打断本轮**（stopWhen 停；`run.finished.watermarkInterrupt`），
// 不再折视图（不「已省略」）。压缩交给轮外「压缩轮」（轮首 shouldCompact → 同一套 compactor）。
// 断言口径 = 上游实际收到的 prompt（`model.doStreamCalls[i].prompt`）+ 事件流。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import type { ModelMessage } from 'ai';
import { tool } from 'ai';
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
    color: '#000000',
    persona: '测试',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

const tools = {
    echo: tool({ description: 'echo', inputSchema: z.object({}), execute: async () => 'ok' }),
};

/** 历史里已经躺着一条 30 万字符的工具输出（≈7.5 万 token，按 4 字符/token） */
const HUGE = 'x'.repeat(300_000);
const messages: ModelMessage[] = [
    { role: 'user', content: '开始' },
    {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'old', toolName: 'echo', input: {} }],
    },
    {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'old', toolName: 'echo', output: { type: 'text', value: HUGE } }],
    },
];

describe('runAgent：轮内水位到线 ⇒ 打断本轮（#348，不再折视图）', () => {
    it('到线 ⇒ 本步跑完就停（run.finished.watermarkInterrupt），prompt 里不再有「已省略」', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(call++ === 0 ? toolCallReply('c1') : textReply()),
        });
        const events: AgentEvent[] = [];
        for await (const event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages,
            signal: new AbortController().signal,
            tools,
            // 窗口 8 万 × 缺省 ceiling 0.90 ⇒ 触发线 7.2 万；历史 7.5 万已在线上了
            windowTokens: 80_000,
        })) {
            events.push(event);
        }

        // 步 0（还没超线？—— 历史本来就超了，但 stepNumber===0 不看；步 1 起看 → 打断）
        expect(model.doStreamCalls.length).toBe(2);
        const finished = events.find((event) => event.type === 'run.finished');
        expect(finished).toBeDefined();
        if (finished === undefined || finished.type !== 'run.finished') return;
        expect(finished.watermarkInterrupt).toBe(true);
        // 不折视图：prompt 里没有折过的 marker
        expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('已省略');
        // 原 messages 一个字节都没动
        expect((messages[2] as { content: Array<{ output: { value: string } }> }).content[0]!.output.value).toBe(HUGE);
    });

    /**
     * content 型工具结果的量也算进「到线」判据（2026-12-07 超窗那条形状）—— 到线就打断，不折。
     */
    it('content 型工具结果同样计入 → 到线打断', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(call++ === 0 ? toolCallReply('c1') : textReply()),
        });

        const withContent: ModelMessage[] = [
            { role: 'user', content: '开始' },
            {
                role: 'assistant',
                content: [{ type: 'tool-call', toolCallId: 'old', toolName: 'read_image', input: {} }],
            },
            {
                role: 'tool',
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: 'old',
                        toolName: 'read_image',
                        output: { type: 'content', value: [{ type: 'text', text: HUGE }] },
                    },
                ] as never,
            },
        ];

        const events: AgentEvent[] = [];
        for await (const event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: withContent,
            signal: new AbortController().signal,
            tools,
            windowTokens: 80_000,
        })) {
            events.push(event);
        }

        expect(model.doStreamCalls.length).toBe(2);
        const finished = events.find((event) => event.type === 'run.finished');
        expect(finished !== undefined && finished.type === 'run.finished' && finished.watermarkInterrupt).toBe(true);
        expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('已省略');
    });

    it('窗口未知 ⇒ 不判水（不打断，跑完）', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => Promise.resolve(call++ === 0 ? toolCallReply('c1') : textReply()),
        });

        const events: AgentEvent[] = [];
        for await (const event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages,
            signal: new AbortController().signal,
            tools,
        })) {
            events.push(event);
        }

        expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('已省略');
        const finished = events.find((event) => event.type === 'run.finished');
        expect(finished !== undefined && finished.type === 'run.finished' && finished.watermarkInterrupt).toBeFalsy();
    });
});
