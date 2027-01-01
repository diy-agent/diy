// watermark-compact.test.ts —— 轮内水位：只折叠视图 + 打 pending，**不真压**（Work #321，2026-12-31）。
//
// 历史：2026-12-12 曾改成「轮内首次超线就真压一次」。2026-12-31 事故（#321）：轮内压完本轮后续请求
// 仍用压缩前的旧快照发 → 换段登记被后续请求越过 → 下一轮预检判 unexpected → 兜底又把整轮删一遍。
// 现在：轮内只折视图（保证发得出去）+ 打 pending；真压只在**下一轮轮首**由 `shouldCompact` 统一判，
// 并落一张与手动同形的结论卡（带 `auto`）。

import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import type { ModelMessage } from 'ai';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';
import {
    BASE_BACKOFF_MS,
    DEFAULT_MAX_STEPS,
    GUARD_FOLD_SEGMENT_REASON,
    guardFoldCutIndexOf,
    guardFoldSigOf,
    MAX_RETRIES,
    runAgent,
    TurnEngine,
    type AgentEvent,
    type Bot,
    type RunOptions,
    type SessionEvent,
    type Turn,
} from '@diy-agent/agent';

import { testPricing, testProviderStrategies } from './support/inject';
import { HUMAN, makeChat, waitFor } from './support/harness';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const toolCall = (toolCallId: string, toolName: string, input: unknown): LanguageModelV3StreamResult => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
            const text = JSON.stringify(input);
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'tool-input-start', id: toolCallId, toolName });
            controller.enqueue({ type: 'tool-input-delta', id: toolCallId, delta: text });
            controller.enqueue({ type: 'tool-input-end', id: toolCallId });
            controller.enqueue({ type: 'tool-call', toolCallId, toolName, input: text });
            controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage,
            });
            controller.close();
        },
    }),
});

const sayAndStop = (text: string): LanguageModelV3StreamResult => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 't' });
            controller.enqueue({ type: 'text-delta', id: 't', delta: text });
            controller.enqueue({ type: 'text-end', id: 't' });
            controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
            controller.close();
        },
    }),
});

