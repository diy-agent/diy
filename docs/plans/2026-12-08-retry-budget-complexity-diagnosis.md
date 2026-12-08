# 重试 × 上下文预算：复杂度诊断（2026-12-08）

> 状态：**候选**（草稿活在本分支，定稿才进 main 并被索引收录）
> 触发：本房间用户看到 `read ECONNRESET` 报 400 样式的英文栈，问「#67 已经合了重启为啥还报错？没修好吗」

本文只回答一件事：**这里的复杂是「必要的分层」还是「同一件事有多个真源」。**
每条都带现场证据（日志 / 代码位置），最后按「不修会怎样」排序。

---

## 一、现场：这次到底发生了什么

`~/.diy2/log/app/2026-12-08.log`，房间 46（`01a2227a…`），turn `turn-mxehbs3n`，模型 `gh@commandcode/deepseek/deepseek-v4.1-flash`：

| 时刻 | 事件 |
|---|---|
| 17:13:46 → 17:14:23 | 4 次 `LLM 请求四时刻`，全 `outcome=ok`，`maxOutputTokens=384000 windowTokens=1000000` |
| 17:15:45 | `headersMs=59973 totalMs=59973 bytes=0 outcome=error code=ECONNRESET` |
| 17:15:45 | `LLM 请求失败（不重试）` |
| 17:15:48 | `checkpoint`（`collapsed: 13612`，本轮收尾） |
| 17:17:20 | 新 turn `turn-mxehjt39` —— 说明上一轮**没有重试**，直接结束了 |

**结论：这不是「#67 没修好」，是那一条修复根本不在 main 上。**

- #758（`bd9ee79e`，12-06）把判据收口到 `retry-policy.ts`、5 次指数退避 —— **在 main，在跑**。
- 但「多步轮次里第 N 步断网不重试」这个具体 bug 的修复 `57c5e1dd`（12-07 23:25）**只在 `34-langfuse` 分支上**，没合并。
- 运行时 prod build（12-08 16:46）里 `grep emittedThisCall` = **0**，`grep emittedInCall` = 11 —— 只有 agent 层那个（main 本来就有），没有 session 层消费它的那行。

根因一句话：`attemptEmitted` 是**每轮**初始化的，这一轮已经跑了 22 步（必然出过字），于是「本次调用零 token、重发完全安全」被掩盖成「不安全，不重发」。

---

## 二、重试链路：同一件事有几个真源

「这次失败要不要重发」这个问题，答案在**五处**被各判一遍：

| # | 位置 | 产出 | 备注 |
|---|---|---|---|
| 1 | `entity-runtime/src/errors.ts::errorFactsOf` | `{code, origin, retryable}` | 正则：先超窗 → 传输 → HTTP → 兜底 unknown |
| 2 | 同上 `isContextOverflow` / `isTransportFailure` | 两个独立正则 | 同时又被 `agent.ts` 拿去设 `overflow` / `transport` 布尔 |
| 3 | `entity-runtime/src/agent.ts::stallFactsOf` | `retryable: true`（**硬编码**） | 停摆没有「上游的错误」，只能自己编事实 |
| 4 | `entity-runtime/src/retry-policy.ts::retryCauseOf` / `stallRetryCauseOf` | `RetryDecision` | 声称是「唯一判据」，实际只读前 1/3 的结论 |
| 5 | `model/provider/src/errors.ts::LlmProviderError.retryable` | 另一套 `retryable` | **全仓 0 个消费者**（`rg LlmProviderError` 在 `model/provider/` 之外为空）—— 同名的第二个真源，且已死 |
| 6 | `ui/chat-core/src/retry.ts::retryTextOf` / `canManualRetry` | 人工重试要不要给按钮 | 与上面全部无关，判据是「找不找得到人可以重发的那句话」 |

### 真问题（不是必要分层）

