# 花费分析口径（docs/cost-analysis.md）

> 状态：定稿（#272 走查后写定）。代码真源：`pkgs.ts/app/diy-observability/src/cost-analysis.ts`（服务端聚合）
> 与 `pkgs.ts/ui/cost-monitor/src/derive.ts`（界面计算）。两份口径冲突时以本文为准，并把代码改对。

## 数据来源

- **每请求一行**：`agent_turn_requests`（`pkgs.ts/agent/entity-runtime/src/session-journal-table.ts` 的
  `usage(record)` 写入）。
- **上下文压缩**：`agent_context_compactions`（一次压缩 = 关一个上下文段）。
- **换段记录**：`agent_session_state.context_state.resets`（JSON 数组，`{at, kind, detail?}`）。
- **请求清单（manifest）**：`<home>/content/requests/<day>.idx.jsonl` + `<day>.jsonl.zst`
  （只对「未命中且无 `prefix_verdict`」的行读，用来判是不是我们改了缓存前缀）。
- **价目**：`modelRatesOf(model_key)`（models.dev 快照 + `model.yaml` 覆盖）+ `ModelPricing`（峰谷倍率策略）。

## 时间字段：`at` vs `startedAt`

| 字段 | 含义 | 谁在用 |
|---|---|---|
| `at` | 请求**完成**时刻（`usage()` 回调里的 `Date.now()`，落账时刻） | 时间轴、上下文切段、峰谷计价、界面展示 |
| `startedAt` | 请求**起始**时刻（`onLanguageModelCallStart` 记下 → `agent_turn_requests.started_at`） | 间隔 `gapMin`、manifest 配对、换段匹配窗上界 |

老数据 `started_at` 为 NULL：读侧用 `at − duration_ms` 近似回填并标 `startedAtEstimated: true`
（`duration_ms` 也缺时直接退回 `at`）。**`at` 的语义没有改**。

## token 与金额

- `inputTokens` **包含** `cacheReadTokens` / `cacheWriteTokens`（usage 约定）。
- `cost`：落账时按当时价目算的金额（USD，含峰谷倍率）；无价目 → SQL NULL → UI 显示 `—`。
- `hitRatio = cacheReadTokens / inputTokens`（`inputTokens = 0` 时为 0）。
- `hitKind`（= `kindOf`）：`hitRatio >= 0.8` → `hit`；`>= 0.3` → `partial`；否则 `miss`。
- **`hitCost`**（命中本该花多少）：同一价目、同一时刻（`at`，与实际 cost 的计价时刻对齐）下，
  把输入**全部按 cacheRead 价**算（`cacheReadTokens = inputTokens`, `cacheWriteTokens = 0`，
  `outputTokens` 照常）。无价目 → `null`。
- **`wasted`**（多付）：`max(0, cost − hitCost)`；无价目 → `null`。所有行都算（命中行也有很小的
  未命中 / 缓存写那部分），不是只算 miss。

## 归因 `attr`

优先级：

1. `hitKind === 'hit'` → `hit`。
2. 请求账带 `prefix_verdict`（发前预检判定）时直接按它：
   `append` → `provider`；`known-reset` → `known-reset`；`unexpected` → `self`。
3. 否则拿同一 bot 上一条请求的 manifest 比：
   - 没有上一条 / 任一条缺 manifest → `unknown`；
   - 纯追加（messages 前缀不变且变长、tools 不变）→ `provider`（服务商侧丢缓存）；
   - 前缀变了（changed / shrunk / tools-changed）且时间窗
     `[prev.at − 1s, startedAt + 1s]` 内有未消费的 reset 记录 → `known-reset`（合法换段，不算 bug）；
   - 前缀变了但没有换段记录 → `self`（我们破坏缓存 = bug）。

`knownResetKind` / `resetKind` 是裸类名：`compact` / `uncontrolled-change` / `help-changed` /
`static-changed` / `strategy-changed` / `model-changed` / `reset` / `other`。
界面 `cls` = 「归因 + 换段语义」的细分（`hit` / `known-reset:<kind>` / `self` / `provider` / `unknown`）。

## 间隔与分档

- **`gapMin`** = 同一 bot（`bot_id`）本次**请求起始** − 上次**请求起始**，分钟（1 位小数）；首条 → `null`。
  （2026-12-30 #272 修正：原用 `at − prev.at`，被本次 duration 拉长。）
- `sameTurn` = 同一 bot 上一条与本条 `turn_id` 相同。
- 分档 `GAP_BUCKET`（`aggregateByGap`）：
  1. `sameTurn === true` → `same-turn`（同轮内）；
  2. `gapMin === null` → `unknown`（首条，无上条）；
  3. `< 5` 分钟 → `under5`；`< 15` → `under15`；`< 60` → `under60`；其余 → `over60`。
- 每档统计：`n`、`hitN`（`hitKind === 'hit'` 的条数）、`hitRate`（**token 加权** = ΣcacheRead / Σinput）、
  `cost`、`wasted`、各归因条数、`avgGapMin`（该档非 same-turn 行的 gapMin 均值）。

## 版本维度与上下文段

- **版本维度** `byVersion`：按 `agent_turn_requests.app_version` 分组（空 → `null` = 未记录）。
  排序：当前运行版本置顶（没请求也占一行 0 次）→ 未记录排最后 → 其余按 `lastAt` 降序。
- **上下文段** `byContext`：按 `(chat_id, bot_id)` 分组，用该组的压缩结算行 `at` 切段
  （请求按 `at` 比较：`at <= compaction.at` 属该段）；每段汇总花费 / token / 命中率，段尾挂压缩行。

## KPI（`kpisOf`）

- `cost` / `wasted`：时段内所有行之和；`n`：行数。
- `missCount`：`hitKind !== 'hit'` 的行数（= partial + miss，不是只有 miss）。
- `selfCount` / `selfWasted`：有 `currentVersion` 时**只算当前版本**的 `self` 行
  （旧版本归 `selfHistory*`，不告警）；无 `currentVersion` 时全部算当前。
- `providerCount` / `providerWasted`、`knownResetCount` / `knownResetWasted` / `knownResetByKind`。

## 性能约定

- 读侧对整份分析结果按 `(scope, chatId, 行数, maxId, 压缩签名, appVersion, commit)` 做内存缓存。
- manifest 摘要跨调用记忆（`turnId + startedAt`，上限 20000 条），新请求落库触发整份重算时不再重复读盘。
- 界面默认图视图；表格视图里长表分区折叠 + 分页（见 `docs/plans/2026-12-30-cost-page.md`）。