describe('轮内到线 ⇒ 打断 → 压缩轮 → 继续轮（#348 接力）', () => {
    it('到线打断（不折视图）→ 自动开压缩轮（轮首压一次 + 找回记忆）→ 自动开继续轮 → 没人再发话也继续干', async () => {
        let armed = false;
        let injected = false;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            // 20k 窗口 × ceilingRatio 0.2 ⇒ 轮内触发线 4k：40k 字符的工具输出一进来就顶过线
            windowTokens: 20_000,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2, foldToRatio: 0.1 }),
            mockStream: (call) => {
                // 只在任务轮的第一步灌一次 40k 工具输出（之后各轮 / 接力轮都只说一句）
                if (armed && !injected && call === 0) {
                    injected = true;
                    return toolCall('c1', 'bash', {
                        command: "printf 'x%.0s' {1..40000}",
                        cwd: tmpdir(),
                        description: '灌 40k 输出到上下文里',
                    });
                }
                return sayAndStop('收到');
            },
        });
        const compactsOf = () =>
            h.items().filter(
                (item): item is Extract<typeof item, { type: 'notice' }> =>
                    item.type === 'notice' && item.data.kind === 'compact-result',
            );
        const turnEnds = () =>
            h.events.filter((event): event is Extract<typeof event, { kind: 'turn.end' }> => event.kind === 'turn.end');

        // 垫一轮历史
        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        expect(turnEnds()).toHaveLength(1);

        // 任务轮：一步 40k 工具输出就顶过线 ⇒ 本轮被打断（不折视图）→ 接力自动跑
        armed = true;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        // 等三个 turn.end：被打断的一轮 + 压缩轮 + 继续轮（全程没人再发话）
        await waitFor(async () => turnEnds().length >= 4 && !h.chat.busy(), 30_000);

        const ends = turnEnds();
        expect(ends).toHaveLength(4);
        // 第 2 轮：context-watermark 打断，带着「原轮首消息」
        expect(ends[1]!.reason.type).toBe('context-watermark');
        expect(ends[1]!.reason.triggerText).toContain('跑一个大的');
        // 轮级 notice：打断 + 自动压了
        const notices = h.items().filter(
            (item): item is Extract<typeof item, { type: 'notice' }> => item.type === 'notice',
        );
        expect(notices.some((item) => item.data.kind === 'context-watermark')).toBe(true);
        // 压缩轮轮首压了一次（带 auto 的结论卡，真的丢了东西）
        const compact = compactsOf()[0];
        expect(compact).toBeDefined();
        if (compact?.data.compact?.kind === 'result') {
            expect(compact.data.compact.auto).toBe(true);
            expect(compact.data.compact.dropped).toBeGreaterThan(0);
        }
        // 压缩轮 / 继续轮都跑完了（completed）
        expect(ends[2]!.reason.type).toBe('completed');
        expect(ends[3]!.reason.type).toBe('completed');
    }, 40_000);

    it('压缩轮自己又被水位打断 ⇒ 接力沿用最初的原轮首消息（不把压缩指令当原轮首）', async () => {
        let armed = false;
        let zeroSeen = 0;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            windowTokens: 20_000,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2, foldToRatio: 0.1 }),
            mockStream: (call) => {
                // 任务轮 + 压缩轮的 step 0 各灌一次 40k 工具输出 ⇒ 两轮都被水位打断
                if (armed && call === 0) {
                    zeroSeen += 1;
                    if (zeroSeen <= 2) {
                        return toolCall(`c${String(zeroSeen)}`, 'bash', {
                            command: "printf 'x%.0s' {1..40000}",
                            cwd: tmpdir(),
                            description: '灌 40k 输出到上下文里',
                        });
                    }
                }
                return sayAndStop('收到');
            },
        });
        const turnEnds = () =>
            h.events.filter((event): event is Extract<typeof event, { kind: 'turn.end' }> => event.kind === 'turn.end');
        const lastUserText = () => {
            const messages = h.seen[h.seen.length - 1] ?? [];
            const texts = messages
                .filter((message) => message.role === 'user')
                .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
            return texts.at(-1) ?? '';
        };

        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        expect(turnEnds()).toHaveLength(1);

        armed = true;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => turnEnds().length >= 5 && !h.chat.busy(), 30_000);

        const ends = turnEnds();
        expect(ends).toHaveLength(5);
        // 任务轮被打断 → 压缩轮又被水位打断 → 再压缩轮 → 继续轮
        expect(ends[1]!.reason.type).toBe('context-watermark');
        expect(ends[2]!.reason.type).toBe('context-watermark');
        expect(ends[4]!.reason.type).toBe('completed');
        // 继续轮指令里的「原轮首消息」还是最初那条任务消息（不是压缩轮的指令）
        const continueText = lastUserText();
        expect(continueText).toContain('接着被打断的那一轮');
        expect(continueText).toContain('跑一个大的');
        expect(continueText).not.toContain('这一轮只做「找回状态」');
    }, 40_000);
});