**A. `run.failed` 一条事件带两个冗余字段。**
`overflow?: true` / `transport?: true` / `facts: ErrorFacts` —— 前两个是 `facts.code` 的投影。`session.ts` 的判据链是四段 fallback：

```ts
stallRetryCauseOf(event.stall)
  ?? (event.overflow ? {cause:'overflow'} : undefined)
  ?? retryCauseOf(event.facts)
  ?? (event.transport && !attemptEmitted ? {cause:'network'} : undefined)
```

**已实测（探针跑了 8 种错误形状 + 3 种停摆时段）**：

- `overflow` 字段**冗余**：`errorFactsOf` 对同一份错误已给出 `context/overflow`，`retryCauseOf` 也认它 —— 两边结论逐字相同。
- `transport` 那一档**永远走不到**：`EPIPE` / `ECONNRESET` 一类，`facts.retryable === true` 时 `retryCauseOf` 已先返回 `network/EPIPE`；`retryable === false` 时它不该重试。8 种形状里**需要它才判对的：0 种**。
- 反过来，**`stall` 那一档不可省**：停摆的 facts 是 `timeout/first-byte + retryable:true`，只靠 facts 会判成 `network` —— 3 种时段里全都要它。

**B. 三个「交没交过东西」的标志。**
- `agent.ts::emittedInCall` —— 每次模型调用重置（`onLanguageModelCallStart`）；
- `agent.ts::emittedAtStall` —— 停摆那一刻的快照（因为 abort 后 SDK 还会吐 `abort` part 会污染前者）；
- `session.ts::attemptEmitted` —— 每次**尝试**（一个 attempt = 一个完整 run，可能含多步）。

三者缺一不可（各有各的时序理由），但它们**长得一样、语义差一层**，而安全性判据读哪一个决定了行为完全不同 —— 上面那次 400 就是这么来的（读了 per-attempt 的而不是 per-call 的）。`57c5e1dd` 的修法是「让 transport 也带 per-call 事实」，等于承认这个区分必须显式传递，而不是三层各拿各的。

**C. 话术与机制错位（这次用户被误导的直接原因）。**
`agent.ts` 的 `onError` 日志写死 `body: 'LLM 请求失败（不重试）'` —— 那句「不重试」说的是**这一层**（`maxRetries: 0`，2026-11-25 裁决），但 session 层**可能会重发**。于是同一份日志里既有「不重试」又有「第 2/5 次重试」，人只能猜。用户就是照着「不重试」这四个字问上来的。

**D. `retries.exhausted` 服务端算了、落了库、没人读。**
`turn_settlements.retries.exhausted`（protocol 注释明确写着「给界面判断要不要引导人点重试」），但 `rg '\.exhausted'` 在 UI 里 **0 处**。同时 `canManualRetry` 也只被测试引用（Surface 用的是 `retryTextOf`）。⇒ 「该不该把重试按钮给人」这个判据**实际上不存在**，现在按钮一直给。

### 必要的复杂度（不要动）
- 判据集中到 `retry-policy.ts` 是**对的**（#758 之前是三个 if 各自一套常量与文案，界面「第几次」必然漂）。
- 停摆单独一个 `stallRetryCauseOf` 是**对的**：它没有 `ErrorFacts`（上游什么都没回），硬塞进 `errorFactsOf` 只会让那个函数开始需要「等待时长」这种输入。
- 人工重试与自动重试分开判也是**对的**（2026-12-06 裁决原话：「认不出的先停下报错，但给按钮」）。

---

## 三、预算链路：三把尺子量同一个窗口

同一个 `W = 1_000_000`、模型 `limit.output = 384_000`，三处各算各的：

| 机制 | 用的「有效窗口」 | 触发/上限值 | 代码 |
|---|---|---|---|
| 轮首压缩 | `compactBudgetOf(W, limit.output)` = 616_000 | 触发线 **554_400** | `session.ts:1780` → `compaction/select-kept-boundary` |
| 轮内水位 | `W`（整窗口） | 触发线 **900_000**，折到 `0.16W` = 160_000 | `session.ts:719` → `agent.ts:431` |
| 输出上限 | `W − 输入估算 − max(8k, 2%W)` | `max_tokens` = whatever 剩 | `output-budget.ts` |

