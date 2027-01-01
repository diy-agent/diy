// context-guard.test.ts —— 轮内水位的三条边界。
//
// 这里锁的是**判据**，不是「别的代码会不会调它」：
//   · 没超水位 ⇒ 一个字节都不改（砸前缀缓存是真实成本）；
//   · 超了 ⇒ 只折最早的**工具输出**，toolCallId / 配对 / 消息顺序全保留；
//   · 窗口未知 ⇒ 不猜（与压缩判据同一条规矩：猜窗口只会更糟）。

import { describe, expect, it } from 'vitest';

import type { ModelMessage } from 'ai';

import {
    cacheExpiredTriggerOf,
    diagnoseWatermark,
    estimateMessagesTokens,
    guardFoldCutIndexOf,
    guardFoldSigOf,
    guardMessages,
    shouldCompact,
    watermarkOf,
} from '@diy-agent/agent';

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
        expect(output.value).toContain('已省略');
        // 原数组没被就地改（只影响这一次请求）
        const original = messages[2] as { content: Array<{ output: { value: string } }> };
        expect(original.content[0]!.output.value).toHaveLength(400_000);
    });

    it('越早的工具输出越先被折（后面的步骤还在用最近的）', async () => {
        const messages: ModelMessage[] = [...toolPair('t1', 300_000), ...toolPair('t2', 300_000)];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        const first = (guard!.messages[1] as { content: Array<{ output: { value: string } }> }).content[0]!;
        expect(first.output.value).toContain('已省略');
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
        expect(output.value[0]!.text).toContain('已省略');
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

/** tool 消息里的文本输出（折过的会变成 marker 串） */
function toolValues(messages: readonly ModelMessage[]): string[] {
    return messages
        .filter((message) => message.role === 'tool')
        .map((message) => {
            const part = (message.content as Array<{ output: { value: string } }>)[0]!;
            return part.output.value;
        });
}

describe('轮内护栏：折点锁住 / 再超才再折一档（#334 u2 P0 不变量）', () => {
    // 20k 窗口 + ceilingRatio 0.2 ⇒ 触发线 4000；foldToRatio 缺省 0.16 ⇒ 折到 3200。
    // toolPair(20_000 字符) ≈ 5060 token：单条一进来就超线；折后 ≈ 136 token。
    const OPTS = { windowTokens: 20_000, ceilingRatio: 0.2 } as const;

    it('跨步锁住：已折的不摆回（即使本步低于触发线）；追加小输出也不多折', () => {
        const m1: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        const r1 = watermarkOf(m1, OPTS).result!;
        expect(r1).not.toBeNull();
        expect(r1.foldedIds).toEqual(['t1']);
        expect(toolValues(r1.messages)[0]).toContain('已省略');

        // 下一步：把 foldedIds 传回（模拟 agent 的 guardFoldedIds 台账）→ 视图仍是折的（不摆回）
        const r2 = watermarkOf(m1, { ...OPTS, foldedIds: r1.foldedIds }).result!;
        expect(r2).not.toBeNull();
        expect(r2.foldedIds).toEqual(['t1']);
        expect(r2.collapsed).toBe(1);
        expect(toolValues(r2.messages)[0]).toContain('已省略');
        expect(r2.after).toBe(r1.after);

        // 窗口变大、原始总量低于触发线（5069 < 20000）→ 只要有 locked 也照样保持折叠视图
        const below = watermarkOf(m1, { ...OPTS, windowTokens: 100_000, foldedIds: r1.foldedIds }).result!;
        expect(below).not.toBeNull();
        expect(below.foldedIds).toEqual(['t1']);
        expect(toolValues(below.messages)[0]).toContain('已省略');

        // 追加一个小工具输出（折后总量仍低于触发线）⇒ 只保持 t1 折，不多折 t2
        const m2: ModelMessage[] = [...m1, ...toolPair('t2', 5_000)];
        const r3 = watermarkOf(m2, { ...OPTS, foldedIds: r2.foldedIds }).result!;
        expect(r3).not.toBeNull();
        expect(r3.foldedIds).toEqual(['t1']);
        expect(toolValues(r3.messages)[1]).not.toContain('已省略');
    });

    it('再超才再折一档：foldedIds 只增不减，折到 ≤ foldTo', () => {
        const m1: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        const r1 = watermarkOf(m1, OPTS).result!;
        // 第 2 步加一条同样大的输出：锁住 t1 后总量重新 ≥ 触发线 → 才多折 t2
        const m2: ModelMessage[] = [...m1, ...toolPair('t2', 20_000)];
        const r2 = watermarkOf(m2, { ...OPTS, foldedIds: r1.foldedIds }).result!;
        expect(r2.foldedIds).toEqual(['t1', 't2']);
        expect(r2.collapsed).toBe(2);
        for (const id of r1.foldedIds) expect(r2.foldedIds).toContain(id);
        expect(r2.after).toBeLessThanOrEqual(3200);
        expect(toolValues(r2.messages)[1]).toContain('已省略');
    });

    it('换段签名：同折点（重复传 locked / 追加尾巴）不变；多折一条才变', () => {
        const m1: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        const r1 = watermarkOf(m1, OPTS).result!;
        const sig1 = guardFoldSigOf(r1.foldedIds, guardFoldCutIndexOf(m1, r1.foldedIds));
        expect(sig1).toBe('fold:2:t1');

        // 下一步同折点（再传 locked）—— 签名不变
        const r2 = watermarkOf(m1, { ...OPTS, foldedIds: r1.foldedIds }).result!;
        const sig2 = guardFoldSigOf(r2.foldedIds, guardFoldCutIndexOf(m1, r2.foldedIds));
        expect(sig2).toBe(sig1);

        // 追加小消息（尾巴没折）—— cutIndex 不变 → 签名不变
        const m2: ModelMessage[] = [...m1, ...toolPair('t2', 5_000)];
        const r3 = watermarkOf(m2, { ...OPTS, foldedIds: r1.foldedIds }).result!;
        const sig3 = guardFoldSigOf(r3.foldedIds, guardFoldCutIndexOf(m2, r3.foldedIds));
        expect(sig3).toBe(sig1);

        // 再超 → 多折 t2 → 签名变
        const m3: ModelMessage[] = [...m1, ...toolPair('t2', 20_000)];
        const r4 = watermarkOf(m3, { ...OPTS, foldedIds: r1.foldedIds }).result!;
        const sig4 = guardFoldSigOf(r4.foldedIds, guardFoldCutIndexOf(m3, r4.foldedIds));
        expect(sig4).not.toBe(sig1);
        expect(sig4).toBe('fold:4:t1,t2');
    });

    it('stale locked（轮间压缩后 id 已不在 messages）：不误折 / 不误报', () => {
        // 轮间压缩把旧消息删了：locked 里的 t1/t2 已不在 messages 里
        const afterCompaction: ModelMessage[] = [
            { role: 'user', content: '早期总结' },
            { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
        ];
        const stale = watermarkOf(afterCompaction, { ...OPTS, foldedIds: ['t1', 't2'] });
        expect(stale.result).toBeNull(); // 没东西可折 → null，不假装有视图

        // 旧 locked 已不在，但新来一条大输出 ≥ 触发线：照常折它，返回的 foldedIds 只剩实际折的
        const fresh: ModelMessage[] = [...afterCompaction, ...toolPair('t9', 20_000)];
        const res = watermarkOf(fresh, { ...OPTS, foldedIds: ['t1', 't2'] }).result;
        expect(res).not.toBeNull();
        expect(res!.foldedIds).toEqual(['t9']);
        expect(res!.collapsed).toBe(1);
    });

    it('minCollapsibleChars 热改大：旧 locked 折不动时不计 collapsed / 不返 foldedIds（只算真折了的）', () => {
        const m1: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        const r1 = watermarkOf(m1, OPTS).result!;
        expect(r1.foldedIds).toEqual(['t1']);

        // minChars 调到大过 20000 ⇒ t1 折不动 → 即使 locked 里有 t1，也不能假装折了
        const raised = watermarkOf(m1, { ...OPTS, foldedIds: r1.foldedIds, minCollapsibleChars: 50_000 });
        expect(raised.result).toBeNull();

        // 同上，但新来一条更大（30000）的输出：只折新的 t9，旧 locked t1 不进 foldedIds
        const m2: ModelMessage[] = [...m1, ...toolPair('t9', 30_000)];
        const r2 = watermarkOf(m2, { ...OPTS, foldedIds: r1.foldedIds, minCollapsibleChars: 25_000 }).result;
        expect(r2!.foldedIds).toEqual(['t9']);
        expect(r2!.collapsed).toBe(1);
    });
});

/** tool 消息（单条 tool-result，output 为 text） */
function toolMessageOf(toolCallId: string, value: string): ModelMessage {
    return {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId, toolName: 'bash', output: { type: 'text', value } }],
    };
}

/** bash 风格的「YAML 头 + 正文」文本（`truncated` 行可换成对象 / false） */
function bashResultOf(body: string, truncated = 'truncated: false'): string {
    return `---\nok: true\nexit_code: 0\nduration_ms: 123\n${truncated}\n---\n${body}`;
}

describe('折叠只折正文、保留结构化元数据（#334 u3）', () => {
    const BODY = 'b'.repeat(5_000);

    it('头原样（ok/exit_code/duration_ms 不折）+ 正文留前 200 后 200 + truncated 变对象（字符口径）', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, toolMessageOf('t1', bashResultOf(BODY))];
        const res = guardMessages(messages, { windowTokens: 1_000 });
        expect(res).not.toBeNull();
        const out = toolValues(res!.messages)[0]!;
        expect(out).toContain('ok: true');
        expect(out).toContain('exit_code: 0');
        expect(out).toContain('duration_ms: 123');
        expect(out).toContain('truncated:\n  offset: 200\n  size: 4600');
        expect(out).not.toContain('truncated: false');
        const outBody = out.slice(out.indexOf('\n---\n') + 5);
        expect(outBody.startsWith('b'.repeat(200))).toBe(true);
        expect(outBody.endsWith('b'.repeat(200))).toBe(true);
        expect(outBody).toContain('已省略 4600 字符（offset 200）');
    });

    it('resumeOf 给了就写进 truncated.resume 与正文 marker', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, toolMessageOf('t1', bashResultOf(BODY))];
        const res = guardMessages(messages, { windowTokens: 1_000, resumeOf: () => '/tmp/toolout/t1.txt' });
        const out = toolValues(res!.messages)[0]!;
        expect(out).toContain('  resume: /tmp/toolout/t1.txt');
        expect(out).toContain('原文：/tmp/toolout/t1.txt');
    });

    it('头里已有 resume（比如 64KB 上限写的）—— 折叠沿用（resume 不丢）', () => {
        const head = 'truncated:\n  offset: 300\n  size: 4400\n  resume: /abs/orig.txt';
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            toolMessageOf('t1', bashResultOf(BODY, head)),
        ];
        const res = guardMessages(messages, { windowTokens: 1_000 });
        const out = toolValues(res!.messages)[0]!;
        expect(out).toContain('truncated:\n  offset: 200\n  size: 4600\n  resume: /abs/orig.txt');
    });

    it('判据按**正文**长度（≥ minCollapsibleChars 才折）：头让整段过 2000 但正文 1800 不折', () => {
        const short = toolMessageOf('t1', bashResultOf('c'.repeat(1_800)));
        expect(guardMessages([{ role: 'user', content: '开始' }, short], { windowTokens: 100 })).toBeNull();
        const justEnough = toolMessageOf('t1', bashResultOf('c'.repeat(2_000)));
        expect(guardMessages([{ role: 'user', content: '开始' }, justEnough], { windowTokens: 100 })).not.toBeNull();
    });

    it('foldHeadChars / foldTailChars 可配：offset 跟着变', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, toolMessageOf('t1', bashResultOf(BODY))];
        const res = guardMessages(messages, { windowTokens: 1_000, foldHeadChars: 10, foldTailChars: 5 });
        const out = toolValues(res!.messages)[0]!;
        expect(out).toContain('truncated:\n  offset: 10\n  size: 4985');
        expect(out).toContain('已省略 4985 字符（offset 10）');
    });

    it('先被 64KB 上限截过（头里已有 truncated + <cut> marker）：offset/size 合成到同一原文坐标', () => {
        // 原文正文 20000 字符；模拟 cap：保留前 5000 + <cut …/> + 后 5000（省 10000）
        const origLen = 20_000;
        const p = 5_000;
        const s = 10_000;
        const cut = '<cut by="tool-output" scope="wire" why="budget" unit="lines" total="10" kept="4"/>';
        const viewBody = 'q'.repeat(p) + cut + 'q'.repeat(origLen - p - s);
        const head = `truncated:\n  offset: ${p}\n  size: ${s}\n  resume: /abs/out.txt`;
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, toolMessageOf('t1', bashResultOf(viewBody, head))];
        const res = guardMessages(messages, { windowTokens: 1_000 });
        const out = toolValues(res!.messages)[0]!;
        // fold 后省略的是原文 [200, 20000−200) → size = 19600（不是按视图长度的 19700−400）
        expect(out).toContain('truncated:\n  offset: 200\n  size: 19600\n  resume: /abs/out.txt');
    });

    it('foldHeadChars 越过 64KB cut 点（h > p + marker）：offset 改到 h+s−m，size 按视图长度（review 注）', () => {
        const origLen = 20_000;
        const p = 5_000;
        const s = 10_000;
        const cut = '<cut by="tool-output" scope="wire" why="budget" unit="lines" total="10" kept="4"/>';
        const viewBody = 'q'.repeat(p) + cut + 'q'.repeat(origLen - p - s);
        const head = `truncated:\n  offset: ${p}\n  size: ${s}\n  resume: /abs/out.txt`;
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            toolMessageOf('t1', bashResultOf(viewBody, head)),
        ];
        const h = 6_000; // > p + cut.length ⇒ 留头越过 marker、进入原文后半
        const t = 200;
        const res = guardMessages(messages, { windowTokens: 1_000, foldHeadChars: h, foldTailChars: t });
        const out = toolValues(res!.messages)[0]!;
        const expectOffset = h + s - cut.length;
        const expectSize = viewBody.length - h - t;
        expect(out).toContain(`truncated:\n  offset: ${expectOffset}\n  size: ${expectSize}`);
    });
});