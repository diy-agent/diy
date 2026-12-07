// strategies/providers/index.ts — provider 策略注册表
//
// 2026-12-07：按 **provider id** 查，不再按 host 匹配。
// 未知 provider = 标准 OpenAI-compatible，不附加任何行为；没有 passthrough / 占位策略。

import type { ProviderStrategy } from '../types.js';
import { opencodeProvider } from './opencode/index.js';

export const PROVIDER_STRATEGIES: ReadonlyMap<string, ProviderStrategy> = new Map([
    ['opencode-go', opencodeProvider],
]);

/** 取 provider 的策略；未登记 = undefined（标准行为） */
export function providerStrategyFor(providerId: string): ProviderStrategy | undefined {
    return PROVIDER_STRATEGIES.get(providerId.trim());
}
