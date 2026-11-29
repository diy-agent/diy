// cost.ts — 价目 × 用量 = 金额（纯函数，无 IO）
//
// 价目表就在本包（`ModelCatalogCost`），算价与价目天然在一起：
// 调用方只拿「上一步的桶」进来，不用自己再抄一遍 /1e6 与缓存价规则。
//
// 口径（与 model.yaml 的 `cost` 同义）：
//   · `input` / `output` = 每 1M tokens 的美元单价（**models.dev 的谷价**）
//   · `cacheRead` 缺省 = 按 `input` 计（读缓存不涨价）；`cacheWrite` 同理（上游没给写价时按普通输入收）
//   · 缓存读 / 写 tokens **已经包含在 `inputTokens` 里**（usage 的约定），先扣出来再按缓存价算
//   · 没有价目 ⇒ `undefined`（不编 0：UI 显示「—」）
//   · 币种就是 models.dev 的原生币种（USD），**不做汇率换算** —— 换过去就多一个会漂的数
//
// 峰谷：价目只有一份（谷价）；峰时段翻倍是**模型策略**（见 `strategies/`）。
// 调用方给 `pricing` 才会应用倍率 —— 不给 = 原价（老调用方语义不变）。

import { priceMultiplierOf } from './strategies/index.js';
import type { ModelCatalogCost } from './types.js';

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
    /** 计费时刻；缺省 = 现在 */
    readonly at?: Date;
}

/** 一次调用的花费（USD）；无价目 ⇒ `undefined` */
export function costOf(
    cost: ModelCatalogCost | undefined,
    usage: CostUsage,
    pricing?: CostPricingContext,
): number | undefined {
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
            : priceMultiplierOf(
                  { providerId: pricing.providerId, modelId: pricing.modelId },
                  pricing.at ?? new Date(),
              ).factor;
    return base * factor;
}
