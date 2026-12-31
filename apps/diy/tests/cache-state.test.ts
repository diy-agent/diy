// cache-state.test.ts —— 缓存剩余时间估算（#240 / #321）。
//
// 判据：
//   · 无固定表兜底：未给 ttlMs 时一律用配置兜底（默认 24h；可传 fallbackTtlMs 覆盖）；
//   · ttlSource：给了显式 ttlMs = estimated；否则 fallback（底栏不显示）；
//   · idle ≥ ttl = expired；idle ≥ ttl×0.75（未过期）= expiring；
//   · estHitPct = cacheRead / input（input=0 缺省）；
//   · missExtraCost = (input 价 − cacheRead 价) × inputTokens（缺价目缺省）；
//   · missMultiple = input 价 / cacheRead 价；
//   · 时钟回拨不算负空闲。

import { describe, expect, it } from 'vitest';

import {
    CACHE_EXPIRING_RATIO,
    CACHE_TTL_FALLBACK_MS,
    cacheStateOf,
    cacheTtlOf,
} from '../server/cache-state';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;

describe('cacheTtlOf', () => {
    it('不再用固定表：所有 provider 都返回兜底（默认 24h；可传 fallbackMs）', () => {
        expect(CACHE_TTL_FALLBACK_MS).toBe(24 * HOUR);
        expect(cacheTtlOf('opencode-go')).toBe(24 * HOUR);
        expect(cacheTtlOf('deepseek')).toBe(24 * HOUR);
        expect(cacheTtlOf('')).toBe(24 * HOUR);
        expect(cacheTtlOf(undefined)).toBe(24 * HOUR);
        expect(cacheTtlOf('opencode-go', 2 * HOUR)).toBe(2 * HOUR);
        expect(cacheTtlOf('opencode-go', 0)).toBe(24 * HOUR); // 非法 → 默认
    });
});

describe('cacheStateOf', () => {
    it('未给 ttlMs：走 24h 兜底，ttlSource=fallback', () => {
        const state = cacheStateOf({
            now: T0 + 10 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            providerId: 'opencode-go',
        });
        expect(state.ttlMs).toBe(24 * HOUR);
        expect(state.ttlSource).toBe('fallback');
        expect(state.idleMs).toBe(10 * MIN);
        expect(state.expiresAt).toBe(T0 + 24 * HOUR);
        expect(state.expired).toBe(false);
        expect(state.expiring).toBe(false);
        expect(state.estHitPct).toBeCloseTo(0.9, 6);
    });

    it('fallbackTtlMs 覆盖兜底', () => {
        const state = cacheStateOf({
            now: T0 + 6 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            fallbackTtlMs: 5 * MIN,
        });
        expect(state.ttlMs).toBe(5 * MIN);
        expect(state.ttlSource).toBe('fallback');
        expect(state.expired).toBe(true);
    });

    it('空闲 ≥ TTL×0.75 起算临近（24h 兜底 → 18h）', () => {
        const state = cacheStateOf({
            now: T0 + 24 * HOUR * CACHE_EXPIRING_RATIO,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 800,
        });
        expect(state.expiring).toBe(true);
        expect(state.expired).toBe(false);
    });

    it('空闲 25h：已过期（不再算临近）', () => {
        const state = cacheStateOf({
            now: T0 + 25 * HOUR,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 0,
        });
        expect(state.expired).toBe(true);
        expect(state.expiring).toBe(false);
        expect(state.estHitPct).toBe(0);
    });

    it('动态估算的 ttlMs 覆盖兜底 → ttlSource=estimated（同一份估算供 chip 与压缩触发）', () => {
        const state = cacheStateOf({
            now: T0 + 20 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            providerId: 'opencode-go',
            ttlMs: 15 * MIN,
        });
        expect(state.ttlMs).toBe(15 * MIN);
        expect(state.ttlSource).toBe('estimated');
        expect(state.expired).toBe(true);
    });

    it('显式 ttlSource=fallback（即使给了 ttlMs）→ 保留 fallback', () => {
        const state = cacheStateOf({
            now: T0 + 1 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            ttlMs: 24 * HOUR,
            ttlSource: 'fallback',
        });
        expect(state.ttlSource).toBe('fallback');
    });

    it('没有输入 token ⇒ 不算命中率；clock 回拨不算负空闲', () => {
        const state = cacheStateOf({
            now: T0 - 1000,
            lastRequestAt: T0,
            inputTokens: 0,
            cacheReadTokens: 0,
            providerId: 'opencode-go',
        });
        expect(state.idleMs).toBe(0);
        expect(state.estHitPct).toBeUndefined();
    });

    it('价目齐备：missExtraCost / missMultiple（200k 输入、input 0.15 / cacheRead 0.003）', () => {
        const state = cacheStateOf({
            now: T0 + 25 * HOUR,
            lastRequestAt: T0,
            inputTokens: 200_000,
            cacheReadTokens: 0,
            providerId: 'opencode-go',
            rates: { input: 0.15, cacheRead: 0.003 },
        });
        expect(state.expired).toBe(true);
        expect(state.missExtraCost).toBeCloseTo(0.0294, 6);
        expect(state.missMultiple).toBeCloseTo(50, 6);
    });

    it('缺价目 ⇒ 不算钱（不是 0）', () => {
        const state = cacheStateOf({
            now: T0 + 25 * HOUR,
            lastRequestAt: T0,
            inputTokens: 200_000,
            cacheReadTokens: 0,
            providerId: 'opencode-go',
        });
        expect(state.missExtraCost).toBeUndefined();
        expect(state.missMultiple).toBeUndefined();
    });
});
