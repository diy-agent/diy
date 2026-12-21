// cost/index.ts —— 价目 × 用量 = 金额（纯函数，无 IO）
//
// 为什么在 provider 包：价目的**来源**是 model-catalog（models.dev 快照 + model.yaml 覆盖），
// 但「这个模型怎么算钱」是模型族自己的规则（DeepSeek 峰谷就是一条）—— 2026-11-30 裁：
// 算价与模型策略同住 provider，catalog 只留价目数据。这样依赖是单向的
// （provider 不需要认识 catalog，吃的是结构相同的 `ModelRates`）。
//
// 币种：**models.dev 原生（USD / 1M tokens），不做任何汇率换算** —— 换过去就多一个会漂的数，
// 而人真正要的是「这次花了多少」，不是「折合多少」。
//
// 口径（与 model.yaml 的 `cost` 同义）：
//   · `input` / `output` = 每 1M tokens 的美元单价（**models.dev 的谷价**）
//   · `cacheRead` 缺省 = 按 `input` 计（读缓存不涨价）；`cacheWrite` 同理
//   · 缓存读 / 写 tokens **已经包含在 `inputTokens` 里**（usage 约定），先扣出来再按缓存价算
//   · 没有价目 ⇒ `undefined`（不编 0：UI 显示「—」）
//
// 峰谷：价目只有一份（谷价）；峰时段翻倍是**模型策略**（见 `strategies/models/`）。
// 调用方给 `pricing` 才会应用倍率 —— 不给 = 原价。
//
// 2026-12-21：算价的策略表是实例变量（构造时注入），不再有 `priceMultiplierOf(…, registry = 全局表)`
// 这种「全局表 + 默认参数覆盖」写法。组合根 `new ModelPricing([deepseekPricing])`（或
// `builtinModelPricing()`）再沿调用链注入。

import { ModelPricingStrategies, deepseekPricing } from '../strategies/models/index.js';
import type { ModelPricingStrategy, PricingMultiplier } from '../strategies/models/types.js';

/** 价目（与 `@diy-agent/model-catalog` 的 `ModelCatalogCost` 结构相同；USD / 1M tokens） */
export interface ModelRates {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
}

/** 一次调用的用量（只取算价需要的四项；与 session 的 TokenUsage 结构兼容） */
export interface CostUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    /**
     * 缓存写 tokens；缺省 = 上游没报。
     *
     * 它也在 `inputTokens` 里（与 cacheRead 同一条约定），所以拆桶时三个都要扣。
     * 不扣就会把写入部分当普通输入再收一遍。
     */
    readonly cacheWriteTokens?: number;
}

/** 算价的模型上下文：只有给了它，才会按模型策略（如 DeepSeek 峰谷）调倍率 */
export interface CostPricingContext {
    readonly providerId?: string;
    readonly modelId: string;
    /** 计费时刻（峰谷按它判）；缺省 = 现在 */
    readonly at?: Date;
}

/**
 * 算价器：模型族计价策略 + 价目 × 用量。
 *
 * 实例持有策略表（构造器注入）；调用方（TurnEngine / safe-agent / cost-analysis …）
 * 从构造参数拿到同一个实例，不在函数签名里逐个传策略表。
 */
export class ModelPricing {
    private readonly strategies: ModelPricingStrategies;

    constructor(strategies: readonly ModelPricingStrategy[]) {
        this.strategies = new ModelPricingStrategies(strategies);
    }

    /** 这个模型在该时刻的计费倍率（没有策略认领 ⇒ factor 1 原价） */
    multiplierOf(
        model: { readonly providerId?: string; readonly modelId: string },
        at: Date = new Date(),
    ): PricingMultiplier {
        return this.strategies.multiplierOf(model, at);
    }

    /** 一次调用的花费（USD）；无价目 ⇒ `undefined` */
    costOf(cost: ModelRates | undefined, usage: CostUsage, pricing?: CostPricingContext): number | undefined {
        if (cost === undefined) return undefined;
        // 三桶互不相交（usage 约定：inputTokens 含缓存读写）—— 先扣出来，再各按各的价算
        const cacheRead = usage.cacheReadTokens ?? 0;
        const cacheWrite = usage.cacheWriteTokens ?? 0;
        const input = Math.max(0, usage.inputTokens - cacheRead - cacheWrite);
        const base =
            (input * cost.input + usage.outputTokens * cost.output) / 1_000_000 +
            (cacheRead * (cost.cacheRead ?? cost.input)) / 1_000_000 +
            (cacheWrite * (cost.cacheWrite ?? cost.input)) / 1_000_000;
        const factor =
            pricing === undefined
                ? 1
                : this.strategies.multiplierOf(
                      { providerId: pricing.providerId, modelId: pricing.modelId },
                      pricing.at ?? new Date(),
                  ).factor;
        return base * factor;
    }
}

/**
 * 内置计价策略（DeepSeek 峰谷）的一份新算价器。
 *
 * 组合根显式调它一次、往下注入同一个实例；不藏全局单例（测试 / 宿主可自建自己的策略表）。
 */
export function builtinModelPricing(): ModelPricing {
    return new ModelPricing([deepseekPricing]);
}