describe('轮内水位折叠：折叠视图改了消息 ⇒ 登记换段（guard-fold）', () => {
    const BOT: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };

    function makeSessionWithRun(onRun: (input: RunOptions) => Promise<void>) {
        const resets: string[] = [];
        const events: SessionEvent[] = [];
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'm1' };
            await onRun(input);
            yield { seq: 2, type: 'text.delta', messageId: 'm1', delta: '收到' };
            yield {
                seq: 3,
                type: 'run.finished',
                turnId,
                finishReason: 'stop',
                steps: 1,
                maxOutputTokens: input.maxOutputTokens ?? 0,
            };
            yield { seq: 4, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;
        let turn = 0;
        const session = new TurnEngine({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT,
            modelKey: 'm',
            compactor: { name: 'null-compactor', compact: () => null },
            allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
            maxSteps: DEFAULT_MAX_STEPS,
            maxRetries: MAX_RETRIES,
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            run,
            onSegmentReset: (reason) => {
                resets.push(reason);
            },
        });
        session.subscribe((event) => events.push(event));
        return { session, resets, events };
    }

    it('折叠改了已发消息（agent 层 onGuardFold）⇒ 登记一条换段（guard-fold），不让发前预检把我们自己的折叠判成 unexpected', async () => {
        const h = makeSessionWithRun(async (input) => {
            await input.onGuardFold?.();
        });
        await h.session.post({ messageId: 'm1', text: '继续干活' });
        // 折叠改变了之前发过的消息 ⇒ 必须登记换段（且不能用 COMPACT_SEGMENT_REASON：宿主侧把它当“已压过”的空操作）
        expect(h.resets).toEqual([GUARD_FOLD_SEGMENT_REASON]);
        // 轮内没报错
        expect(h.events.some((event) => event.type === 'turn.end' && !event.result.failed)).toBe(true);
    });

    it('同一步之后的折点又变了（onGuardFold 再来一次）⇒ 再登记一条换段（一次不够）', async () => {
        const h = makeSessionWithRun(async (input) => {
            await input.onWatermark?.('watermark');
            await input.onGuardFold?.();
            await input.onGuardFold?.();
        });
        await h.session.post({ messageId: 'm1', text: '继续干活' });
        expect(h.resets).toEqual([GUARD_FOLD_SEGMENT_REASON, GUARD_FOLD_SEGMENT_REASON]);
        expect(h.events.some((event) => event.type === 'turn.end' && !event.result.failed)).toBe(true);
    });

    it('轮内 onWatermark 只打 pending、不真压；下一轮轮首才压（#321 事故回归）', async () => {
        const BOT2: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
        let turn = 0;
        const events: SessionEvent[] = [];
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'm1' };
            // 轮内：水位超线只打 pending（agent 层一轮只报一次，第一个触发优先）
            await input.onWatermark?.('watermark');
            yield { seq: 2, type: 'text.delta', messageId: 'm1', delta: '收到' };
            yield {
                seq: 3,
                type: 'run.finished',
                turnId,
                finishReason: 'stop',
                steps: 1,
                maxOutputTokens: input.maxOutputTokens ?? 0,
            };
            yield { seq: 4, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;
        const session = new TurnEngine({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT2,
            modelKey: 'm',
            windowTokens: 1_000_000,
            seed: () => ({
                entries: [
                    { message: { role: 'user' as const, content: '早期问题' }, origin: 'public' as const, turn: 1 },
                    {
                        message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: '早期回答' }] },
                        origin: 'self' as const,
                        turn: 1,
                    },
                ],
            }),
            allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
            maxSteps: DEFAULT_MAX_STEPS,
            maxRetries: MAX_RETRIES,
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            run,
        });
        session.subscribe((event) => events.push(event));
        await session.post({ messageId: 'm1', text: '第一轮（轮内超线）' });
        // 轮内：一次真压都没有（不落 compact 事件，历史没被删）
        expect(events.some((event) => event.type === 'compact')).toBe(false);
        // 下一轮轮首：pending watermark 被 shouldCompact 消费 → 真压一次（force，不看估算是否到线）
        await session.post({ messageId: 'm2', text: '第二轮' });
        const compacts = events.flatMap((event) => (event.type === 'compact' ? [event.event] : []));
        expect(compacts).toHaveLength(1);
        // 真的丢了东西（不是折一下就完）
        expect(compacts[0]!.dropped).toBeGreaterThan(0);
    });
});

describe('guardFoldSigOf：折叠视图的结构签名（policy.name + cutIndex + sorted(foldedToolCallIds)）', () => {
    it('集合与顺序无关；多折一条 / 换策略 ⇒ 签名变', () => {
        expect(guardFoldSigOf(['t2', 't1'], 3)).toBe('fold:3:t1,t2');
        expect(guardFoldSigOf(['t1', 't2'], 3)).toBe(guardFoldSigOf(['t2', 't1'], 3));
        expect(guardFoldSigOf(['t1', 't2', 't3'], 3)).not.toBe(guardFoldSigOf(['t1', 't2'], 3));
        expect(guardFoldSigOf(['t1'], 3, 'recompute')).not.toBe(guardFoldSigOf(['t1'], 3));
    });

    it('guardFoldCutIndexOf：最后一条含被折 toolCallId 的消息下标（没有 = -1）', () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            {
                role: 'tool',
                content: [
                    { type: 'tool-result', toolCallId: 't1', toolName: 'echo', output: { type: 'text', value: 'a' } },
                ],
            },
            { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't2', toolName: 'echo', output: { type: 'text', value: 'b' } }] },
        ];
        expect(guardFoldCutIndexOf(messages, [])).toBe(-1);
        expect(guardFoldCutIndexOf(messages, ['t1'])).toBe(1);
        expect(guardFoldCutIndexOf(messages, ['t1', 't2'])).toBe(2);
    });
});

