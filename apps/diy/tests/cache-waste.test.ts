// cache-waste.test.ts —— 缓存失效多花钱（Work #357 u2）。
//
// 判据（2027-01-02 用户拍板）：
//   · 失效 = cache_read / input < 0.5；只算失效请求的「多花」；
//   · extra = (input − cache_read) × (input价 − cacheRead价) × 峰谷倍率 ÷ 1e6；
//   · 无 cacheRead 价 → cacheRead 价 = input 价 ÷ 10；无价目 → 不计钱但仍算 failed；
//   · 按天（本地日期）聚合、最近 30 天（今天 + 前 29 天）；ratio = extra ÷ 当日总 cost；
//   · over = 汇总 ratio ≥ 阈值（10%）。

import { describe, expect, it } from 'vitest';

import { builtinModelPricing } from '@diy-agent/llm-provider/cost';

import {
    CACHE_WASTE_FAIL_RATIO,
    CACHE_WASTE_THRESHOLD,
    CACHE_WASTE_WINDOW_DAYS,
    cacheWasteCutoffOf,
    cacheWasteDateOf,
    cacheWasteOf,
    type CacheWasteRates,
    type CacheWasteRequestRow,
} from '../server/cache-waste';

const pricing = builtinModelPricing();

/** 价目：input 10 USD/1M、cacheRead 1 USD/1M（无峰谷策略 → factor 1） */
const RATES: Readonly<Record<string, CacheWasteRates>> = {
    m1: { providerId: 'prov', modelId: 'm1', cost: { input: 10, output: 30, cacheRead: 1 } },
    /** 没 cacheRead 价 → 按 input ÷ 10 = 1 估 */
    m2: { providerId: 'prov', modelId: 'm2', cost: { input: 10, output: 30 } },
    /** 完全没价目 */
    m3: { providerId: 'prov', modelId: 'm3' },
};

const ratesOf = (key: string): CacheWasteRates | undefined => RATES[key];

const AT_DAY1 = new Date(2027, 0, 1, 12, 0, 0).getTime(); // 2027-01-01 12:00 本地
const AT_DAY2 = new Date(2027, 0, 2, 12, 0, 0).getTime(); // 2027-01-02 12:00 本地
const NOW = new Date(2027, 0, 2, 20, 0, 0).getTime();

function row(partial: Partial<CacheWasteRequestRow> & { at: number }): CacheWasteRequestRow {
    return {
        modelKey: 'm1',
        inputTokens: 1_000_000,
        cacheReadTokens: 200_000,
        cost: 10,
        ...partial,
    };
}

describe('cacheWasteOf', () => {
    it('失效请求的单请求多花 = (input − cache_read) × (input价 − cacheRead价) ÷ 1e6', () => {
        const snap = cacheWasteOf({ rows: [row({ at: AT_DAY1 })], ratesOf, pricing, now: NOW });
        // (1,000,000 − 200,000) × (10 − 1) / 1e6 = 7.2
        expect(snap.days).toHaveLength(1);
        expect(snap.days[0]!.extraUsd).toBeCloseTo(7.2, 10);
        expect(snap.days[0]!.failed).toBe(1);
    });

    it('失效判据 cache_read / input < 0.5：命中 50% 不算失效、不算钱', () => {
        const rows = [
            row({ at: AT_DAY1, cacheReadTokens: 500_000 }), // 0.5 → 不算
            row({ at: AT_DAY1, cacheReadTokens: 499_999 }), // < 0.5 → 算
        ];
        const snap = cacheWasteOf({ rows, ratesOf, pricing, now: NOW });
        expect(snap.total.requests).toBe(2);
        expect(snap.total.failed).toBe(1);
        expect(snap.failRatio).toBe(CACHE_WASTE_FAIL_RATIO);
        expect(snap.days[0]!.extraUsd).toBeCloseTo((500_001 * 9) / 1_000_000, 10);
    });

    it('无 cacheRead 价 → 按 cacheRead = input ÷ 10 统一估（m2 与 m1 同价）', () => {
        const snap = cacheWasteOf({ rows: [row({ at: AT_DAY1, modelKey: 'm2' })], ratesOf, pricing, now: NOW });
        expect(snap.days[0]!.extraUsd).toBeCloseTo(7.2, 10);
    });

    it('无价目（m3）→ 不计钱（extra 0）但仍算 failed', () => {
        const snap = cacheWasteOf({ rows: [row({ at: AT_DAY1, modelKey: 'm3' })], ratesOf, pricing, now: NOW });
        expect(snap.days[0]!.failed).toBe(1);
        expect(snap.days[0]!.extraUsd).toBe(0);
    });

    it('按天聚合 + 汇总：ratio = extra ÷ 当日总 cost；over = 汇总 ≥ 阈值', () => {
        const rows = [
            row({ at: AT_DAY1, cost: 8 }), // extra 7.2 / cost 8 = 90%
            row({ at: AT_DAY2, cacheReadTokens: 900_000, cost: 100 }), // 命中（90%）→ 不加 extra
        ];
        const snap = cacheWasteOf({ rows, ratesOf, pricing, now: NOW });
        expect(snap.days.map((d) => d.date)).toEqual([cacheWasteDateOf(AT_DAY1), cacheWasteDateOf(AT_DAY2)]);
        expect(snap.days[0]!.ratio).toBeCloseTo(7.2 / 8, 10);
        expect(snap.days[1]!.ratio).toBe(0);
        expect(snap.total.requests).toBe(2);
        expect(snap.total.failed).toBe(1);
        expect(snap.total.costUsd).toBeCloseTo(108, 10);
        expect(snap.total.ratio).toBeCloseTo(7.2 / 108, 10);
        expect(snap.threshold).toBe(CACHE_WASTE_THRESHOLD);
        expect(snap.over).toBe(false); // 6.7% < 10%
    });

    it('窗口：最近 30 天（今天 + 前 29 天），更早的行不算', () => {
        const cutoff = cacheWasteCutoffOf(NOW, CACHE_WASTE_WINDOW_DAYS);
        const snap = cacheWasteOf({
            rows: [row({ at: AT_DAY1 }), row({ at: cutoff - 1 })],
            ratesOf,
            pricing,
            now: NOW,
        });
        expect(snap.total.requests).toBe(1);
        expect(snap.windowDays).toBe(CACHE_WASTE_WINDOW_DAYS);
    });
});
