# @diy-agent/agent-watch

agent 面巡检规则包（`@diy-agent/watch` 的规则集）。纯函数吃快照 → 吐 `Finding`；不读盘、不直连 app。

## 规则

| 规则 | kind | 判据 |
|---|---|---|
| `stuckSessionRule({ stuckAfterMs })` | `session-stuck` | `running` 且 `now - lastActivityAt ≥ stuckAfterMs` |
| `turnFailedRule()` | `turn-failed` | 上一轮结局属于 needs-attention（截断 / 撞步数 / 过滤 / 工具错 / 失败 / 失联；人按的停不算） |
| `askTimeoutRule({ timeoutMs })` | `ask-timeout` | 待答提问 `now - at ≥ timeoutMs`（每条一问一条） |
| `leaseHeartbeatRule({ heartbeatTimeoutMs })` | `lease-heartbeat` | 租约 `heartbeatAt ?? assignedAt` 距今 ≥ 阈值 |
| `consecutiveFailuresRule({ threshold })` | `consecutive-failures` | 连续失败轮数 ≥ 阈值（下限 2） |

`agentWatchRules(options)` 一次装五条；时长阈值一律显式传（default-params）。

快照形状与读端口见 `./src/types.ts`：`AgentWatchSnapshot{ at, subjects }` + `AgentWatchReaderPort{ readSnapshot() }`（组合根注入）。
