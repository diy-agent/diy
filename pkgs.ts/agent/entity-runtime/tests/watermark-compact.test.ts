// watermark-compact.test.ts —— 发请求前的统一压缩判定（Work #350）。
//
// 口径：**不分轮首 / 轮中**——每次发请求前判一次（beforeStepRequest）；到线就压一次、落一张压缩卡，
// 然后**原请求接着发**（不再打断本轮、不再开压缩轮 / 继续轮）。
import { tmpdir } from 'node:os';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';

import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';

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

describe('发请求前统一压缩判定（轮中触发同一处，不打断 / 不接力）', () => {
    it('轮中到线 ⇒ 压缩一次 + 落一张结构化卡 → 原请求接着发（同一轮完成）', async () => {
        let armed = false;
        let injected = false;
        const h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            // 20k 窗口 × ceilingRatio 0.2 ⇒ 触发线 4k token：40k 字符工具输出一进来就顶过线
            windowTokens: 20_000,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.2 }),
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
        const cards = () =>
            h
                .items()
                .filter(
                    (item): item is Extract<typeof item, { type: 'notice' }> =>
                        item.type === 'notice' && typeof (item.data as { compact?: unknown }).compact === 'object',
                )
                .map((item) => (item.data as { compact: Record<string, unknown> }).compact);
        const turnEnds = () =>
            h.events.filter((event): event is Extract<typeof event, { kind: 'turn.end' }> => event.kind === 'turn.end');

        // 垫一轮历史
        await h.chat.say({ text: '记住：紫色', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 15_000);
        expect(turnEnds()).toHaveLength(1);

        // 任务轮：一步 40k 工具输出顶过线 ⇒ 下一步发请求前压一次，然后原请求接着发
        armed = true;
        await h.chat.say({ text: '跑一个大的', author: HUMAN });
        await waitFor(async () => turnEnds().length >= 2 && !h.chat.busy(), 30_000);

        // 只有 2 轮（历史 + 任务），没有「压缩轮 / 继续轮」的接力
        expect(turnEnds()).toHaveLength(2);
        expect(turnEnds()[1]!.reason.type).toBe('completed');

        // 压缩卡：单一结构化卡 + 触发信息 + 策略 + 指令区
        const card = cards().at(-1);
        expect(card).toBeDefined();
        expect(card?.['kind']).toBe('compaction');
        expect(card?.['origin']).toBe('auto');
        expect((card?.['trigger'] as { kind?: string } | undefined)?.kind).toBe('context-watermark');
        expect((card?.['trigger'] as { data?: Record<string, unknown> } | undefined)?.data?.['usedTokens']).toBeGreaterThan(0);
        expect(card?.['strategy']).toBe('recall');
        expect(card?.['dropped']).toEqual(expect.any(Number));
        expect(String(card?.['instruction'] ?? '')).toContain('压缩已完成');
        expect(String(card?.['source'] ?? '')).toContain('压缩已完成');
        // 独立压缩轮次记录：turnId 以 compact- 开头（不与对话轮混编）
        const cardItem = h
            .items()
            .find(
                (item) =>
                    item.type === 'notice' &&
                    typeof (item.data as { compact?: unknown }).compact === 'object',
            )!;
        expect(cardItem.turnId.startsWith('compact-')).toBe(true);

        // 原请求接着发：任务轮里至少有一次真正的工具输出 + 后续文本回复
        expect(h.modelCalls.length).toBeGreaterThanOrEqual(2);
    }, 40_000);
});
