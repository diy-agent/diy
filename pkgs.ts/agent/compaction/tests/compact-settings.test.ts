// compact-settings.test.ts —— 压缩配置契约（Work #350）：4 字段 / 逐字段默认 / 稀疏覆盖。
import { describe, expect, it } from 'vitest';

import {
    CACHE_TTL_FALLBACK_MAX_MS,
    CACHE_TTL_FALLBACK_MIN_MS,
    DEFAULT_COMPACT_SETTINGS,
    compactOverridesOf,
    normalizeCompactSettings,
    ratioTokensOf,
    type CompactSettingsIssue,
} from '../src/compact-settings';

describe('DEFAULT_COMPACT_SETTINGS', () => {
    it('只有 4 个字段，缺省固定', () => {
        expect(DEFAULT_COMPACT_SETTINGS).toEqual({
            strategy: 'recall',
            keepTurns: 0,
            ceilingRatio: 0.9,
            cacheTtlFallbackMs: 24 * 60 * 60_000,
        });
        expect(Object.keys(DEFAULT_COMPACT_SETTINGS).sort()).toEqual(
            ['cacheTtlFallbackMs', 'ceilingRatio', 'keepTurns', 'strategy'].sort(),
        );
    });
});

describe('normalizeCompactSettings', () => {
    it('空 / 缺省 → 全缺省值', () => {
        expect(normalizeCompactSettings(undefined)).toEqual(DEFAULT_COMPACT_SETTINGS);
        expect(normalizeCompactSettings({})).toEqual(DEFAULT_COMPACT_SETTINGS);
        expect(normalizeCompactSettings('garbage')).toEqual(DEFAULT_COMPACT_SETTINGS);
    });

    it('合法字段照收（整数取整）', () => {
        const got = normalizeCompactSettings({
            strategy: 'summary',
            keepTurns: 2,
            ceilingRatio: 0.8,
            cacheTtlFallbackMs: 3600000.9,
        });
        expect(got).toEqual({
            strategy: 'summary',
            keepTurns: 2,
            ceilingRatio: 0.8,
            cacheTtlFallbackMs: 3600000,
        });
    });

    it('逐字段默认：只写一个字段时其余用缺省', () => {
        expect(normalizeCompactSettings({ keepTurns: 3 })).toEqual({
            ...DEFAULT_COMPACT_SETTINGS,
            keepTurns: 3,
        });
    });

    it('旧值 fold / recompute 不兼容 → 回落 recall 并出声', () => {
        for (const old of ['fold', 'recompute']) {
            const issues: CompactSettingsIssue[] = [];
            const got = normalizeCompactSettings({ strategy: old, keepTurns: 1 }, issues);
            expect(got.strategy).toBe('recall');
            expect(got.keepTurns).toBe(1);
            expect(issues.some((i) => i.path === 'strategy')).toBe(true);
        }
    });

    it('ceilingRatio 越界（>1 / ≤0）回缺省；keepTurns 负数回缺省', () => {
        expect(normalizeCompactSettings({ ceilingRatio: 1.2 }).ceilingRatio).toBe(0.9);
        expect(normalizeCompactSettings({ ceilingRatio: 0 }).ceilingRatio).toBe(0.9);
        expect(normalizeCompactSettings({ ceilingRatio: '0.9' }).ceilingRatio).toBe(0.9);
        expect(normalizeCompactSettings({ keepTurns: -1 }).keepTurns).toBe(0);
        expect(normalizeCompactSettings({ keepTurns: 1.8 }).keepTurns).toBe(1);
    });

    it('cacheTtlFallbackMs 范围 1 分钟 ~ 7 天；越界回落 24h', () => {
        expect(normalizeCompactSettings({ cacheTtlFallbackMs: CACHE_TTL_FALLBACK_MIN_MS }).cacheTtlFallbackMs).toBe(
            CACHE_TTL_FALLBACK_MIN_MS,
        );
        expect(normalizeCompactSettings({ cacheTtlFallbackMs: CACHE_TTL_FALLBACK_MAX_MS }).cacheTtlFallbackMs).toBe(
            CACHE_TTL_FALLBACK_MAX_MS,
        );
        for (const bad of [0, -1, CACHE_TTL_FALLBACK_MIN_MS - 1, CACHE_TTL_FALLBACK_MAX_MS + 1, 'x']) {
            const issues: CompactSettingsIssue[] = [];
            const got = normalizeCompactSettings({ cacheTtlFallbackMs: bad }, issues);
            expect(got.cacheTtlFallbackMs).toBe(DEFAULT_COMPACT_SETTINGS.cacheTtlFallbackMs);
            expect(issues.some((i) => i.path === 'cacheTtlFallbackMs')).toBe(true);
        }
    });

    it('已删的旧字段（triggerTokens / foldToRatio / foldHeadChars …）不认、不进结果', () => {
        const got = normalizeCompactSettings({
            triggerTokens: 700000,
            foldToRatio: 0.16,
            foldHeadChars: 200,
            toolOutputMaxLines: 2000,
            keepTurns: 1,
        });
        expect(got).toEqual({ ...DEFAULT_COMPACT_SETTINGS, keepTurns: 1 });
    });
});

describe('compactOverridesOf', () => {
    it('只写跟缺省不同的字段（稀疏写盘）', () => {
        expect(compactOverridesOf(DEFAULT_COMPACT_SETTINGS)).toEqual({});
        expect(compactOverridesOf({ ...DEFAULT_COMPACT_SETTINGS, keepTurns: 2, strategy: 'summary' })).toEqual({
            strategy: 'summary',
            keepTurns: 2,
        });
        expect(compactOverridesOf({ ...DEFAULT_COMPACT_SETTINGS, cacheTtlFallbackMs: 3600000 })).toEqual({
            cacheTtlFallbackMs: 3600000,
        });
    });
});

describe('ratioTokensOf', () => {
    it('按窗口 × 比例向下取整（1M 窗口：0.90→900k）', () => {
        expect(ratioTokensOf(1_000_000, 0.9)).toBe(900_000);
        expect(ratioTokensOf(256_000, 0.9)).toBe(230_400);
    });

    it('窗口未知 / ≤0 ⇒ 0（不猜数）', () => {
        expect(ratioTokensOf(0, 0.9)).toBe(0);
        expect(ratioTokensOf(-1, 0.9)).toBe(0);
        expect(ratioTokensOf(Number.NaN, 0.9)).toBe(0);
    });
});
