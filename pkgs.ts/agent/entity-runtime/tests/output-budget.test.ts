// output-budget.test.ts —— 「输入 + max_tokens ≤ 窗口」这条硬账。
//
// 反例（2026-12-01 实测）：664947 输入 + 384000 输出 > 1048576 窗口 ⇒ 上游 400，
// 整轮作废，人只看到一段英文。

import { describe, expect, it } from 'vitest';

import { MIN_OUTPUT_TOKENS, outputBudgetOf, reserveTokensOf } from '@diy-agent/agent';

describe('outputBudgetOf', () => {
    it('窗口够：一个字都不改（缩输出会让模型写不完就断）', async () => {
        const budget = outputBudgetOf({ limitOutput: 8_192, windowTokens: 200_000, inputTokens: 10_000 });
        expect(budget).toMatchObject({ maxOutputTokens: 8_192, clamped: false, reason: 'fits' });
    });

    it('输入吃掉了窗口：缩到「窗口 − 输入 − 余量」（就是那次 400 的形状）', async () => {
        const budget = outputBudgetOf({
            limitOutput: 384_000,
            windowTokens: 1_048_576,
            inputTokens: 664_947,
        });
        const reserve = reserveTokensOf(1_048_576);
        expect(budget.reason).toBe('clamped');
        expect(budget.maxOutputTokens).toBe(1_048_576 - 664_947 - reserve);
        // 缩完一定放得下：输入 + 输出 + 余量 ≤ 窗口
        expect(664_947 + budget.maxOutputTokens + reserve).toBeLessThanOrEqual(1_048_576);
    });

    it('连最小输出都放不下：报 too-tight（这一轮该先压缩，而不是发一个必被拒的请求）', async () => {
        const budget = outputBudgetOf({ limitOutput: 384_000, windowTokens: 100_000, inputTokens: 99_000 });
        expect(budget.reason).toBe('too-tight');
        expect(budget.maxOutputTokens).toBe(MIN_OUTPUT_TOKENS);
    });

    it('窗口未知：不推算（与压缩判据同一条规矩，不猜）', async () => {
        const budget = outputBudgetOf({ limitOutput: 384_000, inputTokens: 900_000 });
        expect(budget).toMatchObject({ maxOutputTokens: 384_000, clamped: false, reason: 'no-window' });
        expect(budget.detail).toBeUndefined();
    });

    it('余量随窗口走，小窗口也有下限', async () => {
        expect(reserveTokensOf(1_048_576)).toBe(20_972);
        expect(reserveTokensOf(32_000)).toBe(8_192);
    });
});
