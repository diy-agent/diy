# 花费分析口径（docs/cost-analysis.md）

> 状态：定稿（#272 走查后写定）。代码真源：`pkgs.ts/app/diy-observability/src/cost-analysis.ts`（读数/归因/回测）、
> `apps/diy/server/cost-views.ts`（服务端视图：过滤/聚合/分页）、`pkgs.ts/ui/cost-monitor/src/derive.ts`（共享纯函数口径）
> 与 `pkgs.ts/ui/cost-monitor/src/api.ts`（前端取数/列式解码）。口径冲突时以本文为准，并把代码改对。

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

### 每请求账的用量元数据（#355）

`agent_turn_requests` 补了一批用量 / 观测列（迁移 171 `turn-request-usage-meta`，全可空）：

| 列 | 含义 |
|---|---|
| `reasoning_tokens` | 推理 token（`output_tokens` 的子集；上游报了才有，NULL = 没报） |
| `total_tokens` | 上游报的 `total_tokens` |
| `usage_raw` | 上游原始 usage JSON（审计 / 以后补字段） |
| `response_id` | provider 响应 id（对账） |
| `ttft_ms` | 首 token 延迟（ms） |
| `error_code` / `http_status` | 失败请求的错误码（errorFacts.code）/ HTTP 状态 |
| `usage_source` | `reported` = 上游报了；`missing` = 没报（tokens 记 0 不可信） |

口径：
- 缓存 / 推理桶**先从 `usage.raw` 按别名链解析**再回退 ai-sdk 的 `inputTokenDetails`（`usageBucketsOfRaw`）：
  `cacheRead = prompt_tokens_details.cached_tokens ?? prompt_cache_hit_tokens ?? cached_tokens ?? cache_read_input_tokens`（
  `cacheWrite` / `reasoning` 同理）。raw 在时只信 raw —— 没报 = NULL（不是 ai-sdk 的 `?? 0`）。
- `kind` 多了一档 `summary`：压缩的摘要 LLM 调也落一行 `agent_turn_requests`（带 cost），
  并计入本轮结算（以前只有 `agent_context_compactions.summary_*` 的 tokens、没 cost，
  `turns.cost` 也不含它）。
- 模型请求带 `stream_options.include_usage: true`（`modelOf` 的 `includeUsage: true`）——
  严格 OpenAI 兼容端点才会在流里回 usage。

## OTel span 的 `gen_ai.usage.cost`（执行视图花费列）

- **与请求账 / `usage.summary` 同口径**：`diy.llm.request` 收尾时用**同一份** `LanguageModelUsage`
  （`tokenUsageOf`：`inputTokens` + `outputTokens` + `cacheReadTokens` / `cacheWriteTokens`）交给
  `ModelPricing.costOf`，价目 / 峰谷倍率同一份（`modelRatesOf` + 当时时刻）。
  `inputTokens` 含缓存读写，`costOf` 先扣出来再按缓存价算 —— **2026-12-31 前** span 只传了
  `inputTokens`/`outputTokens`，缓存读按全价算导致执行 view 花费虚高（#303 已修）。
- `langfuse.observation.cost_details` 的 `input` 分项同样含缓存桶（分项之和 = `total`）。
- `diy.cost.basis` 标明口径：新 span = `一次调用 · 含 cache 读写折扣 · 与用量看板同口径`；
  旧 span 带着 `不含 cache 折扣`，界面悬停花费格会显示该口径（`TraceLedger` 花费列表头 hint 同口径）。
- 只算**这一次调用**（不是整轮）—— 一轮多步要看轮结算 / `usage.summary`。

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
`strategy-changed` / `model-changed` / `reset` / `other`（`static-changed` 旧兼容已删，不再产/不再认）。
界面 `cls` = 「归因 + 换段语义」的细分（`hit` / `known-reset:<kind>` / `self` / `provider` / `unknown`）。

## 间隔与分档

- **`gapMin`** = 同一 bot（`bot_id`）本次**请求起始** − 上次**请求起始**，分钟（保留到 **0.001 分钟**，约 60ms；首条 → `null`）。
  （2026-12-30 #272 修正：原用 `at − prev.at`，被本次 duration 拉长；2026-12-31 精度从 0.1 分钟（=6s）提到 0.001 分钟，
  否则 1 分钟内的间隔会被量化成 6s/12s/18s 竖条。）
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

## 未命中口径拆分与时间序列（#272 u8）

> 用户 2027-01-01 口径：费用口径要拆「正常未命中（每步增量，持续工作）」vs「服务器缓存过期（短 TTL 外部浪费）」；
> 费用页要时间序列 + 比例指标（「费用异常」看服务器缓存过期）。

### 五桶（互斥；每行恰好一个桶）

`wasteBucketOf(row, ttlMsOf)`（derive.ts）按优先级归类：

