// shouldOfferRetry —— 「重试」按钮该不该出现（用户 2026-12-10）。
//
// 用户原话：「有些失败不需要重试，直接失败，比如额度不足 / 429 本来就是访问太多了」。
// 判据在 chat-core 收成一份，两面共用；这里钉住四类。

import { describe, expect, it } from 'vitest';
import { shouldOfferRetry } from '../src/retry';

const text = '你好';

describe('shouldOfferRetry', () => {
    it('普通报错（可重发）⇒ 给', () => {
        expect(shouldOfferRetry({ code: 'app/unknown', origin: 'app' }, '炸了', text)).toBe(true);
    });

    it('429 / 上游限流 ⇒ 不给（等一等，不是再试一次）', () => {
        expect(shouldOfferRetry({ code: 'gateway/429', origin: 'gateway', httpStatus: 429 }, '限流', text)).toBe(false);
        expect(shouldOfferRetry({ code: 'x', origin: 'gateway', httpStatus: 429 }, '限流', text)).toBe(false);
    });

    it('额度不足 ⇒ 不给（要换模型 / 等重置）', () => {
        expect(shouldOfferRetry(undefined, '模型额度已用尽。换一个模型，或等它重置', text)).toBe(false);
        expect(shouldOfferRetry(undefined, 'insufficient_quota', text)).toBe(false);
    });

    it('上下文超窗 ⇒ 不给（重发还是同一份超长上下文）', () => {
        expect(shouldOfferRetry({ code: 'context/overflow', origin: 'context' }, '超窗', text)).toBe(false);
    });

    it('没有可重发的人话 ⇒ 不给（点了没反应的按钮比没有更糟）', () => {
        expect(shouldOfferRetry(undefined, '炸了', undefined)).toBe(false);
        expect(shouldOfferRetry(undefined, '炸了', '   ')).toBe(false);
    });
});
