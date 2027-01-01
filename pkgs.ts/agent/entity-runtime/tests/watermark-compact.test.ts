// watermark-compact.test.ts —— 轮内水位到线：**打断本轮** → 自动压缩轮 → 继续轮（Work #348，2026-12-31）。
//
// 历史：2026-12-12 曾「轮内首次超线就真压」；2026-12-31 #321 改成「轮内只折视图 + 打 pending，真压留给轮首」；
// #348 起不再折视图 —— 到线直接在 stopWhen 停下本轮，轮外自动开「压缩轮」（轮首 shouldCompact 同一套
// compactor + 找回记忆）→ 「继续轮」（接着被打断的那轮干）。本文件锁住这条接力链 + 刹车（上限 / 没真压）。

import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';
import {
    BASE_BACKOFF_MS,
    DEFAULT_MAX_STEPS,
    MAX_COMPACT_RELAY_HOPS,
    MAX_RETRIES,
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

    it('压缩轮没真压（compactor 返回 null / dropped 0）⇒ 不再接力，留 notice 告诉人', async () => {
        let armed = false;
        let injected = false;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            windowTokens: 20_000,
            // 摘要策略 + 永远返回 null 的 compactor ⇒ 压缩轮轮首的 compact() 真的调了、但什么都没压下来
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2, foldToRatio: 0.1, strategy: 'recompute' }),
            compactor: { name: 'null-compactor', compact: () => null },
            mockStream: (call) => {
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
        const turnEnds = () =>
            h.events.filter((event): event is Extract<typeof event, { kind: 'turn.end' }> => event.kind === 'turn.end');
        const stops = () =>
            h.items().filter(
                (item): item is Extract<typeof item, { type: 'notice' }> =>
                    item.type === 'notice' && item.data.kind === 'context-watermark-stopped',
            );

        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        armed = true;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => turnEnds().length >= 3 && !h.chat.busy(), 30_000);

        // 只有：任务轮（打断）→ 压缩轮（没压下来）；不会再开继续轮
        expect(turnEnds()).toHaveLength(3);
        expect(stops()).toHaveLength(1);
        expect(stops()[0]!.data.text).toContain('没有真的压下来');
    }, 40_000);

    it(`连着接力到上限（${String(MAX_COMPACT_RELAY_HOPS)} 张指令）仍到线 ⇒ 不再 post，留 notice`, async () => {
        let armed = false;
        let zeroSeen = 0;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            windowTokens: 20_000,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2, foldToRatio: 0.1 }),
            mockStream: (call) => {
                // 任务轮 + 前两张压缩轮都灌 40k 输出 ⇒ 一路到线，直到撞上限
                if (armed && call === 0) {
                    zeroSeen += 1;
                    if (zeroSeen <= MAX_COMPACT_RELAY_HOPS) {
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
        const stops = () =>
            h.items().filter(
                (item): item is Extract<typeof item, { type: 'notice' }> =>
                    item.type === 'notice' && item.data.kind === 'context-watermark-stopped',
            );

        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        armed = true;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => turnEnds().length >= 5 && !h.chat.busy(), 30_000);

        const ends = turnEnds();
        expect(ends).toHaveLength(5);
        // 任务轮 + 两张压缩轮都被打断；最后一张压缩轮跑完时撞上限 → 不再发继续轮
        expect(ends[1]!.reason.type).toBe('context-watermark');
        expect(ends[2]!.reason.type).toBe('context-watermark');
        expect(ends[3]!.reason.type).toBe('context-watermark');
        expect(ends[4]!.reason.type).toBe('completed');
        expect(stops()).toHaveLength(1);
        expect(stops()[0]!.data.text).toContain(`连续 ${String(MAX_COMPACT_RELAY_HOPS)} 次接力`);
    }, 40_000);
});

describe('轮首统一判定（#321）：轮内 onWatermark 只打 pending、不真压', () => {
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
