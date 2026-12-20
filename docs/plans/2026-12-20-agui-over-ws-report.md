# AG-UI over WS + 协议替换评估报告（批 3）

> 状态：候选（分支 `feat/146-agui-compat`，worktree `146-agui-compat`）· 2026-12-20 · 批 3 / u8–u10
> 前情：批 2 探针记录 `docs/plans/2026-12-20-agui-compat-probe.md`（SSE 出口 + 投影层 + 试验台）。
> 本报告 = 批 3 的交付记录 + 协议替换的评估结论（不是定稿口径）。

## 0. 结论先行

| 问题 | 结论 |
|---|---|
| 换不换协议？ | **不整体替换**。AG-UI 能替的是 **agent ↔ UI 的事件层**（现 `@diy-agent/agent-protocol` 的出口契约）；房间 / 多成员 / 投递 / 账本 / 工件 / 作业这些产品语义不在 AG-UI 里，换不掉，也不该硬塞进 `state` |
| 能简化多少？ | **换协议本身的净简化很小**：能删掉的自研协议/传输代码约 450–550 行，但要新增 ≈1,240 行兼容层（投影 + 反向 + 两个 binding + 客户端适配）。真正的简化来自**删掉并行的第二条协议**（双轨变单轨），不是来自「标准化」 |
| 存储碰壁怎么办？ | AG-UI **不定义存储**（thread 只是 id、state 是不透明值）→ 存储是**另一条线**（§7），协议层不解决，也不该指望它 |
| 现在做什么 | 把 **AG-UI/WS 当成 diy 自己 UI 的可选传输**留着观察（demo `?agui=1` 已跑通：消息 / 流式 / 工具 / 思考 / 用量 / 取消 / 压缩 / 换模型 / 技能 / a2ui）；下一步要么删掉 HTTP+NDJSON 出口（单轨），要么继续双轨，**在观察期结束前不动内核** |

一句话：**方向对，但「标准化协议更简单」只在事件层的出口成立；diy 的内核语义与存储碰壁都还得自己解决。**

## 1. 本次交付（u8 / u9 / u10）

| 需求 | 产物 | 位置 |
|---|---|---|
| u8 帧契约 | AG-UI 自定义传输绑定（diy-rpc 的 WS 通道）：`agui.run` serverStream + `agui.snapshot` unary | `pkgs.ts/agent/agui-compat/src/ws.ts` |
| u8 共用语义 | 「RunAgentInput → 事件流」抽成一个 async generator（SSE 与 WS 共用同一份投影 / 命令映射） | `pkgs.ts/agent/agui-compat/src/run.ts` |
| u8 命令通道 | `forwardedProps.command`（diy 命令走 AG-UI 自定义扩展；与 `state` / `modelKey` 同一份 `commandsOf` 映射） | `pkgs.ts/agent/agui-compat/src/command.ts` |
| u8 接线 | demo 服务挂 `/agui-ws`（`ws` WebSocketServer + `ChannelServerBinding` + `WsTransport`） | `apps/agent-demo/server.ts` |
| u9 反向投影 | AG-UI 事件 → diy `AgentEvent`（`CUSTOM diy.*` 按出口同一张表翻回；工具 args 三帧合成） | `pkgs.ts/agent/agui-compat/src/reverse.ts` |
| u9 客户端 | `createAguiWsClient`：`AgentClient` 接口的 AG-UI/WS 实现（agent-ui 代码零修改） | `pkgs.ts/agent/agui-compat/src/client.ts` |
| u9 接线 | demo 前端 `?agui=1` 切传输（缺省仍是 HTTP+NDJSON；顶栏显示当前传输） | `apps/agent-demo/src/main.tsx` |
| u10 报告 | 本文 | `docs/plans/2026-12-20-agui-over-ws-report.md` |

**单测**：`pkgs.ts/agent/agui-compat` 5 个测试文件 **32 例全绿**（`projection` 12 / `handler` 6 / `ws` 6 / `reverse` 4 / `client` 4），含 1 例**真 WebSocket 往返**（`ws` + `WsTransport` + `ChannelServerBinding`）。

