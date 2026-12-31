// watermark-compact.test.ts —— 轮内首次超线：除了折本步，还真压一次（2026-12-12 用户裁）。
//
// 用户原话：「这种所有的类似的场景……我认为这就是自动压缩，需要统一」。折叠（context-guard）
// 原来只改本步请求：历史一条没少，下一步再折一遍、折点每步前移、prompt 缓存每步全 miss。
// 统一之后：首次超线 ⇉ 折本步（保证发得出去）+ 让 session 真压一次（transcript 真变短）
// + 落一张与手动同形的结论卡（带 `auto`）。

import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import {
    BASE_BACKOFF_MS,
    DEFAULT_MAX_STEPS,
    GUARD_FOLD_SEGMENT_REASON,
    guardFoldSigOf,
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

describe('轮内首次超线：折叠之外还真压一次', () => {
    it('一轮多步把请求顶过触发线 ⇒ 真压一次并落一张带 auto 的结论卡', async () => {
        let round = 0;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            // 20k 窗口 ⇒ 触发线 4k / 折到 3.2k：40k 字符的工具输出一进来就顶过线
            windowTokens: 20_000,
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
        // 先垫两轮历史（轮内压缩压的正是「本轮之前」的东西；只有一轮时切点会落在
        // 第一条 user 上，《压到 ≤ 上限》的判据会说无可切）
        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        await h.chat.say({ text: `背景：${'x'.repeat(4000)}`, author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        // 第二轮：一步工具输出就超线 ⇒ 该步折叠 + 真压一次
        round = 1;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);

        const result = h.items().find((item) => item.type === 'notice' && item.data.kind === 'compact-result');
        expect(result).toBeDefined();
        if (result === undefined || result.type !== 'notice') return;
        if (result.data.compact?.kind !== 'result') return;
        // 与手动同一张卡，只多一个「自动」；真的压掉了东西（不是折一下就完）
        expect(result.data.compact.auto).toBe(true);
        expect(result.data.compact.dropped).toBeGreaterThan(0);
    }, 30_000);
});

describe('轮内水位折叠但无旧历史可压（compact 返回 null）', () => {
    it('仍登记一条换段（guard-fold），不让发前预检把我们自己的折叠判成 unexpected', async () => {
        const BOT: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
        const resets: string[] = [];
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'm1' };
            // agent 层判定 pre-send 折叠需要真压一次 ⇒ 回调宿主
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
        const events: SessionEvent[] = [];
        const session = new TurnEngine({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT,
            modelKey: 'm',
            // 无旧历史可压：compact 返回 null
            compactor: { name: 'null-compactor', compact: () => null },
            allocateTurn: (): Turn => ({ turn: 1, turnId: 'turn-1' }),
            maxSteps: DEFAULT_MAX_STEPS,
            maxRetries: MAX_RETRIES,
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            run,
            onSegmentReset: (reason) => {
                resets.push(reason);
            },
        });
        session.subscribe((event) => events.push(event));
        await session.post({ messageId: 'm1', text: '继续干活' });
        // 折叠改变了之前发过的消息 ⇒ 必须登记换段（且不能用 COMPACT_SEGMENT_REASON：宿主侧把它当“已压过”的空操作）
        expect(resets).toEqual([GUARD_FOLD_SEGMENT_REASON]);
        // 轮内没报错
        expect(events.some((event) => event.type === 'turn.end' && !event.result.failed)).toBe(true);
    });

    it('同一步之后的折点又变了（onGuardFold）⇒ 再登记一条换段（一次不够）', async () => {
        const BOT: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
        const resets: string[] = [];
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'm1' };
            // 首次超线：onWatermark 登记一条；后续步折点又变了：onGuardFold 再登记一条
            await input.onWatermark?.('watermark');
            await input.onGuardFold?.();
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
        const events: SessionEvent[] = [];
        const session = new TurnEngine({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT,
            modelKey: 'm',
            compactor: { name: 'null-compactor', compact: () => null },
            allocateTurn: (): Turn => ({ turn: 1, turnId: 'turn-1' }),
            maxSteps: DEFAULT_MAX_STEPS,
            maxRetries: MAX_RETRIES,
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            run,
            onSegmentReset: (reason) => {
                resets.push(reason);
            },
        });
        session.subscribe((event) => events.push(event));
        await session.post({ messageId: 'm1', text: '继续干活' });
        expect(resets).toEqual([GUARD_FOLD_SEGMENT_REASON, GUARD_FOLD_SEGMENT_REASON]);
        expect(events.some((event) => event.type === 'turn.end' && !event.result.failed)).toBe(true);
    });
});

describe('guardFoldSigOf：折叠视图的「哪几条被折了」签名', () => {
    it('同下标引用不同 = 1（被折）；折点前移 ⇒ 签名变', () => {
        const a = { role: 'user', content: 'a' } as const;
        const b = { role: 'tool', content: 'b' } as const;
        const aFold = { role: 'user', content: 'a-folded' } as const;
        const bFold = { role: 'tool', content: 'b-folded' } as const;
        const messages = [a, b];
        expect(guardFoldSigOf(messages, [a, b])).toBe('00');
        expect(guardFoldSigOf(messages, [aFold, b])).toBe('10');
        expect(guardFoldSigOf(messages, [aFold, bFold])).toBe('11');
        // 折点前移（多折一条）⇒ 与上一步的签名不同（调用方据此再登记换段）
        expect(guardFoldSigOf(messages, [aFold, bFold])).not.toBe(guardFoldSigOf(messages, [aFold, b]));
    });
});
