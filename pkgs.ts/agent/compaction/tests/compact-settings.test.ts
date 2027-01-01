// compact-settings.test.ts —— 压缩配置契约（Work #334）：缺省值 / 归一 / 比例口径。
//
// 口径来源（2027-01-01 晨间与 ChatGPT/豆包辩论后的用户拍板）：
//   · 删 triggerTokens，轮首/轮内统一为 ceilingRatio + foldToRatio 一对比例；
//   · foldToRatio 默认 0.16；foldHeadChars / foldTailChars 默认 200；
//   · minCollapsibleChars 2000 / toolOutputMaxBytes 65536 / toolOutputMaxLines 2000；
//   · 非法 / 没写 ⇒ 回缺省值。

import { describe, expect, it } from 'vitest';

import {
    DEFAULT_COMPACT_SETTINGS,
    normalizeCompactSettings,
    ratioTokensOf,
    type CompactSettingsIssue,
} from '../src/compact-settings';

describe('DEFAULT_COMPACT_SETTINGS', () => {
    it('缺省值与晨间共识一致', () => {
        expect(DEFAULT_COMPACT_SETTINGS).toEqual({
            strategy: 'fold',
            keepTurns: 0,
            ceilingRatio: 0.9,
            foldToRatio: 0.16,
            foldHeadChars: 200,
            foldTailChars: 200,
            minCollapsibleChars: 2000,
            toolOutputMaxBytes: 65536,
            toolOutputMaxLines: 2000,
            toolResultHardLimitBytes: 102400,
        });
    });
});

describe('normalizeCompactSettings', () => {
    it('空 / 缺省 → 全缺省值', () => {
        expect(normalizeCompactSettings(undefined)).toEqual(DEFAULT_COMPACT_SETTINGS);
        expect(normalizeCompactSettings({})).toEqual(DEFAULT_COMPACT_SETTINGS);
    });

    it('合法字段照收（整数取整）', () => {
        const got = normalizeCompactSettings({
            ceilingRatio: 0.8,
            foldToRatio: 0.4,
            foldHeadChars: 120,
            foldTailChars: 80,
            minCollapsibleChars: 3000,
            toolOutputMaxBytes: 12345.9,
            toolOutputMaxLines: 500,
            toolResultHardLimitBytes: 204800,
            keepTurns: 2,
            strategy: 'recompute',
        });
        expect(got).toEqual({
            strategy: 'recompute',
            keepTurns: 2,
            ceilingRatio: 0.8,
            foldToRatio: 0.4,
            foldHeadChars: 120,
            foldTailChars: 80,
            minCollapsibleChars: 3000,
            toolOutputMaxBytes: 12345,
            toolOutputMaxLines: 500,
            toolResultHardLimitBytes: 204800,
        });
    });

    it('比例必须 0 < foldToRatio < ceilingRatio ≤ 1；非法回退缺省并出声', () => {
        const issues: CompactSettingsIssue[] = [];
        const got = normalizeCompactSettings({ ceilingRatio: 0.5, foldToRatio: 0.6 }, issues);
        expect(got.ceilingRatio).toBe(0.9);
        expect(got.foldToRatio).toBe(0.16);
        expect(issues.length).toBeGreaterThan(0);
        expect(issues.some((i) => i.path === 'foldToRatio')).toBe(true);
    });

    it('ceilingRatio 越界（>1 / ≤0）也回缺省', () => {
        expect(normalizeCompactSettings({ ceilingRatio: 1.2 }).ceilingRatio).toBe(0.9);
        expect(normalizeCompactSettings({ ceilingRatio: 0 }).ceilingRatio).toBe(0.9);
        expect(normalizeCompactSettings({ ceilingRatio: '0.9' }).ceilingRatio).toBe(0.9);
    });

    it('旧 triggerTokens 已删：忽略并出声（不沿用）', () => {
        const issues: CompactSettingsIssue[] = [];
        const got = normalizeCompactSettings({ triggerTokens: 700000, keepTurns: 1 }, issues);
        expect(got.keepTurns).toBe(1);
        expect('triggerTokens' in got).toBe(false);
        expect(issues.some((i) => i.path === 'triggerTokens')).toBe(true);
    });

    it('其余字段非法各自回缺省，不拖累合法字段', () => {
        const got = normalizeCompactSettings({
            foldHeadChars: -1,
            foldTailChars: '200',
            minCollapsibleChars: 0,
            toolOutputMaxLines: 0,
            keepTurns: -3,
        });
        expect(got.foldHeadChars).toBe(200);
        expect(got.foldTailChars).toBe(200);
        expect(got.minCollapsibleChars).toBe(2000);
        expect(got.toolOutputMaxLines).toBe(2000);
        expect(got.keepTurns).toBe(0);
    });
});

describe('ratioTokensOf', () => {
    it('按窗口 × 比例向下取整（1M 窗口：0.90→900k，0.16→160k）', () => {
        expect(ratioTokensOf(1_000_000, 0.9)).toBe(900_000);
        expect(ratioTokensOf(1_000_000, 0.16)).toBe(160_000);
        expect(ratioTokensOf(256_000, 0.9)).toBe(230_400);
    });

    it('窗口未知 / ≤0 ⇒ 0（不猜数）', () => {
        expect(ratioTokensOf(0, 0.9)).toBe(0);
        expect(ratioTokensOf(-1, 0.9)).toBe(0);
        expect(ratioTokensOf(Number.NaN, 0.9)).toBe(0);
    });
});
