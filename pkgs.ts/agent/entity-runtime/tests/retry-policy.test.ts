// retry-policy.test.ts —— 重试判据 / 预算 / 退避 / 人话（2026-12-06 用户WorkItem的那三条）。
//
// WorkItem原话：
//   「无法识别的错误就不要重试了，直接停下报错，但提供重试按钮供人去点即可，
//     重试策略可以指数退避策略重试 5 次，但需要显性化 UI 体现，比如『第 1 次重试...』这种，
//     并且显示特殊标志，代表并未出错退出，还在重试」
//
// 这里锁四件事（全部是纯函数，不碰网络、不碰 DB）：
//   ① **不可识别的错误不重试** —— 这是WorkItem的第一句，也是唯一的硬否定；
//   ② 可重试的类别齐全（网络 / 429 / 408 / 5xx / 超窗）、且 401/403 不在里面；
//   ③ 预算 = 5 次、退避 = 2s 起翻倍、单次封顶 30s；
//   ④ 原因的人话只有一份（`retryReasonText`），排版归客户端（`chat-core` 的 `retryLineOf`）。

import { describe, expect, it } from 'vitest';

import {
    BASE_BACKOFF_MS,
    MAX_BACKOFF_MS,
    MAX_RETRIES,
    backoffMsOf,
    canRetry,
    declinedResendText,
    retryCauseOf,
    retryReasonText,
    stallRetryCauseOf,
} from '@diy-agent/agent';
import type { ErrorFacts } from '@diy-agent/agent';

/** 一份最小事实（只填判据要看的那两个字段） */
function facts(over: Partial<ErrorFacts>): ErrorFacts {
    return { code: 'x/y', origin: 'gateway', retryable: false, ...over };
}

describe('判据：认识的重试，不认识的不重试', () => {
    it('网络层（EPIPE / ECONNRESET 一类）⇒ 重试，归因 network', async () => {
        const decision = retryCauseOf(facts({ code: 'network/EPIPE', origin: 'network', retryable: true }));
        expect(decision).toEqual({ cause: 'network', code: 'network/EPIPE' });
    });

    it('429 ⇒ rate-limit；408 / 5xx ⇒ gateway', async () => {
        expect(retryCauseOf(facts({ code: 'gateway/429', retryable: true, httpStatus: 429 }))?.cause).toBe(
            'rate-limit',
        );
        expect(retryCauseOf(facts({ code: 'gateway/408', retryable: true, httpStatus: 408 }))?.cause).toBe('gateway');
        expect(retryCauseOf(facts({ code: 'gateway/500', retryable: true, httpStatus: 500 }))?.cause).toBe('gateway');
        expect(retryCauseOf(facts({ code: 'gateway/503', retryable: true, httpStatus: 503 }))?.cause).toBe('gateway');
    });

    it('上下文超窗 ⇒ overflow（`retryable` 是 false，但压完再发是有效的）', async () => {
        expect(retryCauseOf(facts({ code: 'context/overflow', origin: 'context', retryable: false }))).toEqual({
            cause: 'overflow',
            code: 'context/overflow',
        });
    });

    it('**无法识别的错误不重试**（WorkItem第一句）', async () => {
        // 这一条是 `errors.ts::errorFactsOf` 的兜底分支：没有 HTTP 状态、也不是网络类
        expect(retryCauseOf(facts({ code: 'app/unknown', origin: 'app', retryable: false }))).toBeUndefined();
    });

    it('401 / 403 不重试（重试一百次也不会成功，只是白等 62 秒再报同一个错）', async () => {
        expect(
            retryCauseOf(facts({ code: 'provider/401', origin: 'provider', retryable: false, httpStatus: 401 })),
        ).toBeUndefined();
        expect(
            retryCauseOf(facts({ code: 'provider/403', origin: 'provider', retryable: false, httpStatus: 403 })),
        ).toBeUndefined();
    });

    it('没有事实（老服务端 / 没带 facts）⇒ 不重试（宁可少试，也别乱试）', async () => {
        expect(retryCauseOf(undefined)).toBeUndefined();
    });
});