describe.skip('agent 层触发条件：onGuardFold 只在已发过前缀的折点变化时调', () => {
    const stream = (parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult => ({
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
            },
        }),
    });
    const textReply = () =>
        stream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
        ]);
    const toolCallReply = (callId: string): LanguageModelV3StreamResult =>
        stream([
            { type: 'stream-start', warnings: [] },
            { type: 'tool-input-start', id: callId, toolName: 'echo' },
            { type: 'tool-input-delta', id: callId, delta: '{}' },
            { type: 'tool-input-end', id: callId },
            { type: 'tool-call', toolCallId: callId, toolName: 'echo', input: '{}' },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
        ]);
    const BOT: Bot = { id: 'bot-1', name: 'bot', color: '#000', persona: '测试', homeChatId: 'chat-1', modelKey: 'stub/model' };
    const initialMessages = (): ModelMessage[] => [
        { role: 'user', content: '开始' },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'old1', toolName: 'echo', input: '{}' }] },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: 'old1',
                    toolName: 'echo',
                    output: { type: 'text', value: 'x'.repeat(9000) },
                },
            ],
        },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'old2', toolName: 'echo', input: '{}' }] },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: 'old2',
                    toolName: 'echo',
                    output: { type: 'text', value: 'y'.repeat(9000) },
                },
            ],
        },
    ];

    async function run(opts: { watermarkReturns: boolean }) {
        let call = 0;
        let toolExecs = 0;
        const watermarkKinds: string[] = [];
        let guardFolds = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'model',
            doStream: () => {
                call += 1;
                // 步 0：小输出（折点不变，只是追加）→ 步 1：大输出（折点前移）→ 步 2：结束
                if (call === 1) return Promise.resolve(toolCallReply('c1'));
                if (call === 2) return Promise.resolve(toolCallReply('c2'));
                return Promise.resolve(textReply());
            },
        });
        const tools = {
            echo: tool({
                description: 'echo',
                inputSchema: z.object({}),
                execute: async () => {
                    toolExecs += 1;
                    return toolExecs === 1 ? 'ok' : 'z'.repeat(20000);
                },
            }),
        };
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT,
            modelKey: 'stub/model',
            model,
            messages: initialMessages(),
            signal: new AbortController().signal,
            tools,
            // 20k 窗口 + ceilingRatio 0.2 ⇒ 触发线 4k / 折到 3.2k：两条 9000 字符的工具输出（≈4.5k token）一进来就超线
            windowTokens: 20_000,
            getCompactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2 }),
            onWatermark: async (kind) => {
                watermarkKinds.push(kind);
                return opts.watermarkReturns;
            },
            onGuardFold: async () => {
                guardFolds += 1;
            },
        })) {
            /* 吃完 */
        }
        return { watermarkKinds, guardFolds, calls: model.doStreamCalls.length };
    }

    it('折点变化就登记（步 0 折叠改前缀 + 步 2 折点前移；不再由 onWatermark 处理）', async () => {
        const { watermarkKinds, guardFolds, calls } = await run({ watermarkReturns: true });
        expect(calls).toBe(3);
        expect(watermarkKinds).toEqual(['watermark']);
        // #321 起不再由 onWatermark 返回值抑制：步 0 折叠改了前缀登记 1 次 + 步 2 折点前移 1 次
        expect(guardFolds).toBe(2);
    });

    it('onWatermark 不处理（压不动 / 抛错 → 返回 false）也是同一结果：折点变化就登记 onGuardFold', async () => {
        const { guardFolds } = await run({ watermarkReturns: false });
        // 步 0 登记 1 次 + 步 2 折点前移 1 次
        expect(guardFolds).toBe(2);
    });
});