### 真问题

**E. 压缩预留 `limit.output`、请求用缩后的 `max_tokens` —— 两套数（但实测**不是**过度压缩）。**
`compactBudgetOf(W, maxOutputTokensOf(...))` 用模型的 `limit.output`（384k）当输出预留（触发线 554_400）；真正写进请求的 `max_tokens` 由 `outputBudgetOf` 算。

**实测（探针）**：在压缩触发点 `input = 554_400` 那一刻，`outputBudgetOf` 仍给 `max_tokens = 384_000`（`fits`）—— 合计 938_400 ≤ 1_000_000，**不压也发得下**；按「实际输出预留」反算的触发线**也是 554_400，差 0**。

⇒ 这里是**两处对同一个窗口用了两个预留数**（两套脑、维护风险），**不是**当前的过度压缩。改成同一个数收益是「只有一处真源」，不是「少压历史」。原判断写狠了，此处更正。

**F. 轮内水位用整窗口（触发线 90 万），与压缩的 554_400 差 345_600。**
后果是：轮内可以合法地把请求堆到 90 万，而轮首压缩在 55.4 万就动手了。两条线同时成立时，人看到的现象是「压缩说超了，为什么轮内还在往里堆」。

水位不扣输出的后果要分两段看（实测）：
- `outputBudgetOf` 在 input ≤ 596_000 时给满额 384k，合计 ≤ 980_000 —— **它自己在兜底**；`input + max_tokens ≤ W` 在 input ≤ 990_000 时都成立，只有 input 直接顶到 100 万才破（`too-tight` 硬发 1_024，合计 1_001_024）。
- 所以输入端**不会**重演 #751 的 400；真正会输的是**输出** —— 水位线附近可用输出被压到 8 万，长回答被静默截短，而没有任何一处提示「这轮输出被截了」。这是阈值不一致的直接代价。

**G. 三处对「同一条消息多少 token」估的口径不同。**

| 位置 | 怎么估 | 偏 |
|---|---|---|
| `compaction::estimateTokens` | `estimateTokensOf(JSON.stringify(entry.message.content))` | 偏小（不含 role / toolCallId / toolName） |
| `context-guard::estimateMessagesTokens` | `estimateTokensOf(JSON.stringify(message))` | 偏大（含整条结构） |
| `output-budget` 调用的是 `estimateTokens([...transcript, ...pending, ...userEntries])` | 同第一行 | 偏小 |

三处都用 `estimateTokensOf`（CJK 1 字 1 token / 其余 4 字符 1 token）—— **底层同一把尺子是对的**，但**量的是不同的东西**。注释里写着「与压缩判据同一口径」，实际上不是。

**H. 水位不算 tools，而 system 是另算的。**
`fixedTokens: systemTokens` 只含 system（`agent.ts:318`）；工具定义完全不计。注释说「工具定义通常 3~10k，1M 窗口下不足 1%」—— 这个前提在小窗口（32k）下直接反了。1M 上可以接受，32k 上必须算。

**I. `too-tight` 没人处理。**
`outputBudgetOf` 返回 `reason: 'too-tight'`（连 1k 输出都放不下）时，注释写「由调用方决定」。`rg too-tight` 在 `output-budget.ts` 之外 **0 处** —— 调用方什么都没做，照样按 1024 发。这一轮会得到一个必然被截断的回答，而不是「先压缩再来」。这是**缺口**，不是重复。

### 必要的复杂度（不要动）
- 三处机制本身必须有：轮首压缩（丢历史）/ 轮内水位（只影响本次请求，不丢历史）/ 输出上限（改请求参数）—— 三个不同时机、三种不同手段，**不能合并成一个**。
- 窗口未知时一律不推算（三处同一条规矩）是对的。

