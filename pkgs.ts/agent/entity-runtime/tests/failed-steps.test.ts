// failed-steps.test.ts —— 失败/断掉的那一轮也要说清「跑了几步」。
//
// 2026-12-13 实测（turn-mxlp2uc6）：跑过 26 次工具后 EPIPE，结算里却是 `steps: 0` ——
// 因为步数过去只在 `run.finished` 上带，失败路径根本没这个字段。这里用真 `runAgent` +
// mock 模型钉住：第 1 步跑完（工具调过）、第 2 步请求直接报传输错误 ⇒ `run.failed.steps === 1`。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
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

/** 一步里调一次工具 */
const toolCallReply = () =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', id: 'c1', delta: '{}' },
        { type: 'tool-input-end', id: 'c1' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'echo', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

describe('失败轮次的步数', () => {
    it('第 1 步跑完、第 2 步 EPIPE ⇒ run.failed 带 steps=1（不是 0）', async () => {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                const index = call;
                call += 1;
                if (index === 0) return Promise.resolve(toolCallReply());
                // 第二次请求：连接被对端关掉（与 turn-mxlp2uc6 同形）
                return Promise.reject(
                    Object.assign(new Error('Cannot connect to API: write EPIPE'), { name: 'AI_APICallError' }),
                );
            },
        });
        const tools = { echo: tool({ description: 'echo', inputSchema: z.object({}), execute: async () => 'ok' }) };

        const events: AgentEvent[] = [];
        for await (const event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
        })) {
            events.push(event);
        }

        const failed = events.find((event) => event.type === 'run.failed');
        expect(failed).toBeDefined();
        expect(failed?.type === 'run.failed' ? failed.steps : undefined).toBe(1);
        // 传输失败的事实也在（文案与重试判据都靠它）
        expect(failed?.type === 'run.failed' ? failed.transport : undefined).toBe(true);
    });
});