| 桶 | 判定 | 含义 |
|---|---|---|
| `self` | `attr === 'self'` | 我们破坏缓存（bug） |
| `compact` | `attr === 'known-reset'` 且 `resetKind === 'compact'` | 压缩换段 |
| `other-reset` | 其它 `known-reset` | 其它已知换段（不可控前缀 / 换模型 / help 变…） |
| `expired` | 非命中（`hitKind !== 'hit'`）+ 跨轮（`!sameTurn`）+ `gapMin > 0` 且 `gapMin × 60s ≥ TTL` | 服务器缓存过期（短 TTL 外部浪费） |
| `fresh` | 其余（同轮内 / 未到 TTL / 命中行剩下的少量未命中 / 首条） | 正常未命中（持续工作每步增量） |

- **TTL 阈值注入**：`/api/cost/overview` 传 `ttlMsOf(provider)`——有动态估算（`cacheTtlSourceOf === 'estimated'`）用
  `cacheTtlFor` 的估计值，否则用声明下界 `cacheTtlLowerOf`（`opencode-go` 40m，其它 5m）。
  `cost-views.ts` 的缺省 `defaultCacheTtlMsOf` 同表（纯函数单测可注入自定义 `ttlMsOf`）。
- **不变量**：全部行恰好进一个桶 ⇒ 五桶 `wasted` 之和 = `kpis.wasted`（`aggregateByWaste` 固定输出五桶顺序）。
- 每桶统计 `WasteBucketStat`：`n`、`cost`、`wasted`、`missTokens`（= `inputTokens − cacheReadTokens`）、
  `hitRatio`（token 加权）、`missRatio`（= `missTokens / inputTokens`）、`wastedShare`（该桶多付 / 全部多付）。

### 比例指标（`ratiosOfWaste`）

- **缓存命中率** `hitRatio` = ΣcacheRead / Σinput（token 加权）
- **未命中占比** `missRatio` = 1 − hitRatio（= 未命中 input / input）
- **异常过期占比** `expiredRatio` = expiredWasted / Σwasted（多付里服务器缓存过期占多少）
- **压缩占比** `compactRatio` = compactWasted / Σwasted
- 另有 `freshRatio` / `selfRatio`（同分母 = Σwasted）。

### 时间序列（`/api/cost/overview` 的 `trend`）

- `trend.daily` / `trend.hourly`：按请求完成时刻 `at` 的**本地时区**整日 / 整点分桶（`trendBucketStart`）。
- 口径用 `timeRows`（provider / model / version / attr-provider-class 过滤生效，**时间窗不裁剪**——与 ① 时序图同口径，
  看长期趋势）；空桶不补；`waste` 拆分用 `catRows`（当前筛选 + 时段），与 KPI 同口径。
- 每桶 `CostTrendBucket`：`t`、`n`、`cost`、`wasted`、`hitCost`（= cost − wasted，不低于 0）、`inputTokens`、`cacheReadTokens`、
  `freshWasted` / `expiredWasted` / `compactWasted` / `otherResetWasted` / `selfWasted`。
- 单桶比例 `trendRatiosOf(bucket)` 与 `ratiosOfWaste` 同口径。
- 前端（`trend-charts.tsx`）：金额堆叠柱（命中部分 + 五桶）+ 比例折线（四条）；桶数 > 140 时相邻合并
  （`compactTrendBuckets`，各金额相加）；默认按日、可切按小时。

## 回测 / 压缩效果（`/api/cost/backtest`）

- 请求筛选：`scope=chat|all`、`chat`、`from`/`to`、`provider`、`model`、`version`（与页面筛选同口径；只重跑回测，分析主体走缓存）。
- 历史花费回测（`simulateCompactionBacktest`）是**估算**：按历史请求序列虚拟重放若干压缩策略（token 线 300K/500K/700K/900K、
  缓存 TTL 20m/40m + ≥100k、混合策略），对比实际花费。
- **找回代价按「找回轮整轮」计**：以 `knownReset=compact` 的请求为锚，取同一 `(bot, turnId)` 的**全部请求**求和，
  不是首请求单条（压缩后那一轮常有多步：自查/召回）；`recallAvgTokens` / `recallAvgDurationMs` / `recallAvgSteps` 同为整轮口径。
- 模型假设：虚拟触发后上下文回到 `postCompactTokens`，该请求按找回轮均值计费，后续按虚拟上下文与实际缓存命中比例线性算价
  （峰谷按 `at`）；无价目按实际成本 × token 比例近似。
- **不含语义损失**（丢上下文可能带来的重问/错误）——界面 note 明示，别当精确预测。

## 自动压缩触发（缓存过期 · `source=cache-state`）