**真模型实跑（demo :5399，`/agui-ws`，`commandcode / deepseek-v4.1-flash`）**：

- `model.set` → `run.started → model.changed → run.finished`（命令流也是「一条流 = 一条 run」）
- `skill.load demo` → `skill.loaded`
- `compact(keepTurns=1)`（空历史）→ `notice(compacted)`
- `user.message`（「用 now 工具告诉我现在的本地时间」）→ `run.started → item(user) → progress… → tool.call → tool.result → turn.usage → progress… → reasoning.delta ×N → text.delta ×N → turn.usage → context.usage → item(step) ×2 → item(bot chat) → context.changed → run.finished`（带 usage/cost）；**受理即返**（post 先 resolve，事件后台继续）
- `run.cancel` → 慢轮 `RUN_FINISHED(outcome=cancelled)` → `run.finished reason=cancelled`
- `agui.snapshot`：items / model（105 个模型选项）/ skills / context 都回来了

**浏览器对照（playwright）**：`/?agui=1` 与 `/`（HTTP+NDJSON）同一套 agent-ui 渲染，同一句提问 → 「执行了 2 步 · 思考 1 段」过程组、工具调用、结论正文、用时/用量行都在；两边的「上下文占用 未知 —」也一致（该显示本就如此，不是新传输的差异）；AG-UI/WS 跑出来的 items 在 HTTP 模式下刷新也能看到（同一 thread、同一 store）。

## 2. 帧契约（在 diy-rpc 的 WS 通道上）

diy-rpc 的 envelope 帧（`call/data/end/cancel`）就是**传输机械**；AG-UI 的「一帧一条事件对象」由 `data` 帧的 `value` 承载（与 SSE 帧里的 JSON 完全一样，没有另造事件信封）。

| AG-UI 绑定契约（spec/1.0 basic/transports） | 本绑定落在 diy-rpc 的哪里 |
|---|---|
| 有序、完整投递（ordered-complete） | 一个 streamId 上的 `data` 帧严格保序（WS 单连接 FIFO + 服务端顺序 yield） |
| 先送 RunAgentInput、再送事件 | `{type:'call', id, method:'agui.run', stream:true, params:{input:{run: RunAgentInput}, meta:{}}}` |
| 可区分「干净终止」与「截断」 | 干净 = 收到终态事件（`RUN_FINISHED`/`RUN_ERROR`）之后 `{type:'end', stream}`；截断 = 没见终态就 `end` / 连接断 / `cancel` 帧 → 消费者**不得伪造 outcome** |
| 入站被拒有独立错误路径（RUN_STARTED 之前） | zod 校验 / `parseRunAgentInput` 失败 → `{type:'end', stream, error:{code:'INVALID_ARGUMENT', message}}`，**没有任何 data 帧**（客户端可观测：`serverStream` 抛 `RpcError`） |
| 取消 | ① 传输层 `{type:'cancel', stream}`（或 AbortSignal）→ 退订 runtime、立即停 = **截断**（不伪造 `RUN_FINISHED`）；② 「正常取消当前轮」= 命令通道 `forwardedProps.command={type:'run.cancel'}` → 慢轮流内 `RUN_FINISHED(outcome=cancelled)` |
| 自定义传输的 JSON 帧「一帧一条事件对象」 | `data` 帧的 `value` = 一条 AG-UI 事件对象（`RUN_STARTED` / `TEXT_MESSAGE_CONTENT` / `CUSTOM` …） |
| 一条流可以载多条 run（replayed thread / 服务端主动 run） | diy-rpc 的 serverStream 本来就是长流 → **能力具备，尚未使用**（现每条 `agui.run` 流只跑一条 RunAgentInput；房间投递触发的 run 可挂成长订阅，见 §5 缺口） |

**方法**（前缀由宿主给，demo 是 `agui`）：

