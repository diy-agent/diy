// 测试用的注入实例：算价器 / provider 策略表（与生产组合根同一份内置策略，显式传进去）。
//
// 2026-12-21：`ModelPricing` / `ProviderStrategies` 都是实例注入 —— 没有全局表 + 默认参数兜底，
// 所以每个 runAgent / createSafeAgent / readImageTool 调用点都得给出这两个实例。

import { builtinModelPricing, type ModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies, type ProviderStrategies } from '@diy-agent/llm-provider/strategies';

export const testPricing: ModelPricing = builtinModelPricing();
export const testProviderStrategies: ProviderStrategies = builtinProviderStrategies();
