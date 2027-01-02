// strategies/index.ts — 策略出口（##491）
//
// 两块**分开**的注册表：
//   · providers/ → 按 provider id 查的网关怪癖（目前只有 opencode 的 session header）
//   · models/    → 按模型身份查的模型族规则（DeepSeek 峰谷计价）
//
// 2026-12-07 删除：host 匹配、passthrough 兜底、venice 占位、transformBody、
// multiPartToolContent。未知 provider / 未知模型 = 标准行为，不猜、不补字段。
//
// 2026-12-21：两张表都是**实例**（构造时注入），不再有模块级全局表 / 默认参数兜底：
//   const strategies = builtinProviderStrategies();          // 组合根显式要一份内置的
//   const strategy = strategies.strategyFor(providerId);
//   const headers = strategy?.transformHeaders?.({}, { sessionId }) ?? {};

import { ProviderStrategies, opencodeProvider } from './providers/index.js';

export { ProviderStrategies, opencodeProvider } from './providers/index.js';
export { OPENCODE_HEADERS, SESSION_HEADER, SESSION_PLACEHOLDER, withSessionHeader } from './providers/opencode/index.js';
export type { ProviderStrategy, StrategyContext } from './types.js';

export { ModelPricingStrategies, deepseekPricing, isPeak } from './models/index.js';
export type { ModelPricingStrategy, PricingMultiplier } from './models/types.js';

/**
 * 内置 provider 策略表（opencode 的会话 header）。
 *
 * 返回**新实例**、不藏全局单例：组合根显式调它再往下注入（构造器参数）。
 */
export function builtinProviderStrategies(): ProviderStrategies {
    return new ProviderStrategies(new Map([['opencode-go', opencodeProvider]]));
}