| 方法 | 模式 | input | 输出 |
|---|---|---|---|
| `agui.run` | serverStream | `{ run: RunAgentInput }`（`threadId/runId/messages` 必填，其余透传） | 0..n 条 AG-UI 事件（每 `data` 帧一条） |
| `agui.snapshot` | unary | `{ threadId }` | `AgentSnapshot`（**diy 扩展**：AG-UI 1.0 没有历史/快照） |

**命令流也是「一条流 = 一条 run」**：没有 `run.started` 的短命令（`compact` / `model.set` / `skill.load` / `ask.answer` / `run.cancel`）由投影器合成 `RUN_STARTED → （命令输出的事件：`STATE_SNAPSHOT` / `CUSTOM diy.*`）→ RUN_FINISHED(outcome=success, metadata.diy.reason='command')` —— 这样流满足「第一条必须 RUN_STARTED」「干净收尾 = 终态」两条规则，标准客户端的处理模型也统一。

**入站映射**（与 `/agui` SSE 出口同一份，见 `command.ts`）：

| RunAgentInput | diy 命令 |
|---|---|
| 末条 `role=user` 消息文本 | `user.message` |
| `state`（对象） | 先发 `state.patch` |
| `forwardedProps.modelKey` / `reasoningEffort` | 先发 `model.set` |
| `forwardedProps.command` | **命令通道**（自定义传输扩展）：`run.cancel` / `ask.answer` / `compact` / `model.set` / `skill.load` / `state.patch`（`user.message` 不允许走这里） |
| `forwardedProps.agentId` | `runtime.command({ agentId })` |
| `tools` / `context` / `resume` / `parentRunId` / 其它 forwardedProps | 未支持 |

> 没有 user 消息时，只要带 `forwardedProps.command` / `state` / `modelKey` 之一就合法（否则拒，避免空跑一条流）。

## 3. 覆盖对照：`agent-protocol` vs AG-UI 1.0

AG-UI 1.0 的 `Event` 联合有 **31 种事件**（`spec/1.0/schema.json`）；diy `AgentEvent` 有 **17 种**。

### 出站（AgentEvent → AG-UI）

| diy 事件 | AG-UI | 方式 |
|---|---|---|
| `run.started` / `run.finished` / `run.failed` | `RUN_STARTED` / `RUN_FINISHED`（outcome + usage + `metadata.diy{reason,cost}`）/ `RUN_ERROR` | 标准槽位 |
| `text.delta` | `TEXT_MESSAGE_START → CONTENT* → END` | 标准槽位 |
| `reasoning.delta` | `REASONING_START → MESSAGE_START → MESSAGE_CONTENT* → MESSAGE_END → REASONING_END` | 标准槽位 |
| `tool.call` / `tool.result` | `TOOL_CALL_START + ARGS + END` / `TOOL_CALL_RESULT`（isError → `metadata.diy`） | 标准槽位 |
| `state` | `STATE_SNAPSHOT`（不做 delta） | 标准槽位（部分） |
| `item(type='a2ui')` | `ACTIVITY_SNAPSHOT(activityType='a2ui')` | 标准槽位 |
| `item(chat / step / error / compact / ask…)` | `CUSTOM diy.item`（原样带条目） | CUSTOM |
| `ask` / `notice` / `progress` / `turn.usage` / `context.usage` / `model.changed` / `skill.loaded` / `context.changed` | `CUSTOM diy.<name>`（8 类） | CUSTOM |
| `item(tool / reasoning)` | 丢弃（已被 tool / reasoning 事件表达） | 重复物 |

### 入站（UI → agent）

| diy | AG-UI 1.0 有没有槽位 | 本绑定怎么做 |
|---|---|---|
| `user.message` | ✅ `RunAgentInput.messages` | 末条 `role=user` |
| `model.set` | △ `forwardedProps` 无标准字段，但 SDK 惯例可放（`modelKey`/`reasoningEffort`） | `forwardedProps.modelKey` / `reasoningEffort` |
| `state.patch` | ✅ `RunAgentInput.state` | `state` |
| `run.cancel` / `compact` / `ask.answer` / `skill.load` | ❌ 协议里没有命令帧 | `forwardedProps.command`（**自定义扩展**；标准客户端不认识） |
| 快照 / 历史（首屏、重连、压缩后重拉） | ❌ AG-UI 不定义历史 | `agui.snapshot` unary（**diy 扩展**） |
| 房间 / 多成员 / 投递 / 账本 / 工件 / 作业 | ❌ 无槽位 | 留在 diy 自己的领域协议里（不改） |

