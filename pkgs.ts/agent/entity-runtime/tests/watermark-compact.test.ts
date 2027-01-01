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

describe('轮内超线：只折叠 + 打 pending，不真压；下一轮轮首才真压', () => {
    it('一轮多步把请求顶过触发线 ⇒ 当轮不压（只有折叠视图），下一轮轮首统一判定压一次并落带 auto 的结论卡', async () => {
        let round = 0;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            // 20k 窗口 + ceilingRatio 0.2 ⇒ 触发线 4k / 折到 3.2k：40k 字符的工具输出一进来就顶过线
            windowTokens: 20_000,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2 }),
            mockStream: (call) => {
                if (round === 1 && call === 0) {
                    // 40k 字符 ≈ 10k token，单独就超过触发线
                    // `cwd` / `description` 都是 bash 的必填参数（2026-12-12）：模型不给会被 schema 挡掉，
                    // 这一步就不再是「40k 输出」（2026-12-12 review 抓到：漏了 description 会让这条挂）
                    return toolCall('c1', 'bash', {
                        command: "printf 'x%.0s' {1..40000}",
                        cwd: tmpdir(),
                        description: '灌 40k 输出到上下文里',
                    });
                }
                return sayAndStop(round === 0 ? '好' : '收到');
            },
        });
        const compactsOf = () =>
            h.items().filter(
                (item): item is Extract<typeof item, { type: 'notice' }> =>
                    item.type === 'notice' && item.data.kind === 'compact-result',
            );
        // 先垫两轮历史（压缩压的正是「本轮之前」的东西；只有一轮时切点会落在
        // 第一条 user 上，《压到 ≤ 上限》的判据会说无可切）
        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        await h.chat.say({ text: `背景：${'x'.repeat(4000)}`, author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        // 第二轮：一步工具输出就超线 ⇒ 该步折叠（视图）+ 打 pending，**当轮不真压**
        round = 1;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        expect(compactsOf()).toHaveLength(0);

        // 下一轮轮首：shouldCompact 统一判定（水位到线 / pending watermark）→ 真压一次
        round = 2;
        await h.chat.say({ text: '继续', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        const result = compactsOf()[0];
        expect(result).toBeDefined();
        if (result === undefined) return;
        if (result.data.compact?.kind !== 'result') return;
        // 与手动同一张卡，只多一个「自动」；真的压掉了东西（不是折一下就完）
        expect(result.data.compact.auto).toBe(true);
        expect(result.data.compact.dropped).toBeGreaterThan(0);
    }, 30_000);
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

describe('agent 层触发条件：onGuardFold 只在已发过前缀的折点变化时调', () => {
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

