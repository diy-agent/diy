// errors-facts.test.ts —— 「失败的机器可读事实」（界面错误卡就是靠它）。
//
// 为什么要钉：`message` 是翻译过的人话，翻译会丢真相（2026-11-30：网关 429 过载那句里连
// "429" 都没有）。事实只能从原始错误里判；判错一次，用户就会对着一个永远不会成功的请求重试。

import { describe, expect, it } from 'vitest';

import { errorFactsOf } from '../src/errors';

/** 造一个 ai-sdk 形状的错误（`statusCode` + `responseBody` 都在顶层） */
function apiError(statusCode: number, message: string, body?: string): Error {
    const error = new Error(message) as Error & { statusCode?: number; responseBody?: string; name: string };
    error.name = 'AI_APICallError';
    error.statusCode = statusCode;
    if (body !== undefined) error.responseBody = body;
    return error;
}

describe('errorFactsOf', () => {
    it('网关 429：归因 gateway、可重试、带状态码与原始错误', () => {
        const facts = errorFactsOf(apiError(429, 'The inference service is overloaded. Please try again later.'));
        expect(facts.code).toBe('gateway/429');
        expect(facts.origin).toBe('gateway');
        expect(facts.retryable).toBe(true);
        expect(facts.httpStatus).toBe(429);
        expect(facts.raw?.type).toBe('AI_APICallError');
        expect(facts.raw?.message).toContain('overloaded');
    });

    it('401 / 403：归因 provider、**不值得重试**（重试只会一直失败）', () => {
        const facts = errorFactsOf(apiError(401, 'invalid api key'));
        expect(facts.code).toBe('provider/401');
        expect(facts.retryable).toBe(false);
    });

    it('5xx：可重试；其余 4xx：不可', () => {
        expect(errorFactsOf(apiError(503, 'boom')).retryable).toBe(true);
        expect(errorFactsOf(apiError(400, 'bad request')).retryable).toBe(false);
    });

    it('请求没送达（EPIPE）：归因 network、可重试、码里带出 errno', () => {
        const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        const facts = errorFactsOf(error);
        expect(facts.code).toBe('network/EPIPE');
        expect(facts.origin).toBe('network');
        expect(facts.retryable).toBe(true);
        expect(facts.httpStatus).toBeUndefined();
    });

    it('上下文超窗：归因 context、不可重试（压过还超就只能换模型）', () => {
        const facts = errorFactsOf(apiError(400, 'This model\'s maximum context length is 1048576 tokens'));
        expect(facts.code).toBe('context/overflow');
        expect(facts.origin).toBe('context');
        expect(facts.retryable).toBe(false);
    });

    it('认不出来就老实说 unknown，不假报成可重试', () => {
        const facts = errorFactsOf(new Error('something odd'));
        expect(facts.code).toBe('app/unknown');
        expect(facts.retryable).toBe(false);
    });

    it('上游错误体截断到 2KB（别把整页塞进条目）', () => {
        const facts = errorFactsOf(apiError(500, 'boom', 'x'.repeat(5000)));
        expect(facts.raw?.responseBody?.length).toBeLessThan(2100);
        expect(facts.raw?.responseBody?.endsWith('…')).toBe(true);
    });
});