---

## 四、判定与排序

| # | 问题 | 性质 | 不修会怎样 |
|---|---|---|---|
| A | `overflow` / `transport` 冗余字段 + 四段 fallback | 真重复 | 读代码的人以为有多条路；`transport` 那档已死 |
| B | 三个「交过东西」标志跨层传 | 必要分层，但**必须显式** | 已经在 12-06/12-07 各咬了一次（一次「该重试没重试」，一次「说不重试其实重试」） |
| C | 日志话术「不重试」与 session 会重试矛盾 | 真错位 | 人照日志理解行为 → 误判「修了没用」（本次） |
| D | `exhausted` / `canManualRetry` 无消费者 | 真重复（死判据） | 「该不该给重试按钮」没有真判据，靠运气 |
| E | 压缩预留 limit.output vs 实际 max_tokens | **真设计问题** | 过度压缩，白丢历史；大窗口模型上尤其明显 |
| F | 水位用整窗口（不扣输出） | **真设计问题** | 水位线允许的输入 + 模型输出 > 窗口，#751 的形状仍可复现 |
| G | 三处估 token 口径不同 | 真重复（同名不同量） | 两个判据同时说「没事」（#751 的根因就是这个家族） |
| H | 水位不算 tools | 已知取舍，小窗口下失效 | 32k 窗口的水位线偏高 |
| I | `too-tight` 无处理 | 缺口 | 必被截断的一轮照发 |

**建议顺序**（按「不修会怎样」× 改动大小）：

1. **C（一行）** —— 日志改成「本次调用失败（本层不重试，是否重发见 session）」，或直接降到 DEBUG 并让 session 那条 INFO 成为唯一权威。改动一天，收益是把这类误导读掉。
2. **A（小）** —— 删 `run.failed.transport`，把 `overflow` 也收进 `facts.code` 判断（`retryCauseOf` 已经能认 `context/overflow`）。四段 fallback 变两段。
3. **E（中）** —— `compactBudgetOf` 的第二参数改成「这一轮**真会发的** max_tokens」，即在 `compact()` 里也用 `outputBudgetOf` 同一个函数。一处改动，去掉两套数。
4. **F + G（中）** —— 给「有效窗口」与「token 估算」各定一个**唯一出口**：`effectiveWindowOf(modelKey, plannedOutput)` 与 `requestTokensOf(messages)`，水位、压缩、输出上限三条都调它。这是本次诊断里唯一需要动接口的一项。
5. **D（小）** —— 要么让 ErrorCard 真的读 `exhausted` 决定要不要给按钮，要么删掉这个字段与 `canManualRetry`。不要留着「算出来没人看」。
6. **I（中）** —— `too-tight` 走「先 force compact，压不动再报错」，与 overflow 自愈共用同一条路。
7. **H** —— 只在窗口 < 128k 时才需要处理，可以先记为已知局限。

**B 单独说**：不要试图把三个标志合并成一个。它们的区别是真实的时序（per-call / per-stall-snapshot / per-attempt），错的是**名字一样、传递方式靠「谁记得带」**。做法是让 `run.failed` 只有一个字段 `emitted: {thisCall: boolean, thisAttempt: boolean}`，由 agent 层一次性给全 —— 谁想用哪个自己挑，但不会有第三个地方再猜。

---

## 五、一句话结论

**重试链路的复杂度大部分是必要的**（判据集中、停摆单列、人工/自动分开都对），真正的病是「同一个词（retryable / emitted / 窗口）在多层各有一个定义」；
**预算链路的复杂度有两处是真的设计错**（E：预留与实际用的不是同一个数；F：水位不扣输出），其余是口径没统一。
本次那条 `ECONNRESET` 不是设计问题，是**修复没合并**（`57c5e1dd` 在 `34-langfuse` 上）。