**覆盖结论**：17 个 diy 事件里 **8 类是纯标准槽位**（`run.started`/`text.delta`/`reasoning.delta`/`tool.call`/`tool.result`/`state`/`run.finished`/`run.failed`）+ **1 类混合**（`item`：a2ui→`ACTIVITY_SNAPSHOT`，其余→`CUSTOM diy.item`）+ **8 类走 `CUSTOM diy.*`**（语义无损，但不是标准化部分）。命令面几乎全靠扩展：**7 条命令里只有 2 条（`user.message` / `state.patch`）是标准槽位**，`model.set` 半标准，其余 4 条只能靠 `forwardedProps.command`。

## 4. 可删减的自研协议代码量

| 现状代码（自研协议栈） | 行数（src，不含测试） | 换了 AG-UI 能否删 |
|---|---|---|
| `pkgs.ts/agent/agent-protocol/src/index.ts`（wire 类型 + NDJSON 编解码） | 281 | ✅ 类型可换 AG-UI 的；但 `AgentItem` / `AgentAskRequest` / `AgentSnapshot` 仍得留（或塞 CUSTOM） |
| `pkgs.ts/agent/agent-runtime/src/handler.ts`（HTTP+NDJSON 出口） | 116 | ✅ 换成 AG-UI binding（SSE 138 行 / WS 95 行更少？不——见右侧新增） |
| `pkgs.ts/agent/agent-runtime/src/node-handler.ts`（node ↔ WHATWG 适配） | 133 | ⚠️ WS 不需要（省下），但 `/agui` SSE 还需要 |
| `pkgs.ts/agent/agent-client/src/index.ts`（HTTP 客户端 + mock） | 229（HTTP 部分 ≈90） | ✅ HTTP 部分可删；mock 留 |
| `pkgs.ts/ui/agent-ui/src/reducer.ts`（AgentEvent → 会话状态归约） | 345 | ❌ 不能删：AG-UI 客户端状态只覆盖 messages / state，diy 的时间线（过程组、步骤明细、ask、用量）仍要自己归约 |
| **可删小计** | **≈ 450–550 行** | |

| 本次新增（兼容层） | 行数（src） |
|---|---|
| `agui-compat` 9 个文件（类型 186 / 投影 338 / 命令 184 / run 173 / SSE 138 / WS 95 / 反向 218 / 客户端 161 / index 22） | **1,243 行**（+ 1,294 行测试） |

**净账**：删掉 450–550 行 ↔ 新增 1,243 行（不含测试）→ 单看「换协议」这个动作，**代码量是涨的**。真正能省的是：把 HTTP+NDJSON 出口删掉后不再维护**第二条协议**（双轨 → 单轨），以及不再需要「AG-UI 兼容层」以外的第三套映射；如果将来连 `CUSTOM` 也能不要（放弃 diy 特有语义或把它们并入 AG-UI 的 state/messages），才有进一步简化。**「标准化」的红利主要不是省代码，是拿来主义（标准客户端 / conformance / 别人的坑）。**

## 5. 缺口清单（更新探针 §4）

