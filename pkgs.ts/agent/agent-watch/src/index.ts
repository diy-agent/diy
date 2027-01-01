// @diy-agent/agent-watch —— agent 面巡检规则包（@diy-agent/watch 的规则集）。
//
// 纯函数规则吃快照吐 Finding：会话卡住 / 上一轮失败 / ask 超时 / 租约心跳 / 连续失败。
// 快照读端口（AgentWatchReaderPort）由组合根注入；本包不读盘、不直连 app。
export type {
    AgentTurnOutcome,
    AgentWatchAsk,
    AgentWatchLease,
    AgentWatchReaderPort,
    AgentWatchSnapshot,
    AgentWatchSubject,
    AgentWatchTurn,
} from './types.js';
export {
    agentWatchRules,
    askTimeoutRule,
    consecutiveFailuresRule,
    isAttentionOutcome,
    isFailureOutcome,
    leaseHeartbeatRule,
    stuckSessionRule,
    turnFailedRule,
} from './rules.js';
export type { AgentWatchRuleOptions } from './rules.js';
