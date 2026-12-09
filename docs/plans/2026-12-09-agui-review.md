# AG-UI 1.0 对照：它能给我们什么，我们不该学它什么

> 状态：草稿
>
> 读的材料：`github.com/ag-ui-protocol/ag-ui` 的 `spec/1.0/schema.json`（1.0 已冻结、
> 由它生成 TS / Python / .NET SDK）+ `spec/README.md` + `spec/RECONCILIATION.md`。
> 事件清单是从 schema 里**机器提取**的（33 个事件类型），不是看 README 抄的。

---

## 1. 它是什么

一句话：**agent 与前端之间的双向事件流协议**。不是 agent 框架，不是工具协议（那是 MCP），
也不是 agent 间协议（那是 A2A）—— 它只管「agent 怎么把自己发生的事讲给界面听」。

形态：agent 是一个 HTTP endpoint，收 `RunAgentInput`，回一串**有类型的事件**（SSE 或 protobuf）。

```jsonc
// 请求
{ "threadId": "…", "runId": "…", "messages": [ … ], "tools": [ … ], "state": { … }, "context": [ … ] }
```

**关键点：它不持久化。** 协议里没有任何一个事件是「存下来」的意思 —— 它描述的是
**一次 run 的实时流**。这是它和我们最根本的分歧（见 §4）。

---

## 2. 33 个事件（机器提取，按家族分组）

| 家族 | 事件 |
|---|---|
| run | `RUN_STARTED` `RUN_FINISHED` `RUN_ERROR` |
| step | `STEP_STARTED` `STEP_FINISHED` |
| 文本 | `TEXT_MESSAGE_START` `TEXT_MESSAGE_CONTENT` `TEXT_MESSAGE_CHUNK` `TEXT_MESSAGE_END` |
| 推理 | `REASONING_START` `REASONING_MESSAGE_START` `REASONING_MESSAGE_CONTENT` `REASONING_MESSAGE_CHUNK` `REASONING_MESSAGE_END` `REASONING_END` `REASONING_ENCRYPTED_VALUE` |
| 工具 | `TOOL_CALL_START` `TOOL_CALL_ARGS` `TOOL_CALL_CHUNK` `TOOL_CALL_END` `TOOL_CALL_RESULT` |
| 状态 | `STATE_SNAPSHOT` `STATE_DELTA` |
| 消息快照 | `MESSAGES_SNAPSHOT` |
| 活动（结构化进度） | `ACTIVITY_SNAPSHOT` `ACTIVITY_DELTA` |
| 子 agent | `SUBAGENT_STARTED` `SUBAGENT_FINISHED` `SUBAGENT_ERROR` |
| 逃生口 | `CUSTOM` `RAW` |

### 三个设计细节值得抄

**① start / content / end 三段式，但有 `_CHUNK` 简写**

`TEXT_MESSAGE_START{messageId}` → `TEXT_MESSAGE_CONTENT{messageId, delta}` × N → `TEXT_MESSAGE_END{messageId}`
，而 `TEXT_MESSAGE_CHUNK` 是「START + 一段 CONTENT」的合并形态（省一次往返）。工具、推理同理。

**② 归属用 `subagentRunId`，不是嵌套结构**

所有「可能属于某个子 agent」的事件都混入 `Attributable`：

```jsonc
{ "subagentRunId": "…" }   // 属于哪个子 agent；缺省 = 属于主 run
// SubagentStartedEvent 自己除外 —— 那里它是「标识」而不是「归属」，
// 归属于外层子 agent 的字段叫 parentSubagentRunId
```

这条注释写得很细：*"here subagentRunId identifies the subagent rather than attributing the event to one"*。
—— 同一个字段名在两种语境下语义不同，它在 schema 里明确写出来了，避免用的人搞混。

**③ 状态是 `JSON Patch`，不是自造格式**

`STATE_DELTA` 的 `delta` 是 **RFC 6902** patch；表达不了时用 `STATE_SNAPSHOT` 整体替换。
两者都是事件，客户端按序 apply。

---

## 3. 它和我们已经做的决定，撞上了

| 我们定的（2026-12-09） | AG-UI 的做法 | 判断 |
|---|---|---|
| UI 订阅**投影**，不订阅事件流 | **它就是事件流**：UI 逐条 apply `STATE_DELTA` | ⚠️ 看情况 —— 见下 |
| turn / step 不建表，用 seq 顺序 | `STEP_STARTED{stepName}` / `STEP_FINISHED{stepName}` 也是事件，不建表 | ✅ **一致** |
| 子 agent 用 `parentSession` + 深度 | `subagentRunId` + `parentSubagentRunId` | ✅ **一致**（它用字段，不用表） |
| 派活用两个头字段，不用 deliveries 状态机 | 协议里**没有**「投递状态」概念 | ✅ **一致** |
| 一份日志是全部事实 | 协议**不管持久化** | ✅ 不冲突（它只规定线上格式） |

### 关于「投影 vs 事件流」，AG-UI 其实给了第三条路

它的 `STATE_SNAPSHOT` / `STATE_DELTA` 就是**把状态作为一等公民**：

