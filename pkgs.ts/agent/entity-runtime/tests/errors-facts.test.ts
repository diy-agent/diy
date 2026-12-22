// errors-facts.test.ts —— 「失败的机器可读事实」（界面错误卡就是靠它）。
//
// 为什么要钉：`message` 是翻译过的人话，翻译会丢真相（2026-11-30：网关 429 过载那句里连
// "429" 都没有）。事实只能从原始错误里判；判错一次，用户就会对着一个永远不会成功的请求重试。

import { describe, expect, it } from 'vitest';

import { errorFactsOf, friendlyError } from '@diy-agent/agent';

/** 造一个 ai-sdk 形状的错误（`statusCode` + `responseBody` 都在顶层） */
function apiError(statusCode: number, message: string, body?: string): Error {
    const error = new Error(message) as Error & { statusCode?: number; responseBody?: string; name: string };
    error.name = 'AI_APICallError';
    error.statusCode = statusCode;
    if (body !== undefined) error.responseBody = body;
    return error;
}

describe('errorFactsOf', () => {
    it('网关 429：归因 gateway、可重试、带状态码与原始错误', async () => {
        const facts = errorFactsOf(apiError(429, 'The inference service is overloaded. Please try again later.'));
        expect(facts.code).toBe('gateway/429');
        expect(facts.origin).toBe('gateway');
        expect(facts.retryable).toBe(true);
        expect(facts.httpStatus).toBe(429);
        expect(facts.raw?.type).toBe('AI_APICallError');
        expect(facts.raw?.message).toContain('overloaded');
    });

    it('401 / 403：归因 provider、**不值得重试**（重试只会一直失败）', async () => {
        const facts = errorFactsOf(apiError(401, 'invalid api key'));
        expect(facts.code).toBe('provider/401');
        expect(facts.retryable).toBe(false);
    });

    it('5xx / 429 可重试；**参数类 400 不可**（2026-12-06 口径反转）', async () => {
        // 背景：旧实现是 `status === 429 || 408 || >= 500`，于是 “The request body did not
        // arrive in time” 这类**上游一时的脾气**被判死 —— 一天 7 次整轮作废，用户得手打「继续」。
        // 现在的口径：默认重试，只有「重发也不可能变」的才不重。
        expect(errorFactsOf(apiError(503, 'boom')).retryable).toBe(true);
        // 参数真错：重发一百次也一样
        expect(errorFactsOf(apiError(400, 'unsupported parameter: foo')).retryable).toBe(false);
        expect(errorFactsOf(apiError(400, 'invalid parameter: temperature')).retryable).toBe(false);
        // 上游一时的脾气：必须重试
        expect(errorFactsOf(apiError(400, 'The request body did not arrive in time.')).retryable).toBe(true);
        expect(errorFactsOf(apiError(400, 'bad request')).retryable).toBe(true);
    });

    it('“did not arrive in time”不被当成参数错（它是偶发，要重试）', async () => {
        // 反例保护：`invalid_request_error` 这类字样也出现在**偶发**错误体里（上游统一信封），
        // 所以判据必须先排除「明确偶发」的措辞再说参数错。
        const facts = errorFactsOf(
            apiError(400, 'x', '{"error":{"message":"The request body did not arrive in time.","type":"invalid_request_error"}}'),
        );
        expect(facts.retryable).toBe(true);
    });

    it('请求没送达（EPIPE）：归因 network、可重试、码里带出 errno', async () => {
        const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        const facts = errorFactsOf(error);
        expect(facts.code).toBe('network/EPIPE');
        expect(facts.origin).toBe('network');
        expect(facts.retryable).toBe(true);
        expect(facts.httpStatus).toBeUndefined();
    });

    it('上下文超窗：归因 context、不可重试（压过还超就只能换模型）', async () => {
        const facts = errorFactsOf(apiError(400, 'This model\'s maximum context length is 1048576 tokens'));
        expect(facts.code).toBe('context/overflow');
        expect(facts.origin).toBe('context');
        expect(facts.retryable).toBe(false);
    });

    it('认不出来就老实说 unknown，不假报成可重试', async () => {
        const facts = errorFactsOf(new Error('something odd'));
        expect(facts.code).toBe('app/unknown');
        expect(facts.retryable).toBe(false);
    });

    it('模型未启用（ModelUnavailableError）：码是 model/disabled、不可重试、带 model 事实', async () => {
        const error = Object.assign(new Error('模型 opencode/deepseek-v4-flash 未启用，禁止使用（model.yaml 的 filter.exclude 把它关了）。'), {
            name: 'ModelUnavailableError',
            code: 'model/disabled',
            providerId: 'opencode',
            modelId: 'deepseek-v4-flash',
            reason: 'disabled',
        });
        const facts = errorFactsOf(error);
        expect(facts.code).toBe('model/disabled');
        expect(facts.origin).toBe('app');
        expect(facts.retryable).toBe(false);
        expect(facts.model).toEqual({ providerId: 'opencode', modelId: 'deepseek-v4-flash', reason: 'disabled' });
        // 话术原样用抛出层的人话（不能被 401/429 那些正则再猜一遍）
        expect(friendlyError(error)).toContain('未启用，禁止使用');
    });

    it('模型目录里没有（model/not-found）：码与 reason 分开', async () => {
        const error = Object.assign(new Error('模型目录里没有 acme/nope'), {
            name: 'ModelUnavailableError',
            code: 'model/not-found',
            providerId: 'acme',
            modelId: 'nope',
            reason: 'missing',
        });
        expect(errorFactsOf(error)).toMatchObject({
            code: 'model/not-found',
            origin: 'app',
            retryable: false,
            model: { providerId: 'acme', modelId: 'nope', reason: 'missing' },
        });
    });

    it('上游错误体截断到 2KB（别把整页塞进条目）', async () => {
        const facts = errorFactsOf(apiError(500, 'boom', 'x'.repeat(5000)));
        expect(facts.raw?.responseBody?.length).toBeLessThan(2100);
        expect(facts.raw?.responseBody?.endsWith('…')).toBe(true);
    });
});