| 缺口 | 现状 | 影响 / 备注 |
|---|---|---|
| 历史 / 快照 | AG-UI 1.0 不定义 → 加 `agui.snapshot`（diy 扩展） | 标准客户端（CopilotKit 等）没有这个入口；它自己持有 thread 的 messages |
| 命令通道 | 只有 `forwardedProps.command`（自定义） | 标准客户端用不了 `compact` / `ask.answer` / `skill.load` / `run.cancel`；`run.cancel` 也没有标准等效（只能断流 = 截断） |
| ask vs Interrupt | 仍是 `CUSTOM diy.ask`；没接 `Interrupt` / `resume` | 「提问」是 diy 的持久房间状态，不是 run 级暂停；硬套 Interrupt 会把「可重连恢复的 ask」降级成「一条流的暂停」 |
| 断线续流 | WS 绑定 = 干净/截断语义已对齐；**没有 seq / 重放 / durable stream** | 断线后只能靠 `agui.snapshot` 补洞（现网是 snapshot+seq）；续流要另做（如 durable-streams 语义） |
| 服务端主动开 run（房间投递） | **没有入口**（每条流只响应一条客户端 RunAgentInput） | WS 是长连双向流，**能力具备**：可加一条常驻 serverStream（服务端推 RunAgentInput，或一条流里多 run —— 规范允许一条流载多条 run、`RUN_STARTED` 带 input echo）；没做 |
| 附件 | `AgentClient.putAttachment/readAttachment` 未实现 → demo 里附件入口禁用 | 需自定义 extension |
| `tools` / `context` / `resume` / `parentRunId` / 前端工具 | 忽略 | — |
| conformance | **未接入官方 runner**（见 §6） | — |
| 单写者 / 线程忙碌 | runtime 的 `已有正在跑的轮` 错误 → 走 `RUN_ERROR`（流内），不是入站拒绝 | 语义上这是 run 级错误，不是结构非法输入，合规 |

## 6. conformance 对照

官方 1.0 conformance 套件：`/Users/ccc/git-ref/ag-ui/spec/1.0/conformance/streams/*.json` 共 **68 条** fixture（`README.md`：两条 lane = TS 客户端 / .NET 客户端，用真 HTTP SSE 回放；同一套也适用于任何消费端）。

- **状态：未接入**。要跑得把 fixture 流喂给一个消费端（或自写 runner 校验事件序列），当前探针没有接 `@ag-ui/core` / `@ag-ui/client`。
- **从规范规则自查（继承探针 §5，已随本轮改动更新）**：

| 规则（spec/1.0） | 状态 |
|---|---|
| 流第一条必须 `RUN_STARTED`（之前缓冲；命令流合成 STARTED） | ✅ 实现 + 单测（`projection` / `ws` / `client`） |
| `TEXT_MESSAGE_*` / `REASONING_*` / `TOOL_CALL_*` START→END 配对，切换块先补 END | ✅ 实现 + 单测 |
| 终态后不得再发事件 | ✅ 实现（`finished` 后 `project()` 返回空） |
| 截断的 run 没有 outcome（不得伪造 `RUN_FINISHED`） | ✅ 实现：`close()` 只补未闭合 END；WS 的 cancel 帧 = 截断 |
| 坏输入在 `RUN_STARTED` 之前被拒（独立错误路径） | ✅ SSE：4xx JSON 不开流；WS：error 帧 `INVALID_ARGUMENT`，无 data 帧 |
| 流内失败走 `RUN_ERROR`（之前必有 `RUN_STARTED`） | ✅ 实现 + 单测 |
| 事件字段照 schema | ✅ 手抄进 `agui-types.ts`（未做 schema 校验器） |
| 未知事件 / epoch 兼容 / chunk 组装（fixture 里多数是**客户端容错**规则） | ❌ 未覆盖（客户端 lane） |

**估算**：68 条里大半是**客户端消费规则**（chunk 组装、era shims、metadata 合并、subagent 等 diy 没发的事件），与服务端出口直接相关的主要是 lifecycle / text / tool / reasoning / activity 配对与「先 STARTED」「截断无 outcome」这几组 —— 那几条按上表自查是过的，但**要给出数字得真跑 runner**（下一批可做）。

## 7. 存储选项（AG-UI 不定义存储）

**事实**：AG-UI 1.0 只管「一条 run 的事件流」——`threadId` 是个 id，`state` 是不透明值，**没有持久化 / 会话存储 / 压缩水位 / 历史的约定**。所以「存储碰壁」用 AG-UI 解决不了，得单列一条线。

