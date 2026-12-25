// @diy-agent/flow-loop —— flow-loop（上层监督 / 恢复）。
//
// 只做三件事（按序）：停滞检测 + blockedBy / 待评估·模板失效·遗留未收批通知 / 授权内自动挡 accept。
// **不**自动 advance / skip / reject / assess，不改 flow 语义。
export * from './rules.js';
export * from './supervisor.js';
