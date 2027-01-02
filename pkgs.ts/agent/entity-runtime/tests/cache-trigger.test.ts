// cache-trigger.test.ts —— 缓存过期触发的行为测试（不止纯函数）。
//
// Work #350：判定统一到「发请求前」一处（TurnEngine.preRequestCompaction），
// 旧的 runAgent 每步 onWatermark / initialLastRequestEndedAt 一套已删；
// 这里只留 TurnEngine / 房间层的触发与压缩卡断言（纯函数另见 context-guard.test.ts）。
import { describe, expect, it } from 'vitest';

import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';

import { HUMAN, makeChat, sleep, waitFor } from './support/harness';

type Trigger = { kind?: string; label?: string; data?: Record<string, unknown> };

const triggerOf = (compact: Record<string, unknown> | undefined): Trigger | undefined =>
    compact?.['trigger'] as Trigger | undefined;

describe('缓存过期触发', () => {
    it('turn-engine 轮首缓存过期压一次，同轮 step 0 不重复压（触发信息入卡）', async () => {
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 1,
            cacheCompactMinTokens: 1,
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compactsOf = () =>
            h
                .items()
                .map((item) =>
                    item.type === 'notice'
                        ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                        : undefined,
                )
                .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compactsOf()).toHaveLength(0);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = compactsOf();
        expect(compacts).toHaveLength(1);
        const trigger = triggerOf(compacts[0]);
        expect(trigger?.kind).toBe('cache-ttl');
        expect(trigger?.label).toContain('缓存 TTL');
        // 决策数据进卡（#321 §4.4）：idle / ttl / ttlSource / providerTtl
        const data = trigger?.data;
        expect(data?.ttlMs).toBe(1);
        expect(data?.ttlSource).toBe('estimated');
        expect(typeof data?.idleMs).toBe('number');
    });

    it('命中率降幅边缘（f(gap) ≥ p*）+ cacheHitDropAuto=true → 轮首压缩，触发 kind=cache-hit-drop + 数据入卡', async () => {
        const facts = {
            ttlMs: 60_000,
            source: 'estimated' as const,
            provider: 'stub',
            estimated: true,
            observations: 200,
            incidents: 2,
            fallbackMs: 24 * 60 * 60_000,
            lowerMs: 5 * 60_000,
            missProbAt: () => 0.25,
            bucketHitRateAt: () => 0.75,
            targetFailRate: 0.1,
        };
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 60_000,
            cacheTtlFactsOf: () => facts,
            cacheCompactMinTokens: 1,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, cacheHitDropAuto: true }),
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = h
            .items()
            .map((item) =>
                item.type === 'notice'
                    ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                    : undefined,
            )
            .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compacts).toHaveLength(1);
        const trigger = triggerOf(compacts[0]);
        expect(trigger?.kind).toBe('cache-hit-drop');
        expect(trigger?.label).toContain('命中率降幅');
        const data = trigger?.data as Record<string, unknown>;
        expect(data.missProb).toBe(0.25);
        expect(data.bucketHitRate).toBe(0.75);
        expect(data.missProbThreshold).toBe(0.1);
        expect((data.providerTtl as Record<string, unknown>).incidents).toBe(2);
    });

    it('cacheHitDropAuto 缺省 false：命中率降幅只提示、不自动压（Work #357 u3）', async () => {
        const facts = {
            ttlMs: 60_000,
            source: 'estimated' as const,
            provider: 'stub',
            estimated: true,
            observations: 200,
            incidents: 2,
            fallbackMs: 24 * 60 * 60_000,
            lowerMs: 5 * 60_000,
            missProbAt: () => 0.25,
            bucketHitRateAt: () => 0.75,
            targetFailRate: 0.1,
        };
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 60_000,
            cacheTtlFactsOf: () => facts,
            cacheCompactMinTokens: 1,
        });
        expect((await h.chat.sessionInfo())?.stats.triggers?.cacheHitDrop.auto).toBe(false);
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = h
            .items()
            .map((item) =>
                item.type === 'notice'
                    ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                    : undefined,
            )
            .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compacts).toHaveLength(0);
    });

    it('缓存 TTL 走兜底（无历史数据）→ 触发 kind=cache-ttl（data.ttlSource=fallback）', async () => {
        const facts = {
            ttlMs: 1,
            source: 'fallback' as const,
            provider: 'stub',
            estimated: false,
            observations: 0,
            incidents: 0,
            fallbackMs: 1,
            lowerMs: 5 * 60_000,
            missProbAt: () => undefined,
            bucketHitRateAt: () => undefined,
            targetFailRate: 0.1,
        };
        const h = await makeChat({
            realAgent: true,
            mockReply: 'ok',
            cacheTtlMsOf: () => 1,
            cacheTtlFactsOf: () => facts,
            cacheCompactMinTokens: 1,
        });
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        const compacts = h
            .items()
            .map((item) =>
                item.type === 'notice'
                    ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                    : undefined,
            )
            .filter((c): c is Record<string, unknown> => c !== undefined);
        expect(compacts).toHaveLength(1);
        const trigger = triggerOf(compacts[0]);
        expect(trigger?.kind).toBe('cache-ttl');
        expect(trigger?.label).toContain('兜底');
        expect((trigger?.data as Record<string, unknown>).ttlSource).toBe('fallback');
    });

    it('跨轮（停了很久的新一轮）自动压缩：idle ≥ TTL 且上下文 ≥100k 才命中；默认找回记忆（不调 LLM）', async () => {
        // 不传 cacheCompactMinTokens ⇒ 默认 100_000（CACHE_COMPACT_MIN_TOKENS）；TTL 1ms ⇒ 空闲 10ms 就超
        const h = await makeChat({ realAgent: true, mockReply: 'ok', cacheTtlMsOf: () => 1 });
        const compactsOf = () =>
            h
                .items()
                .map((item) =>
                    item.type === 'notice'
                        ? (item.data as { kind?: string; compact?: Record<string, unknown> }).compact
                        : undefined,
                )
                .filter((c): c is Record<string, unknown> => c !== undefined);
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        await sleep(10);
        await h.chat.say({ text: '第二句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 8_000);
        // 空闲够久但上下文只有几 tok（< 100k）⇒ 不触发（Cache-ttl 要「idle ≥ TTL 且 tokens ≥ 100k」两条同时成立）
        expect(compactsOf()).toHaveLength(0);

        // 堆过 100k token（CJK 1 字 ≈ 1 token）→ 下一轮发请求前命中 cache-ttl
        await h.chat.say({ text: '字'.repeat(110_000), author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 20_000);
        await sleep(10);
        await h.chat.say({ text: '最后一句', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 20_000);
        const compacts = compactsOf();
        expect(compacts).toHaveLength(1);
        expect(triggerOf(compacts[0])?.kind).toBe('cache-ttl');
        // 默认 strategy = recall（找回记忆）：simple-drop —— 不调 LLM，没有摘要（不会因 auto 烧钱）
        const events = (await h.chat.sessionInfo())?.compactions ?? [];
        expect(events).toHaveLength(1);
        expect(events[0]?.strategy).toBe('simple-drop');
        expect(events[0]?.summarized).toBe(false);
        expect(events[0]?.summaryUsage).toBeUndefined();
        expect(events[0]?.summary).toBeUndefined();
        expect(compacts[0]?.['summary']).toBeUndefined();
    }, 30_000);
});
