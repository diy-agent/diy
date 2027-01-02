// strategies/models/index.ts —— 模型族策略注册表（纯函数，零 IO）
//
// 目录约定：`models/<family>/index.ts` —— 一个模型族一个目录。
//   · 按 **modelId** 认领，不看 provider：任何厂商托管的 DeepSeek 都走同一份峰谷规则；
//   · 没认领的模型 = 原价（factor 1），不猜。
//
// 实例持有策略表（构造时注入），不提供模块级全局表 / 默认参数兜底 ——
// 组合根显式 `new ModelPricingStrategies([...])` 再往下传（2026-12-21 用户裁）。

import type { ModelPricingStrategy, PricingMultiplier } from './types.js';

export type { ModelPricingStrategy, PricingMultiplier } from './types.js';
export { deepseekPricing, isPeak } from './deepseek/index.js';

/** 模型族策略表：按顺序匹配，第一个命中的生效。策略表在构造时注入（实例变量） */
export class ModelPricingStrategies {
    constructor(private readonly strategies: readonly ModelPricingStrategy[]) {}

    /**
     * 这个模型在该时刻的计费倍率。
     *
     * 没有策略认领 ⇒ `{ factor: 1 }`（models.dev 原价）。**不要**默认成任何折扣：
     * 认不出来就按原价，宁可多算也不要少算（少算是静默错账）。
     */
    multiplierOf(
        model: { readonly providerId?: string; readonly modelId: string },
        at: Date = new Date(),
    ): PricingMultiplier {
        for (const strategy of this.strategies) {
            if (strategy.matches(model)) return strategy.multiplierAt(at);
        }
        return { factor: 1 };
    }
}