describe('停摆：只有「本次调用一个字都没吐」才重试', () => {
    it('首包没吐字 ⇒ 重试', async () => {
        expect(stallRetryCauseOf({ phase: 'first', emittedInCall: false })).toEqual({
            cause: 'stall',
            code: 'stall/first',
        });
    });

    it('已经吐过字 ⇒ 不重试（会出现两遍话）', async () => {
        expect(stallRetryCauseOf({ phase: 'stream', emittedInCall: true })).toBeUndefined();
        // 缺省推导（没带这个字段）= 当作吐过，保守
        expect(stallRetryCauseOf({ phase: 'first' })).toBeUndefined();
    });

    it('工具时段 ⇒ 不重试（重跑工具会重复副作用）', async () => {
        expect(stallRetryCauseOf({ phase: 'tool', emittedInCall: false })).toBeUndefined();
    });
});

describe('预算与退避（5 次 / 2s 起翻倍 / 单次封顶 30s）', () => {
    it('预算是 5 次（用户原话「重试 5 次」）', async () => {
        expect(MAX_RETRIES).toBe(5);
        expect(BASE_BACKOFF_MS).toBe(2_000);
        expect(canRetry(0, MAX_RETRIES)).toBe(true);
        expect(canRetry(4, MAX_RETRIES)).toBe(true);
        expect(canRetry(5, MAX_RETRIES)).toBe(false);
        expect(canRetry(9, MAX_RETRIES)).toBe(false);
    });

    it('退避序列 = 2 / 4 / 8 / 16 / 32s，总等待 62s（与用户拍板的数字逐个对上）', async () => {
        const delays = [1, 2, 3, 4, 5].map((attempt) => backoffMsOf(attempt, BASE_BACKOFF_MS));
        expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000]);
        // 用户 2026-12-06 选的是「5 次，2s 起翻倍（2,4,8,16,32 ≈ 62s）」——
        // 这个总数不能被「单次封顶」悄悄改小（曾经是 30s ⇒ 总数变 60s，与裁定不符）
        expect(delays.reduce((sum, ms) => sum + ms, 0)).toBe(62_000);
        // 封顶值必须正好落在最后一次上：否则「预算 5 次 / 总 62s」只是注释里的说法
        expect(MAX_BACKOFF_MS).toBe(delays[delays.length - 1]);
    });

    it('封顶仍然生效（只是不去改当前这套预算的实际值）', async () => {
        // 以后若调大 MAX_RETRIES，等待不会无限翻倍 —— 封顶挡住上限
        expect(backoffMsOf(9, BASE_BACKOFF_MS)).toBe(MAX_BACKOFF_MS);
    });

    it('第 0 / 负数次也返回基数（不返回 0 或 NaN）—— 调用方少算一个边界不该炸', async () => {
        expect(backoffMsOf(0, BASE_BACKOFF_MS)).toBe(BASE_BACKOFF_MS);
        expect(backoffMsOf(-3, BASE_BACKOFF_MS)).toBe(BASE_BACKOFF_MS);
    });

    it('测试可把基数压到 0（不真等），封顶逻辑仍然成立', async () => {
        expect(backoffMsOf(1, 0)).toBe(0);
        expect(backoffMsOf(9, 0)).toBe(0);
    });
});

describe('人话：原因为界面那块字提供唯一词表', () => {
    it('每一类都有自己的人话（同一个词不能覆盖两种病）', async () => {
        const texts = (['network', 'gateway', 'rate-limit', 'overflow', 'stall'] as const).map(retryReasonText);
        expect(new Set(texts).size).toBe(texts.length);
        expect(texts.every((text) => text.trim() !== '')).toBe(true);
    });

    // 注意：**不在这里测整行排版**。「第 N/M 次重试 · 原因 · Xs 后」必须在客户端拼 ——
    // 那一行的秒数每秒自走，服务端拼出来当场就过期（见 `retry-policy.ts` 里那段说明）。
    // 排版由 `chat-core/tests/retry-event.test.ts` 的 `retryLineOf` 锁。
});

describe('declinedResendText —— 「本可重发但没重发」的文案', () => {
    // 2026-12-13 自查 turn-mxlp2uc6：跑过 26 次工具后 EPIPE，页面写「会重发一次」，
    // 实际 retries=0（安全边界：重发会重复执行工具）。口径以真发生的事为准。
    it('不提「会重发」，说清为什么没重发 + 人该做什么', async () => {
        const text = declinedResendText('network');
        expect(text).toContain('请求没送达');
        expect(text).not.toContain('会重发');
        expect(text).toContain('没有自动重发');
        expect(text).toContain('说「继续」接着来');
    });
});