- 客户端不需要理解业务，只维护一个 JSON 对象
- 服务端发 patch（`add` / `replace` / `remove`），客户端 apply
- 表达不了就发 snapshot 整体替换

这比 dsh 的 `projection` 更**协议化**——dsh 的投影是进程内对象，AG-UI 的 state 是**过线**的。

**两者的共同点：UI 拿到的都是「状态」，不是「发生了第 N 条事件」。**
区别是 dsh 靠引用相等判断「变没变」，AG-UI 靠发不发 patch 判断。

**这印证了我们 2026-12-09 的决定是对的**，且实现上可以更简单：
不需要为每种投影写一个 TS 类型 + change feed，只要维护「房间状态」这个 JSON 对象，
服务端 diff 出 patch 发过去。

---

## 4. 不该学的地方（重要）

### ① 它没有持久化语义，而我们有

AG-UI 的事件是**一次 run 的即时流**，断了就断了 —— 重连后靠 `MESSAGES_SNAPSHOT` 重新对齐。
我们的需求正好相反：**事后的历史必须可查**（谁在哪个房间说过什么、当时发给模型的是什么）。

所以：**不能拿 AG-UI 替换我们的 session 日志**。它最多是「日志之上的一层传输格式」。

### ② 它的 `messages` 是「生产者拥有的全部消息」，不是「这个 agent 看见过什么」

`MESSAGES_SNAPSHOT` 的注释：

> *"The complete set of messages the producer owns, in order. Conversation-wide rather than
> a plain overwrite: a consumer may keep messages of its own that no producer tracks…"*

我们踩过的坑正是这个：**「房间里发生过什么」和「这个 bot 看见过什么」是两件事**
（`room_entries` vs `transcript`）。AG-UI 只有前者。

如果照它做，我们的 `transcript`（含 reasoning、含被折叠的）就没有地方放了 ——
那是**agent 私有**的东西，不是 conversation-wide 的。

### ③ 没有「房间 / 领域归属」概念

`threadId` 只是一个字符串，协议不解释它。我们的 bot 是「任务 / 项目 / 工作流运行」本身，
这个维度 AG-UI 完全没有 —— 得我们自己往 `CUSTOM` 或者 state 里塞。

### ④ `RawEvent` 是个逃生口，容易被滥用

`RAW` 允许塞任意无关的 wire 数据。协议里它是给「底层 provider 原始事件」用的；
我们如果用它装业务语义，等于协议失效。

---

## 5. 如果要接，怎么接（我的建议）

**接，但只接一层：把它当成「服务端 → 前端」的传输格式，不碰存储。**

```
                     ┌────────────── 我们已有的 ──────────────┐
  房间 / 工作流 ──▶  │  session 事件流（唯一真源，落盘可重放）  │
                     └──────────────────┬────────────────────┘
                                        │ 投影 / diff
                                        ▼
                     ┌──────────── AG-UI 一层 ─────────────┐
                     │  STATE_SNAPSHOT / STATE_DELTA（状态）│
                     │  TEXT_MESSAGE_*（正文流式）          │
                     │  TOOL_CALL_*（工具卡片）             │
                     │  CUSTOM（房间 / 工作流位置）          │
                     └──────────────────┬──────────────────┘
                                        ▼
                                      前端
```

**为什么值得接**

1. **前端有现成生态**：CopilotKit、`@ag-ui/client`，不用自己写 delta 拼接与重连对齐
2. **`STATE_DELTA` 用 RFC 6902**，前端可以直接用 jiff / fast-json-patch
3. **`MESSAGES_SNAPSHOT` 解决了我们的重连问题**：现在靠 SSE 重放，断了就乱
4. **`SUBAGENT_*` 正好对应我们的「派活给另一个 bot」**
5. 协议 1.0 已冻结、schema 驱动生成多语言 SDK —— 不会朝令夕改

**接的成本**

| 项 | 工作量 | 说明 |
|---|---|---|
| 服务端事件适配器 | 中 | 把我们的 session 事件映射成 AG-UI 事件，约 30 个 case |
| 状态投影 | 中 | 需要定义「房间状态」这个 JSON 的形状 |
| 前端换 transport | 大 | 现在的 `chat-transport-rpc` 要换成 `@ag-ui/client` 或其形态 |
| 房间 / 工作流语义 | 小 | 走 `CUSTOM` 或者塞进 state |

**不建议一次全换**：先在「正文流式」这一条路上接（`TEXT_MESSAGE_*` + `STATE_DELTA`），
验证通了再扩到工具卡片和子 agent。

---

## 6. 结论

| 问题 | 答案 |
|---|---|
| AG-UI 和我们的方向冲突吗？ | **不冲突**。它印证了「事件 + 状态投影」「子 agent 用字段不用表」「step 不建表」 |
| 能替掉我们的 session 存储吗？ | **不能**。它不管持久化，我们也**必须**管 |
| 值得接吗？ | **值得，作为传输层**。特别是重连对齐与前端生态 |
| 最大的坑 | 把 `MESSAGES_SNAPSHOT`（conversation-wide）当成了 `transcript`（agent 私有）—— 我们刚因为混淆这两个吃过亏 |
