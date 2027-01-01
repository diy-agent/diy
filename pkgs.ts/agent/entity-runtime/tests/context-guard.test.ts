// context-guard.test.ts —— 轮内水位的三条边界。
//
// 这里锁的是**判据**，不是「别的代码会不会调它」：
//   · 没超水位 ⇒ 一个字节都不改（砸前缀缓存是真实成本）；
//   · 超了 ⇒ 只折最早的**工具输出**，toolCallId / 配对 / 消息顺序全保留；
//   · 窗口未知 ⇒ 不猜（与压缩判据同一条规矩：猜窗口只会更糟）。

import { describe, expect, it } from 'vitest';

import type { ModelMessage } from 'ai';

import { cacheExpiredTriggerOf, diagnoseWatermark, estimateMessagesTokens, guardMessages, shouldCompact, watermarkOf } from '@diy-agent/agent';

const MIN = 60_000;
const HOUR = 60 * MIN;

const big = (chars: number): string => 'x'.repeat(chars);

/** 一条 assistant 工具调用 + 它的结果（结构照 AI SDK 的形状，toolCallId 必须能对上） */
function toolPair(id: string, chars: number): ModelMessage[] {
    return [
        {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: id, toolName: 'bash', input: { command: 'ls' } }],
        },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: id,
                    toolName: 'bash',
                    output: { type: 'text', value: big(chars) },
                },
            ],
        },
    ];
}

