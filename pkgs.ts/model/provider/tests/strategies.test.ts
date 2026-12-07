// strategies.test.ts —— provider/model 策略注册表（2026-12-07 收窄后）
//
// 判据：
//   · provider 按 **provider id** 查表，不认识 = undefined（标准 OpenAI-compatible）；
//   · 只有 opencode-go 保留一个网关强制 header；
//   · 没有 host 匹配 / passthrough / venice 占位；
//   · DeepSeek 峰谷按 modelId 认，跨 provider 生效。

import { describe, expect, it } from 'vitest';

import {
    MODEL_STRATEGIES,
    PROVIDER_STRATEGIES,
    SESSION_HEADER,
    deepseekPricing,
    priceMultiplierOf,
    providerStrategyFor,
    withSessionHeader,
} from '../src/strategies/index.js';
import type { ProviderStrategy } from '../src/strategies/types.js';

describe('providerStrategyFor（按 provider id 查）', () => {
    it('opencode-go 只有一个 session header 策略', () => {
        expect(PROVIDER_STRATEGIES.size).toBe(1);
        expect(providerStrategyFor('opencode-go')?.name).toBe('opencode');
        expect(providerStrategyFor('opencode-go')?.transformHeaders?.({}, { sessionId: 's1' })).toEqual({
            [SESSION_HEADER]: 's1',
        });
    });

    it('未知 provider / 空串 ⇒ undefined（标准行为，不附加任何东西）', () => {
        expect(providerStrategyFor('commandcode')).toBeUndefined();
        expect(providerStrategyFor('deepseek')).toBeUndefined();
        expect(providerStrategyFor('')).toBeUndefined();
    });

    it('没有 host 匹配、没有 passthrough 占位', () => {
        // 只按 id：即使 baseURL 像 opencode，也不影响查找
        expect(providerStrategyFor('opencode-go')?.name).toBe('opencode');
        expect(PROVIDER_STRATEGIES.has('venice')).toBe(false);
    });
});

describe('withSessionHeader', () => {
    it('有 sessionId 就补；空串不补；不改原对象', () => {
        const headers = { 'x-static': 'on' };
        expect(withSessionHeader(headers, { sessionId: 'ses_1' })).toEqual({
            'x-static': 'on',
            [SESSION_HEADER]: 'ses_1',
        });
        expect(withSessionHeader(headers, {})).toBe(headers);
        expect(withSessionHeader(headers, { sessionId: '' })).toBe(headers);
    });
});

describe('MODEL_STRATEGIES（DeepSeek 按 modelId，跨 provider）', () => {
    it('注册表只有 deepseek 计价；没有占位模型', () => {
        expect(MODEL_STRATEGIES).toEqual([deepseekPricing]);
    });

    it('commandcode / opencode 托管的 deepseek 都走峰谷', () => {
        const at = new Date('2026-11-24T02:00:00Z');
        expect(priceMultiplierOf({ providerId: 'commandcode', modelId: 'deepseek/deepseek-v4.1-flash' }, at)).toEqual({
            factor: 2,
            label: 'peak',
        });
        expect(priceMultiplierOf({ providerId: 'opencode-go', modelId: 'deepseek-v4-flash' }, at).factor).toBe(2);
    });

    it('非 deepseek 模型 = 原价', () => {
        expect(
            priceMultiplierOf({ providerId: 'commandcode', modelId: 'gpt-6-sol' }, new Date('2026-11-24T02:00:00Z')),
        ).toEqual({ factor: 1 });
    });
});

// 类型导出仍可用（防止有人误删）
const _typeCheck: ProviderStrategy | undefined = providerStrategyFor('opencode-go');
void _typeCheck;
