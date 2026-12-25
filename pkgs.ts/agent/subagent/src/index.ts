// subagent —— 子 agent 基础模块（实现层）。
//
// 只依赖 @diy-agent/subagent-contracts（依赖倒置）；不含上层概念。
// 上层通过端口注入控制与附加值，由 apps/diy2 组合根装配。
export * from './delivery.js';
export * from './service.js';
export * from '@diy-agent/subagent-contracts';
