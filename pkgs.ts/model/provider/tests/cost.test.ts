// tests/cost.test.ts —— 价目 × 用量 = 金额（2026-11-30 从 model-catalog 搬来，
// 算价与模型策略同住 provider；价目数据仍在 catalog）
import { describe, expect, it } from 'vitest';

import { builtinModelPricing } from '../src/cost/index.js';

const pricing = builtinModelPricing();
const costOf = pricing.costOf.bind(pricing);

describe('costOf（上一步花费）', () => {
    it('input / output 按每 1M 计价', () => {
        // 100 输入（其中 0 缓存）+ 10 输出
        expect(costOf({ input: 1, output: 2 }, { inputTokens: 100, outputTokens: 10 })).toBeCloseTo(0.00012, 12);
    });

    it('缓存读 tokens 已含在 inputTokens 里：先扣出来，再按 cacheRead 价算（缺省 = input 价）', () => {
        // 100 输入里 40 是缓存读：60*1 + 40*(cacheRead ?? input) + 10*2
        expect(
            costOf({ input: 1, output: 2 }, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 }),
        ).toBeCloseTo(0.00012, 12);
        // 缓存读更便宜时按缓存价：60*1 + 40*0.5 + 10*2
        expect(
            costOf(
                { input: 1, output: 2, cacheRead: 0.5 },
                { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 },
            ),
        ).toBeCloseTo(0.0001, 12);
    });

    it('没有价目 ⇒ undefined（不编 0）', () => {
        expect(costOf(undefined, { inputTokens: 100, outputTokens: 10 })).toBeUndefined();
    });

    it('缓存写 tokens 也算钱：先扣出 inputTokens，再按 cacheWrite 价（缺省 = input 价）', () => {
        // 100 输入里 40 是缓存写：60*1 + 40*0.5 + 10*2
        expect(
            costOf(
                { input: 1, output: 2, cacheWrite: 0.5 },
                { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 40 },
            ),
        ).toBeCloseTo(0.0001, 12);
        // 没给写价 ⇒ 按普通输入收（与 cacheRead 缺省同口径，不凭空打折）
        expect(
            costOf({ input: 1, output: 2 }, { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 40 }),
        ).toBeCloseTo(0.00012, 12);
    });

    it('读写同时存在时三桶互不相交（不重复收费）', () => {
        // 1000 = 600 非缓存 + 300 读 + 100 写；价：1 / 2 / 0.1 / 0.5
        expect(
            costOf(
                { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
                { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 100 },
            ),
        ).toBeCloseTo((600 * 1 + 300 * 0.1 + 100 * 0.5 + 10 * 2) / 1_000_000, 12);
    });

    it('输入桶扣成负数时按 0 兜底（上游口径不一致不该算出负钱）', () => {
        expect(
            costOf({ input: 1, output: 2 }, { inputTokens: 50, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 40 }),
        ).toBeCloseTo((40 * 1 + 40 * 1 + 10 * 2) / 1_000_000, 12);
    });
});
