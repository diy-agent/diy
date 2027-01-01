# @diy-agent/attention

「需要人注意」的实例级提醒机制（`pkgs.ts/agent/attention`，agent 包群）。

- `AlertLedger`：进程内提醒账本（同 id 幂等 + TTL + 数量上限）
- `alertForTurnFailure` / `isAbnormalOutcome` / `abnormalOutcomeText`：轮次异常结束 → 提醒
- `AskEscalationTracker` / `escalationDecision` / `escalationText` / `DEFAULT_ASK_ESCALATION_POLICY`：ask 超时升级（5m → 15m → 每 30m）
- `pendingRestartAskInput`：合入后待重启的 ask 卡（走同一套升级）

**取舍**：依赖 `@diy-agent/protocol`（AttentionAlert / TurnEndReason）与 `@diy-agent/agent-tools-contracts`（AskInput），不归 common 包群，落 agent 群。
原在 `apps/diy/server/alerts.ts`、`ask-escalation.ts`（Work #338 u4）。
