// cache-state.test.ts —— 缓存剩余时间估算（#240 调研 §6.2）。
//
// 判据：
//   · TTL 表：opencode-go = 40m，未知 provider / 空 = 5m 兜底；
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
const T0 = 1_800_000_000_000;

describe('cacheTtlOf', () => {
    it('opencode-go = 40m；未知 / 空 = 5m 兜底', () => {
        expect(cacheTtlOf('opencode-go')).toBe(40 * MIN);
        expect(cacheTtlOf('opencode-go')).toBe(CACHE_TTL_FALLBACK_MS * 8);
        expect(cacheTtlOf('deepseek')).toBe(CACHE_TTL_FALLBACK_MS);
        expect(cacheTtlOf('')).toBe(CACHE_TTL_FALLBACK_MS);
        expect(cacheTtlOf(undefined)).toBe(CACHE_TTL_FALLBACK_MS);
    });
});

describe('cacheStateOf', () => {
    it('空闲 10m（opencode-go）：未过期、不算临近', () => {
        const state = cacheStateOf({
            now: T0 + 10 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            providerId: 'opencode-go',
        });
        expect(state.ttlMs).toBe(40 * MIN);
        expect(state.idleMs).toBe(10 * MIN);
        expect(state.expiresAt).toBe(T0 + 40 * MIN);
        expect(state.expired).toBe(false);
        expect(state.expiring).toBe(false);
        expect(state.estHitPct).toBeCloseTo(0.9, 6);
    });

    it('空闲 30m（TTL×0.75）起算临近过期', () => {
        const state = cacheStateOf({
            now: T0 + 40 * MIN * CACHE_EXPIRING_RATIO,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 800,
            providerId: 'opencode-go',
        });
        expect(state.expiring).toBe(true);
        expect(state.expired).toBe(false);
    });

    it('空闲 45m：已过期（不再算临近）', () => {
        const state = cacheStateOf({
            now: T0 + 45 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 0,
            providerId: 'opencode-go',
        });
        expect(state.expired).toBe(true);
        expect(state.expiring).toBe(false);
        expect(state.estHitPct).toBe(0);
    });

    it('未知 provider 用 5m 兜底：空闲 5m 就过期', () => {
        const state = cacheStateOf({
            now: T0 + 5 * MIN,
            lastRequestAt: T0,
            inputTokens: 100,
            cacheReadTokens: 50,
            providerId: 'deepseek',
        });
        expect(state.ttlMs).toBe(5 * MIN);
        expect(state.expired).toBe(true);
    });

    it('动态估算的 ttlMs 覆盖固定表（同一份估算供 chip 与压缩触发）', () => {
        const state = cacheStateOf({
            now: T0 + 20 * MIN,
            lastRequestAt: T0,
            inputTokens: 1000,
            cacheReadTokens: 900,
            providerId: 'opencode-go',
            ttlMs: 15 * MIN,
        });
        expect(state.ttlMs).toBe(15 * MIN);
        expect(state.expired).toBe(true);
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
            now: T0 + 45 * MIN,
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
            now: T0 + 45 * MIN,
            lastRequestAt: T0,
            inputTokens: 200_000,
            cacheReadTokens: 0,
            providerId: 'opencode-go',
        });
        expect(state.missExtraCost).toBeUndefined();
        expect(state.missMultiple).toBeUndefined();
    });
});