- **TTL 不是固定表，而是从历史数据动态估算**（`apps/diy/server/cache-ttl.ts`，2026-12-30 讨论定下的算法）：
  1. 滚动窗口最近 30 天，逐 `(chat, bot)` 看相邻请求 `idle = started_at − prev.at`；
     失效 `fail = cache_read / input < 0.5`（`CACHE_TTL_FAIL_HIT_RATIO`），命中当右删失；
  2. 剔除 `prefix_verdict` 为 `known-reset` / `unexpected`（前缀变了，不是 TTL 失效）；
  3. 区间 `(prev.at, cur.at]` 内有压缩（manual/auto，干预）→ 该观察删失（`agent_context_compactions`）；
  4. 按 gap 分桶（0–30d 对数式边界）+ 贝叶斯平滑 `(fail + 0.4)/(n + 20)` + isotonic（PAVA） 单调非降；
  5. 阈值 `T = min { t : f(t) ≥ p* }`，`p* = 10%`（`CACHE_TTL_TARGET_FAIL_RATE`）；
  6. 有效观察 < 100 的 provider / 冷启动 → 兜底固定表（`cacheTtlOf`：`opencode-go` 40m、其它/未知 5m）。
  服务端每 10 分钟异步重算一份内存快照，经 `cacheTtlMsOf` 注入 agent；底栏「缓存剩余」也用同一份 TTL。
- 统一判定（`shouldCompact`，`context-guard.ts`）：**发请求前**判一次（Work #350：不分轮首 / 轮中，`turn-engine.preRequestCompaction`）：
  水位（dsh 式，Work #357：`used ≥ min(W × ceilingRatio, W − 输出预留 − 余量)`，缺省 0.9 / 64k / 16k → 1M 窗 = 900k）→
  缓存过期（`idle ≥ T` **且** 上下文 token ≥ `100_000`（`CACHE_COMPACT_MIN_TOKENS`））→
  命中率降幅（`missProb ≥ p*` 且 ≥ 100k **且** `cacheHitDropAuto=true` —— 缺省 false = 只提示不自动压，Work #357 u3）。
  T / idle 未知不触发；`idle = now − 上一次模型请求结束时刻`（#321）。底栏 75% 变色只是提示，不触发压缩。
- **缓存失效多花钱**（Work #357 u2，`apps/diy/server/cache-waste.ts`）：近 30 天按天统计（进 `triggers.cacheWaste`）——
  失效请求 = `cache_read / input < 0.5`；单请求多花 = `(input − cache_read) × (input价 − cacheRead价) × 峰谷倍率 ÷ 1e6`
  （无 cacheRead 价目按 input ÷ 10 统一估；无价目不计钱但仍算 failed）；占比 = 当日多花 ÷ 当日总 cost；阈值 10%。
- 命中则真压一次（`origin: 'auto'`；`strategy` 听 `compact.yaml` 的 `strategy`，缺省 `recall`；`keepTurns` / `outputReserveTokens` / `headroomTokens` / `cacheHitDropAuto` 同配置），
  压完清空 idle 起点（防再命中）并 `await onSegmentReset` 等换段落定；**原请求接着发**（不再打断 / 接力 / 折视图）。
  压缩卡带触发信息（`trigger.kind` / label / data）。
- 自动压缩 `recall` 走 `simpleCompactor`（不调 LLM 摘要）；`summary` 走一次 LLM 摘要；
  不可控前缀变更 / 换模型 / 超窗走同一条强制换段路径（也用配置 `keepTurns`）。

## 性能约定（服务端视图 + 列式紧凑传输）

- 前端**不再拉全量** `/api/cost/analysis`（7.6 万行 ≈ 59MB）；页面改走服务端视图（`apps/diy/server/cost-views.ts`）：
  - `GET /api/cost/overview`：服务端过滤 + 聚合 + 降采样图点（KPI / 版本表 / 压缩记录 / 冷却分箱 + 多付归因 /
    时序 ≤1800、散点 ≤1200、冷却点 ≤1500 个点）；口径复用 `@diy-agent/cost-monitor/derive` 纯函数。
  - `GET /api/cost/requests`：逐请求明细的**服务端过滤 + 排序 + 分页**（每页 50 行，`pageSize` 上限 500）。
  - `GET /api/cost/request`：单条请求 + 同一轮各 step（选中详情）。
  - `GET /api/cost/backtest`：回测/压缩效果 tab 的筛选版回测。
- **列式紧凑传输**：图点与请求页都是 `{ cols, data }`（列名数组 + 每列值数组，去重复 key）；客户端 `api.ts` 解码回 `CostRow`。
  实测 76,820 行时 overview ≈ 2.1MB（未压缩，原 59MB）、明细页 ≈ 22KB。
- 读侧对整份分析结果按 `(scope, chatId, 行数, maxId, 压缩签名, appVersion, commit)` 做内存缓存；
  服务端视图基于该缓存做过滤/聚合（无需重读库）。
- manifest 摘要跨调用记忆（`turnId + startedAt`，上限 20000 条），新请求落库触发整份重算时不再重复读盘。
- 界面默认图视图；表格视图里长表分区折叠 + 分页（见 `docs/plans/2026-12-30-cost-page.md`）。
