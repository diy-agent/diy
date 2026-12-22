// shouldOfferRetry —— 「重试」按钮该不该出现。
//
// 用户 2026-12-22：「报错后有的不能重试，都给重试按钮」——
// 以前排除的 429 / 额度不足 / 上下文超窗 现在也一律给；只有「没有可重发的人话」才不给。

import { describe, expect, it } from 'vitest';
import { shouldOfferRetry } from '../src/retry';

const text = '你好';

describe('shouldOfferRetry', () => {
    it('普通报错（可重发）⇒ 给', () => {
        expect(shouldOfferRetry(text)).toBe(true);
    });

    it('429 / 额度不足 402 / 上下文超窗 ⇒ 也给（人可能已换模型 / 充值 / 等到了重置）', () => {
        expect(shouldOfferRetry('继续做')).toBe(true);
    });

    it('没有可重发的人话 ⇒ 不给（点了没反应的按钮比没有更糟）', () => {
        expect(shouldOfferRetry(undefined)).toBe(false);
        expect(shouldOfferRetry('   ')).toBe(false);
    });
});
