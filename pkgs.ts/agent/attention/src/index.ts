// @diy-agent/attention —— 「需要人注意」的实例级提醒机制（agent 包群）。
//
// 为什么在 agent 群不是 common：它依赖 @diy-agent/protocol 的 AttentionAlert / TurnEndReason
// 与 @diy-agent/agent-tools-contracts 的 AskInput —— common（@diy-agent/watch 等）要求业务无关。
//
// 原住 apps/diy/server/alerts.ts、ask-escalation.ts（Work #338 u4 搬出组合根）。
export * from './alerts.js';
export * from './ask-escalation.js';