| 选项 | 是什么 | 代价 | 评价 |
|---|---|---|---|
| **A. diy 自己的 store（现状）** | `agent-runtime` 的 `store` 端口（memory / file）；diy2 有 `diy2.db` + 历史索引 + 迁移 | 自己写 schema/迁移 | **推荐先这样**：权威在你手里，协议层不绑存储；AG-UI 出口只在 `agui.snapshot` 读它 |
| B. TanStack AI persistence / resumable streams | SDK 层的持久化 / 可续流约定（adapter 要自己写） | 引入第二套存储模型；与 diy 的账本/历史索引并存会重复建模 | 之前评估（`pkgs.ts/agent-chat-ui/docs/eval-for-diy.md`）已记：三套框架都不能当 diy 的聊天框架，持久化「需 adapter，我们的 ops 是权威，会重复建模」；**换了内核（TanStack）才值得再评估** |
| C. CopilotKit / 商用层（Intelligence 等） | 厂商托管存储 / 状态 | 外部依赖、数据出网（腾讯云成本红线也要算） | 不优先 |

## 8. 换不换（观察期判据 + 建议）

沿用批 2 的四条判据，并给出本轮实测状态：

| 判据 | 现状（2026-12-20） |
|---|---|
| ① 覆盖：主路径（发消息/流式/工具/ask/取消/压缩/换模型/技能/a2ui）在 AG-UI 客户端上能否做完 | ✅ 在 diy 客户端（agent-ui，走 `createAguiWsClient`）+ demo `?agui=1` 全部走通；代价 = 4 条命令走 `forwardedProps.command` + 快照走 `agui.snapshot`，都是扩展 |
| ② 合规 | 自查过（§6）；**官方 conformance runner 未跑** |
| ③ 稳定性：断线/截断语义、服务端主动 run | 截断语义 ✅（cancel = 截断，不伪造 outcome；命令取消 = outcome cancelled）；**断线续流 / 服务端主动 run 未做** |
| ④ 成本 | 删 ≈450–550 行 ↔ 新增 1,243 行兼容层 → **不赚**；赚的是单轨化（删掉 HTTP+NDJSON）与标准客户端互操作 |

**建议（候选）**：

1. **不换内核、不整体替换协议**：`agent-protocol` 的出口层可由 AG-UI 承接，但 `agent-protocol` 里的**领域语义**（item / ask / snapshot / progress / usage / 账本）保留，走 `CUSTOM` 或 diy 自己的领域协议。
2. **下一步二选一**（等人拍板）：
   - **单轨**：把 demo / agent-ui 的缺省传输切成 AG-UI/WS，删掉 HTTP+NDJSON 出口（省掉双轨维护，但 diy 客户端就绑死在 `forwardedProps.command` 这些自定义扩展上）；
   - **双轨继续观察**：`/api/agent` 留作兼容，等 conformance + 服务端主动 run + 续流补齐再定。
3. **存储**另起一条线：继续用 diy store / `diy2.db`；若后续内核换到 TanStack，再评估其 persistence adapter 与现有 store 的融合。
4. **待办**（若继续）：① 接官方 conformance runner（拿数字）；② 服务端主动 run 的长流（房间投递）；③ 断线续流（seq/重放 或 durable-streams 语义）；④ 附件 / 前端工具。

## 9. 怎么复现

```bash
cd <worktree>/apps/agent-demo
./sha.sh build                      # 缺 dist 先构建
DEMO_PORT=5399 ./sha.sh lab         # 起 demo（:5399）
# 浏览器：http://127.0.0.1:5399/?agui=1   （AG-UI over WS，/agui-ws）
#         http://127.0.0.1:5399/          （缺省 HTTP + NDJSON，/api/agent）
# 单测：cd pkgs.ts/agent/agui-compat && npx vitest run  → 5 文件 32 例
```

- 地址：demo 页（本地 :5399，按上面命令起；`?agui=1` 是 AG-UI/WS 模式，不带参数 = 现协议）
- 用途：手动对照两条传输在同一套 agent-ui 上的表现 + 复跑真模型
- 寿命：临时 lab 进程，用完 `kill`（或关掉后台作业）；分支合并后本文档即为历史记录
