// ask-pause.test.ts —— ask 停轮 + 不过期 + agent 自己撤回重发（2026-12-18 用户）。
//
// 锁四件事（真 runAgent + MockLanguageModelV3）：
//   1. ask 发出提问 ⇒ 本轮停在这一步（不再发第二次模型请求），pending 留着等回答；
//   2. 用户又说别的（开新 turn）不会把未结提问冲掉；
//   3. agent 可调 ask_cancel 撤回未结提问，再在同一轮重新 ask（新的取代旧的）；
//   4. 回答来了以后正常开新轮，不再有 pending。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import type { ChatEvent } from '@diy-agent/agent';
import { ASK_CANCEL_TOOL, ASK_TOOL } from '@diy-agent/chat-tools';
import { HUMAN, makeChat, waitFor, type Harness } from './support/harness';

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

const chooseA = {
    question: '选哪个？',
    kind: 'choice',
    options: [{ value: 'a', label: 'A' }],
};

describe('ask 停轮 + 不过期 + ask_cancel 重问', () => {
    it('ask 发出提问即停在这一步；用户发言不过期；ask_cancel 后同轮重问；回答后继续', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: '/tmp',
            mockStream: (call) => {
                // modelCalls 在 doStream 之前已 push 当前这一轮的 model
                const turn = h.modelCalls.length;
                if (turn === 1) {
                    // 第一轮：调 ask → 应当停（不会请求 call=1 的第二步）
                    if (call === 0) return toolCalls([{ id: 'c1', name: ASK_TOOL, input: chooseA }]);
                    return sayAndStop('不该出现的第二步');
                }
                if (turn === 2) {
                    // 第二轮（用户说信息不够）：先 ask_cancel，再重新 ask → 第二次 ask 后停
                    if (call === 0) {
                        return toolCalls([{ id: 'c2', name: ASK_CANCEL_TOOL, input: { reason: '信息不够，先查一下' } }]);
                    }
                    if (call === 1) {
                        return toolCalls([
                            {
                                id: 'c3',
                                name: ASK_TOOL,
                                input: { question: '现在选哪个？', kind: 'choice', options: [{ value: 'b', label: 'B' }] },
                            },
                        ]);
                    }
                    return sayAndStop('不该出现的第三步');
                }
                // 第三轮（回答之后）：正常收尾
                return sayAndStop('收到答案，继续');
            },
        });

        // ──── 第一轮：ask 停轮 ────
        void h.chat.say({ text: '动手吧', author: HUMAN });
        await waitFor(async () => h.chat.pendingAsks() === 1 && !h.chat.busy(), 15_000);
        expect(h.modelCalls[0]!.doStreamCalls.length).toBe(1);
        expect(h.chat.pendingAsks()).toBe(1);
        const firstAsk = h.chat.pendingAskRequests()[0]!;
        expect(firstAsk.questions[0]?.question).toBe('选哪个？');
        // 不是 tool-mismatch 假错误
        expect(h.items().filter((item) => item.type === 'notice' && item.data.kind === 'tool-mismatch')).toEqual([]);

        // 系统消息 / 用户发言开新轮：未结提问不该被冲掉（这里用用户发言，走完 cancel + 重问）
        await h.chat.say({ text: '信息不够，先查查再问', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        // 第二轮：ask_cancel（第 1 步）+ 重新 ask（第 2 步后停）
        expect(h.modelCalls[1]!.doStreamCalls.length).toBe(2);
        // 旧提问已撤回（cancelled，非 expired），新提问 pending
        const oldCard = h.chat.answeredAskRequests().find((entry) => entry.request.askId === firstAsk.askId);
        expect(oldCard).toMatchObject({ cancelled: true, reason: '信息不够，先查一下' });
        expect(oldCard?.expired).toBeUndefined();
        const secondAsk = h.chat.pendingAskRequests()[0]!;
        expect(secondAsk.askId).not.toBe(firstAsk.askId);
        expect(secondAsk.questions[0]?.question).toBe('现在选哪个？');

        // ──── 第三轮：用户回答新提问 → 正常继续 ────
        expect(h.chat.answerAsk(secondAsk.askId, { answers: [{ id: 'q1', values: ['b'] }] }).ok).toBe(true);
        await waitFor(async () => h.chat.pendingAsks() === 0 && h.modelCalls.length >= 3 && !h.chat.busy(), 15_000);
        expect(h.modelCalls.length).toBeGreaterThanOrEqual(3);
        // 回答作为用户消息落库
        expect(
            h
                .items()
                .some(
                    (item) =>
                        item.type === 'chat' &&
                        item.author?.role === 'human' &&
                        item.data.text.includes('回答提问「现在选哪个？」'),
                ),
        ).toBe(true);
        // 没有一条问被标成「已过期（新一代）」
        const expired = h.chat.answeredAskRequests().filter((entry) => entry.expired === true);
        expect(expired).toEqual([]);

        // 事件流里有完整结局：没有被判定为失败
        const ends = h.events.filter(
            (event): event is Extract<ChatEvent, { kind: 'turn.end' }> => event.kind === 'turn.end',
        );
        expect(ends.length).toBeGreaterThanOrEqual(3);
        expect(ends.every((event) => event.reason.type !== 'error')).toBe(true);
    });
});
