// strategies/providers/index.ts — provider 策略注册表
//
// 2026-12-07：按 **provider id** 查，不再按 host 匹配。
// 未知 provider = 标准 OpenAI-compatible，不附加任何行为；没有 passthrough / 占位策略。
//
// 实例持有策略表（构造时注入），不提供模块级全局表 ——
// 组合根显式 `new ProviderStrategies(new Map([...]))` 再往下传（2026-12-21 用户裁）。

import type { ProviderStrategy } from '../types.js';

export { opencodeProvider } from './opencode/index.js';

/** provider 策略表：按 provider id 查。策略表在构造时注入（实例变量） */
export class ProviderStrategies {
    constructor(private readonly strategies: ReadonlyMap<string, ProviderStrategy>) {}

    /** 取 provider 的策略；未登记 = undefined（标准行为） */
    strategyFor(providerId: string): ProviderStrategy | undefined {
        return this.strategies.get(providerId.trim());
    }
}
