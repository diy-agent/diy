// step-next.test.ts —— 「一轮做一步、做完自己排下一轮」（`step_next` 主动交接）。
//
// 锁四件事（模型用 MockLanguageModelV3 跑真 streamText / 真 runAgent）：
//   1. `step_next` 受理（{ok:true}）⇒ 当前轮**停在调用的那一步**（不再发下一次模型请求），
//      且 finishReason 归一成 `stop`（不是 tool-calls：那会被 end-reason 报成 tool-mismatch 假错误）；
//   2. 宿主把 instruction 作为下一轮的输入再激活**同一个 bot、同一个 session、新 turnId**，
//      下一轮 prompt 里它落在 `notify:` 段（kind: step-next），不进 `chat:`；
//   3. 不受理（同一步两个调用 / 连续轮数到顶）⇒ 本轮**不停**，模型还在本轮看得到错误、自己收尾；
//   4. 普通对话（不调 step_next）只跑一轮。

import { tmpdir } from 'node:os';
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent, STEP_NEXT_TOOL } from '@diy-agent/agent';
import type { AgentEvent, Bot, ChatEvent } from '@diy-agent/agent';
import { MAX_STEP_NEXT_TURNS } from '../src/bot-runtime';
import { BOT_A, HUMAN, makeChat, waitFor, type Harness } from './support/harness';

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

function sayAndStop(text: string): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);
}

/** 同一步里的一个或多个工具调用 */
function toolCalls(calls: Array<{ id: string; name: string; input: unknown }>): LanguageModelV3StreamResult {
    const parts: LanguageModelV3StreamPart[] = [{ type: 'stream-start', warnings: [] }];
    for (const call of calls) {
        const input = JSON.stringify(call.input);
        parts.push(
            { type: 'tool-input-start', id: call.id, toolName: call.name },
            { type: 'tool-input-delta', id: call.id, delta: input },
            { type: 'tool-input-end', id: call.id },
            { type: 'tool-call', toolCallId: call.id, toolName: call.name, input },
        );
    }
    parts.push({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage });
    return stream(parts);
}

/** 一次模型调用（第一步）的 prompt 里所有 user 消息文本 */
function userTextsOf(call: MockLanguageModelV3): string[] {
    const prompt =
        (call.doStreamCalls[0] as { prompt?: Array<{ role?: string; content?: unknown }> } | undefined)?.prompt ?? [];
    return prompt
        .filter((message) => message.role === 'user')
        .map((message) => {
            const content = message.content;
            if (typeof content === 'string') return content;
            if (!Array.isArray(content)) return '';
            return (content as Array<{ type?: string; text?: string }>)
                .filter((part) => part.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text as string)
                .join('');
        });
}

function stepNextNotices(h: Harness) {
    return h.items().filter((item) => item.type === 'notice' && item.data.kind === 'step-next');
}

describe('runAgent × step_next：受理即停在这一步', () => {
    const bot: Bot = {
        id: 'bot-1',
        name: 'bot',
        color: '#000000',
        persona: '',
        homeChatId: 'chat-1',
        modelKey: 'stub/model',
    };

    async function runWith(accepted: boolean) {
        let call = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                call += 1;
                return Promise.resolve(
                    call === 1
                        ? toolCalls([{ id: 'c1', name: STEP_NEXT_TOOL, input: { instruction: '复审刚写的代码' } }])
                        : sayAndStop('模型多跑的第二步'),
                );
            },
        });
        const events: AgentEvent[] = [];
        for await (const event of runAgent({
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools: {
                [STEP_NEXT_TOOL]: tool({
                    description: 'step_next',
                    inputSchema: z.object({ instruction: z.string() }),
                    execute: async () =>
                        accepted ? { ok: true, itemId: 'n-1' } : { ok: false, error: '这一轮已经安排过下一轮了' },
                }),
            },
            maxSteps: 5,
        })) {
            events.push(event);
        }
        const finished = events.find((event) => event.type === 'run.finished');
        return { calls: model.doStreamCalls.length, finished };
    }

    it('受理（ok:true）⇒ 不再发第二次模型请求，finishReason 归一成 stop（不是 tool-calls）', async () => {
        const { calls, finished } = await runWith(true);
        expect(calls).toBe(1);
        expect(finished?.type === 'run.finished' && finished.finishReason).toBe('stop');
    });

    it('不受理（ok:false）⇒ 本轮不停：模型会拿到第二次请求（能自己收尾）', async () => {
        const { calls, finished } = await runWith(false);
        expect(calls).toBe(2);
        expect(finished?.type === 'run.finished' && finished.finishReason).toBe('stop');
    });
});