describe('guardMessages', () => {
    it('没超水位 ⇒ null（不改任何字节）', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '你好' }, ...toolPair('t1', 4_000)];
        expect(guardMessages(messages, { windowTokens: 1_000_000 })).toBeNull();
    });

    it('窗口未知 ⇒ null（不猜窗口）', async () => {
        const messages = toolPair('t1', 400_000);
        expect(guardMessages(messages, { windowTokens: 0 })).toBeNull();
    });

    it('超水位 ⇒ 只折工具输出，toolCallId 与消息条数不变', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 400_000)];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        expect(guard!.collapsed).toBe(1);
        expect(guard!.after).toBeLessThan(guard!.before);
        // 结构原样：条数、角色、toolCallId、toolName 都不许动
        expect(guard!.messages).toHaveLength(messages.length);
        const folded = guard!.messages[2] as { content: Array<Record<string, unknown>> };
        expect(folded.content[0]!['toolCallId']).toBe('t1');
        expect(folded.content[0]!['toolName']).toBe('bash');
        const output = folded.content[0]!['output'] as { type: string; value: string };
        expect(output.type).toBe('text');
        expect(output.value).toContain('已折叠');
        // 原数组没被就地改（只影响这一次请求）
        const original = messages[2] as { content: Array<{ output: { value: string } }> };
        expect(original.content[0]!.output.value).toHaveLength(400_000);
    });

    it('越早的工具输出越先被折（后面的步骤还在用最近的）', async () => {
        const messages: ModelMessage[] = [...toolPair('t1', 300_000), ...toolPair('t2', 300_000)];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        const first = (guard!.messages[1] as { content: Array<{ output: { value: string } }> }).content[0]!;
        expect(first.output.value).toContain('已折叠');
    });

    it('system + tools 也算进水位（diy1 预检的三段之和）', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        // 只看 messages 时在线下（2 万字符 ≈ 5k token，窗口 10 万的触发线是 9 万）
        expect(guardMessages(messages, { windowTokens: 100_000 })).toBeNull();
        // 把 8.6 万的 system 算进来就超线了
        expect(guardMessages(messages, { windowTokens: 100_000, fixedTokens: 86_000 })).not.toBeNull();
    });

    it('轮内触发线与目标按比例：窗口×ceilingRatio / 折到 窗口×foldToRatio（缺省 0.90 / 0.16）', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 40_000)];
        // 10k 窗口 ⇒ ceiling 9k（4 万字符 ≈ 10k token ≥ 9k）→ 折；100k 窗口 ⇒ ceiling 90k > 10k → 不折
        expect(guardMessages(messages, { windowTokens: 10_000 })).not.toBeNull();
        expect(guardMessages(messages, { windowTokens: 100_000 })).toBeNull();
        // 把比例一对调低（ceiling 0.05 / foldTo 0.04）⇒ 大窗口也会折
        expect(
            guardMessages(messages, { windowTokens: 100_000, ceilingRatio: 0.05, foldToRatio: 0.04 }),
        ).not.toBeNull();
    });

    it('缓存过期触发判定：idle ≥ TTL 且上下文够大才触发', () => {
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 40 * 60_000, idleMs: 39 * 60_000, totalTokens: 500_000 })).toBe(false);
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 40 * 60_000, idleMs: 40 * 60_000, totalTokens: 50_000 })).toBe(false);
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 40 * 60_000, idleMs: 40 * 60_000, totalTokens: 100_000 })).toBe(true);
        expect(cacheExpiredTriggerOf({ totalTokens: 500_000 })).toBe(false);
    });

    it('统一判定 shouldCompact：水位 / 缓存过期走同一条；pending 语义（#321）', () => {
        // 水位：used ≥ 窗口 × ceilingRatio（100k 窗口 ⇒ 触发线 90k）
        expect(shouldCompact({ usedTokens: 90_000, windowTokens: 100_000 }).trigger).toBe('context-watermark');
        expect(shouldCompact({ usedTokens: 10_000, windowTokens: 100_000 }).trigger).toBeNull();
        // 触发线比例可覆盖（W×ceilingRatio；缺省 0.90）
        expect(
            shouldCompact({ usedTokens: 1_500, windowTokens: 100_000, ceilingRatio: 0.01 }).trigger,
        ).toBe('context-watermark');
        // 窗口未知 ⇒ 水位不判
        expect(shouldCompact({ usedTokens: 9_000, windowTokens: null }).trigger).toBeNull();
        // 缓存过期：idle ≥ TTL 且上下文 ≥ min
        expect(
            shouldCompact({ usedTokens: 200_000, windowTokens: 1_000_000, idleMs: 5_000, cacheTtlMs: 4_000 }).trigger,
        ).toBe('cache-ttl');
        expect(
            shouldCompact({ usedTokens: 200_000, windowTokens: 1_000_000, idleMs: 3_000, cacheTtlMs: 4_000 }).trigger,
        ).toBeNull();
        expect(
            shouldCompact({ usedTokens: 50_000, windowTokens: 1_000_000, idleMs: 5_000, cacheTtlMs: 4_000 }).trigger,
        ).toBeNull();
        // 水位优先于缓存过期
        expect(
            shouldCompact({ usedTokens: 900_000, windowTokens: 1_000_000, idleMs: 5_000, cacheTtlMs: 4_000 }).trigger,
        ).toBe('context-watermark');
        // pending watermark ⇒ 即使 used 小也算（transcript 只增，轮内看过就成立）
        expect(
            shouldCompact({ usedTokens: 1_000, windowTokens: 1_000_000, pending: 'watermark' }).trigger,
        ).toBe('context-watermark');
        // pending cache-expired 不单独触发：轮内之后已发过请求（缓存已重建），轮首只当诊断
        expect(
            shouldCompact({ usedTokens: 200_000, windowTokens: 1_000_000, pending: 'cache-expired' }).trigger,
        ).toBeNull();
    });

    it('shouldCompact 原因码（#321 §4.4）：cache-ttl-estimated / cache-ttl-fallback / cache-hit-drop', () => {
        // cache-ttl：来源 estimated vs fallback
        const estimated = shouldCompact({
            usedTokens: 200_000,
            windowTokens: 1_000_000,
            idleMs: 5_000,
            cacheTtlMs: 4_000,
            cacheTtlSource: 'estimated',
            cacheProvider: 'opencode-go',
            cacheProviderTtl: { estimated: true, observations: 200, incidents: 1, fallbackMs: 24 * HOUR, lowerMs: 40 * MIN },
            cacheBucketHitRate: 0.6,
            cacheHitMissProb: 0.2,
            cacheHitTarget: 0.1,
        });
        expect(estimated.trigger).toBe('cache-ttl');
        expect(estimated.reasonCode).toBe('cache-ttl-estimated');
        expect(estimated.data.ttlSource).toBe('estimated');
        expect(estimated.data.providerTtl?.incidents).toBe(1);

        const fallback = shouldCompact({
            usedTokens: 200_000,
            windowTokens: 1_000_000,
            idleMs: 5_000,
            cacheTtlMs: 4_000,
            cacheTtlSource: 'fallback',
        });
        expect(fallback.reasonCode).toBe('cache-ttl-fallback');
        expect(fallback.data.ttlSource).toBe('fallback');

        // cache-hit-drop：f(gap) ≥ p* 且上下文够大
        const drop = shouldCompact({
            usedTokens: 200_000,
            windowTokens: 1_000_000,
            idleMs: 60_000,
            cacheTtlMs: 24 * HOUR,
            cacheTtlSource: 'estimated',
            cacheProvider: 'opencode-go',
            cacheHitMissProb: 0.25,
            cacheHitTarget: 0.1,
            cacheBucketHitRate: 0.75,
        });
        expect(drop.trigger).toBe('cache-hit-drop');
        expect(drop.reasonCode).toBe('cache-hit-drop');
        expect(drop.data.missProb).toBe(0.25);
        expect(drop.data.bucketHitRate).toBe(0.75);
        // f(gap) 未到边缘 / 上下文太小 → 不触发
        expect(
            shouldCompact({
                usedTokens: 200_000,
                windowTokens: 1_000_000,
                idleMs: 60_000,
                cacheTtlMs: 24 * HOUR,
                cacheHitMissProb: 0.05,
                cacheHitTarget: 0.1,
            }).trigger,
        ).toBeNull();
        expect(
            shouldCompact({
                usedTokens: 50_000,
                windowTokens: 1_000_000,
                idleMs: 60_000,
                cacheTtlMs: 24 * HOUR,
                cacheHitMissProb: 0.25,
                cacheHitTarget: 0.1,
            }).trigger,
        ).toBeNull();
    });

    it('小输出不折（折了只是噪音）', async () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            ...toolPair('t1', 300),
            ...toolPair('t2', 300),
        ];
        // 窗口足够小让估算超线，但没有一条够 MIN_COLLAPSIBLE_CHARS
        expect(guardMessages(messages, { windowTokens: 10 })).toBeNull();
    });

    it('估算口径与压缩判据同源（CJK 1 字 1 token）', async () => {
        expect(estimateMessagesTokens([{ role: 'user', content: '中文中文' }])).toBeGreaterThanOrEqual(4);
    });

    /**
     * content 型工具结果（`{type:'content', value:[{type:'text',text}, …]}`）同样要能折。
     *
     * 2026-12-07 那次 1.38M token 超窗就是死在这里：水位量到了 4MB，但只认 text 型，
     * 一条都折不动 ⇒ 返回 null ⇒ 原样发 ⇒ 上游 400。
     */
    it('content 型的文本块也折，tool-result 结构保留', async () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            {
                role: 'tool',
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: 'c1',
                        toolName: 'read_image',
                        output: { type: 'content', value: [{ type: 'text', text: big(400_000) }] },
                    },
                ],
            },
        ];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        expect(guard!.collapsed).toBe(1);
        expect(guard!.after).toBeLessThan(guard!.before);
        const part = (guard!.messages[1] as { content: Array<Record<string, unknown>> }).content[0]!;
        expect(part['toolCallId']).toBe('c1');
        const output = part['output'] as { type: string; value: Array<{ type: string; text: string }> };
        expect(output.type).toBe('content');
        expect(output.value[0]!.text).toContain('已折叠');
    });

    it('超线但一条都折不动 ⇒ result 为 null，但诊断说得出「量到了」「没东西可折」', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: big(400_000) }];
        const { result, diagnosis } = watermarkOf(messages, { windowTokens: 100_000 });
        expect(result).toBeNull();
        expect(diagnosis.before).toBeGreaterThanOrEqual(diagnosis.trigger!);
        expect(diagnosis.foldableChars).toBe(0);
    });

    it('诊断与折叠同口径（折得动时 foldableChars > 0）', async () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 400_000)];
        expect(diagnoseWatermark(messages, { windowTokens: 100_000 }).foldableChars).toBe(400_000);
        expect(diagnoseWatermark(messages, { windowTokens: 100_000 }).trigger).toBe(90_000);
    });

    it('content 型里只有媒体块（没有长文本）⇒ 不假装折了', async () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            {
                role: 'tool',
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: 'c1',
                        toolName: 'read_image',
                        output: {
                            type: 'content',
                            value: [
                                { type: 'text', text: '看图' },
                                {
                                    type: 'file',
                                    mediaType: 'image/png',
                                    data: { type: 'data', data: new Uint8Array(8) },
                                },
                            ],
                        },
                    },
                ] as never,
            },
        ];
        expect(guardMessages(messages, { windowTokens: 10 })).toBeNull();
    });
});
