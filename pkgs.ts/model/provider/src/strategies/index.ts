// strategies/index.ts — 策略出口（##491）
//
// 两块**分开**的注册表：
//   · providers/ → 按 provider id 查的网关怪癖（目前只有 opencode 的 session header）
//   · models/    → 按模型身份查的模型族规则（DeepSeek 峰谷计价）
//
// 2026-12-07 删除：host 匹配、passthrough 兜底、venice 占位、transformBody、
// multiPartToolContent。未知 provider / 未知模型 = 标准行为，不猜、不补字段。
//
// 用法：
//   const strategy = providerStrategyFor(providerId);
//   const headers = strategy?.transformHeaders?.({}, { sessionId }) ?? {};
//   const multiplier = priceMultiplierOf({ providerId, modelId }, at);

export { PROVIDER_STRATEGIES, providerStrategyFor } from './providers/index.js';
export { OPENCODE_HEADERS, SESSION_HEADER, SESSION_PLACEHOLDER, withSessionHeader } from './providers/opencode/index.js';
export type { ProviderStrategy, StrategyContext } from './types.js';

export { MODEL_STRATEGIES, deepseekPricing, isPeak, priceMultiplierOf } from './models/index.js';
export type { ModelPricingStrategy, PricingMultiplier } from './models/types.js';