describe('BotRuntime × step_next：一轮接一轮', () => {
    it('第一轮 step_next 受理 ⇒ 下一轮自动起跑；instruction 以 notify: step-next 进下一轮 prompt', async () => {
        let h!: Harness;
        h = makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (h.modelCalls.length === 1 && call === 0) {
                    return toolCalls([
                        {
                            id: 'c1',
                            name: 'step_next',
                            input: {
                                instruction: '复审刚写的代码，找 bug',
                                note: '本轮没按计划建 worktree（路径依赖断了）',
                                display: '**步骤 1/5 · 开发完成** → 下一步 复审',
                            },
                        },
                    ]);
                }
                return sayAndStop('这一轮收尾了');
            },
        });
        await h.chat.say({ text: '开始开发', author: HUMAN });
        await waitFor(() => h.modelCalls.length >= 2, 15_000);
        await waitFor(() => !h.chat.busy(), 15_000);

        // 第一轮只有 1 次模型请求：step_next 受理后循环停在这一步
        expect(h.modelCalls[0]!.doStreamCalls.length).toBe(1);
        expect(h.modelCalls.length).toBe(2);

        // 两轮同 bot、turnId 互不相同
        const starts = h.events.filter(
            (event): event is Extract<ChatEvent, { kind: 'turn.start' }> => event.kind === 'turn.start',
        );
        expect(starts.length).toBe(2);
        expect(new Set(starts.map((event) => event.turnId)).size).toBe(2);
        expect(starts.every((event) => event.botId === BOT_A.id)).toBe(true);

        // 两轮都按 completed 收尾（没有一条 tool-mismatch 假错误）
        const ends = h.events.filter(
            (event): event is Extract<ChatEvent, { kind: 'turn.end' }> => event.kind === 'turn.end',
        );
        expect(ends.map((event) => event.reason.type)).toEqual(['completed', 'completed']);
        expect(ends.map((event) => event.turnId)).toEqual(starts.map((event) => event.turnId));
        expect(h.items().filter((item) => item.type === 'notice' && item.data.kind === 'tool-mismatch')).toEqual([]);

        // 落了一条自读的 notice（只有本 bot 读得到）
        const notices = stepNextNotices(h);
        expect(notices.length).toBe(1);
        expect(notices[0]).toMatchObject({
            scope: 'self',
            target: { recipients: [BOT_A.id] },
            data: {
                kind: 'step-next',
                text: '复审刚写的代码，找 bug',
                botId: BOT_A.id,
                note: '本轮没按计划建 worktree（路径依赖断了）',
                display: '**步骤 1/5 · 开发完成** → 下一步 复审',
            },
        });

        // 下一轮 prompt：instruction 落在 notify 段（kind: step-next），chat 里没有它
        const envelopes = userTextsOf(h.modelCalls[1]!)
            .map((text) => {
                try {
                    return load(text) as unknown;
                } catch {
                    return undefined;
                }
            })
            .filter(
                (parsed): parsed is Record<string, unknown> =>
                    parsed !== undefined && typeof parsed === 'object' && !Array.isArray(parsed),
            );
        const notifyItems = envelopes.flatMap((parsed) =>
            Array.isArray(parsed['notify']) ? (parsed['notify'] as Array<Record<string, unknown>>) : [],
        );
        const notify = notifyItems.find((item) => item['kind'] === 'step-next');
        expect(notify).toMatchObject({
            kind: 'step-next',
            text: '复审刚写的代码，找 bug',
            note: '本轮没按计划建 worktree（路径依赖断了）',
        });
        // display 只给人看：下一轮的 notify 里不该带它（指令只看 text / note）
        expect(notify?.['display']).toBeUndefined();
        // 受理回执带额度：第一轮 n=1、left=11（MAX 12）——工具结果进了 transcript，模型下一轮看得到
        const secondPrompt = JSON.stringify(h.modelCalls[1]!.doStreamCalls[0] ?? {}).replaceAll('\\"', '"');
        expect(secondPrompt).toMatch(/"n":\s*1/);
        expect(secondPrompt).toMatch(/"left":\s*11/);
        const chatItems = envelopes.flatMap((parsed) =>
            Array.isArray(parsed['chat']) ? (parsed['chat'] as Array<Record<string, unknown>>) : [],
        );
        expect(chatItems.some((item) => String(item['text'] ?? '').includes('复审刚写的代码'))).toBe(false);
    });

    it('同一步里两个 step_next 并发 ⇒ 只受理一次、只排一轮', async () => {
        let h!: Harness;
        h = makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (h.modelCalls.length === 1 && call === 0) {
                    return toolCalls([
                        { id: 'c1', name: 'step_next', input: { instruction: '下一轮' } },
                        { id: 'c2', name: 'step_next', input: { instruction: '又一轮' } },
                    ]);
                }
                return sayAndStop('收尾');
            },
        });
        await h.chat.say({ text: '开始', author: HUMAN });
        await waitFor(() => h.modelCalls.length >= 2, 15_000);
        await waitFor(() => !h.chat.busy(), 15_000);
        await waitFor(() => stepNextNotices(h).length === 1, 5_000);
        expect(h.modelCalls.length).toBe(2);
        expect(stepNextNotices(h)).toHaveLength(1);
    });

    it('连续自动推进到上限 ⇒ 第 MAX+1 轮的 step_next 不受理、本轮照常收尾且不再自动开轮', { timeout: 30_000 }, async () => {
        let h!: Harness;
        h = makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call === 0) {
                    return toolCalls([{ id: 'c', name: 'step_next', input: { instruction: '继续' } }]);
                }
                return sayAndStop('到上限了，汇报');
            },
        });
        await h.chat.say({ text: '开始', author: HUMAN });
        await waitFor(
            () =>
                h.events.filter((event) => event.kind === 'turn.end').length >= MAX_STEP_NEXT_TURNS + 1 &&
                !h.chat.busy(),
            30_000,
        );
        // 前面 MAX 轮每轮排一次下一轮；第 MAX+1 轮的 step_next 被拒 ⇒ 该轮多跑一步「收尾」后停下
        expect(h.modelCalls.length).toBe(MAX_STEP_NEXT_TURNS + 1);
        expect(stepNextNotices(h)).toHaveLength(MAX_STEP_NEXT_TURNS);
        expect(h.modelCalls[MAX_STEP_NEXT_TURNS]!.doStreamCalls.length).toBe(2);
    });
});
