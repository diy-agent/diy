// @diy-agent/agent-runtime —— agent 轻量化组件的服务端 api 包。
//
// 对外四样：`createAgentRuntime`（装配）/ `createAgentRuntimeHandler`（HTTP + NDJSON，框架无关）/
// `createSafeAgent`（安全模式 adapter）/ `createMemoryStore`（内存存储端口）。
// 不依赖 React / apps / diy2 域（task/unit/artifact…）；wire 类型在 @diy-agent/agent-protocol。
//
// store 三件（AgentStore / createMemoryStore / createFileStore）已搬到 @diy-agent/agent-store；
// 这里原样 re-export，quant 与 agent-demo 的 import 不用改。

export * from './types';
export * from './compact';
export * from '@diy-agent/agent-store';
export * from './model-store';
export * from './models';
export * from './context';
export * from './skills';
export * from './runtime';
export * from './service';
export * from './handler';
export * from './node-handler';
export * from './safe-agent';

// 算价器 / provider 策略表：宿主（diy2 / quant / dev）构造 agent 时显式建好注入 ——
// 不再有模块级全局表 + 默认参数兜底（2026-12-21 用户裁）。
export { ModelPricing, builtinModelPricing } from '@diy-agent/llm-provider/cost';
export { ProviderStrategies, builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';
