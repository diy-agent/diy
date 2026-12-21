# history.timeline：两档预算历史找回（u13，2026-12-21）

> 状态：候选
> 出处：`docs/plans/2026-12-21-compaction-audit.md` §2.1/§3 —— 今日 15 次压缩后 15/15 首步都只调
> `api.history.messages({ turns: 2..4 })`，没人去查被折叠的早期轮次。本 API 是压缩后自查的默认第一步。

## 1. 做什么

`api.history.timeline({ id })` 一次调用给两档，各带 token 预算（`estimateTokensOf` 口径）：

| 档 | 内容 | 缺省预算 |
|---|---|---|
| `tier1` | 房间主时间线（`chat_entries` 最近段）：`user` 发言 + `agent` 结论 + `notice` + `error` 逐条；**连续 tool / reasoning 段折成一行 `steps`（steps-index）**，带 `ref`（可 `history.get`）、`seq..seqTo`、`toolCount` / `reasoningCount` / `tools`，正文带细看命令 | 30 000 token |
| `tier2` | 向前追溯更早的 **user 发言**（`type='chat' AND author_role='human'`，`seq < tier1 最早一条`） | 10 000 token |
| `older` | 两档之外还剩多少（`remainingEntries` / `remainingUserMessages` / `oldestSeq`）+ 继续查的 `hint` | — |

- 填法是**保住最近**的顺延一段（从尾部往前装，超预算即停）；最后一条无论如何都留下。
- 每条带 `kind` / `seq` / `at` / `turn` / `text` / `chars` / `tokens` / `ref`；超 `maxItemChars`（缺省 3000，封顶 8000）
  截断并标 `truncated`，全文用 `ref` → `api.history.get`。
- 超预算的痕迹不静默：`tier1.omittedBefore` / `tier1.truncated` / `older.remaining*` / `older.hint`。
- 空房间 / 没这个 chat 的房间返回空两档 + `older.hint = ''`，不抛。

## 2. 配置

`<home>/history.json`：`{ "timelineTokens": 30000, "olderUserTokens": 10000 }`（读失败 / 缺字段回落缺省）。
入参 `timelineTokens` / `olderUserTokens` 可临时覆盖。

## 3. 压缩后自查指令（同 PR 改）

`pkgs.ts/agent/agent/src/compaction.ts::selfcheckInstruction` 第一步从「`api.history.messages({ id, turns: 2 })`」
改成「`api.history.timeline({ id })`」；细节（工具 / 思考 / 被折叠原文）仍走
`api.history.messages({ id, turnFrom, turnTo, include: ['tools','reasoning'] })` 或
`api.history.search → api.history.get`。`vars.history` 指南（`system-context.ts::HISTORY_GUIDE` ④）同步改口。

## 4. 落点

- `pkgs.ts/agent/entity-runtime/src/history.ts`：`historyTimeline` / `historyTimelineConfigOf` + 类型
- `pkgs.ts/agent/entity-runtime/src/index.ts`：导出
- `pkgs.ts/agent/protocol/src/api.ts`：`historyApi.children.timeline` + `METHOD_DESC['history.timeline']`
- `apps/diy2/server/app.ts`：`history.timeline` 注册（传 `{ home: config.home }`）
- 测试：`pkgs.ts/agent/entity-runtime/tests/history.test.ts`（timeline 四条）、`tests/compaction.test.ts`（自查指令）

## 5. 没做（留给后续）

- 批 4（`agent_thread_contexts` 数据模型重构）落地后，tier1 的「主时间线」改读 thread 上下文段（含压缩结算行），
  现在只读 `chat_entries`（不依赖批 4 的表）。
- `older.hint` 里 `api.history.search` 只按 `chatId` 过滤（search 的 RPC schema 还没暴露 `seqFrom/seqTo`，
  TS 层 `HistorySearchInput` 已有）；需要按 seq 定位时补 schema。
