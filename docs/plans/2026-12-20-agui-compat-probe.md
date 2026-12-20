# AG-UI 兼容层探针（记录 + 观察期判据）

> 状态：候选（分支 `feat/146-agui-compat`，worktree `146-agui-compat`）· 2026-12-20 · 批 2 / u4–u7
> 前情：2026-12-20 评估结论 = 不换核心 agent SDK（`@diy-agent/agent*`），只加一条 AG-UI 1.0 出口当互操作面。
> 本文件 = 探针的记录与「观察后换不换」的判据（不是定稿口径）。

## 1. 做了什么

| 需求 | 产物 | 位置 |
|---|---|---|
| u4 投影层 | `AgentEvent → AG-UI 事件`（有状态，START/END 配对）+ `RunAgentInput → diy 命令` | `pkgs.ts/agent/agui-compat/src/{projection,command}.ts` |
| u5 SSE 端点 | `createAguiHandler`：`POST /agui`（AG-UI 1.0 HTTP+SSE 标准 binding） | `pkgs.ts/agent/agui-compat/src/handler.ts` |
| u6 试验台 | 单文件页面（无框架依赖，直接解析 SSE + 渲染事件） | `apps/agent-demo/public/agui-bench.html` |
| 接入 | demo 服务挂 `/agui`（与 `/api/agent` 共用同一条 runtime / store） | `apps/agent-demo/server.ts` |

**核心协议未改**：`agent-protocol` / `agent-runtime` / 现 UI 的 `/api/agent` 与 RPC 出口照旧；`/agui` 只是并行的第二条出口。

### 怎么看

```bash
cd <worktree>/apps/agent-demo
DEMO_PORT=5300 ./sha.sh lab          # 缺 dist 先 npx vite build
# 试验台：http://127.0.0.1:5300/agui-bench.html（threadId 缺省 default/agui-bench）
# 原 UI：  http://127.0.0.1:5300/
```

## 2. 映射表

### 入站（`RunAgentInput` → diy 命令）

| AG-UI | diy | 说明 |
|---|---|---|
| 末条 `role=user` 消息（string 或 `{text}[]`） | `user.message` | 主命令，开一轮 run |
| `state`（对象） | 先发 `state.patch` | → `state` 事件 → `STATE_SNAPSHOT` |
| `forwardedProps.modelKey` / `reasoningEffort` | 先发 `model.set` | → `model.changed` → `CUSTOM diy.model.changed` |
| `forwardedProps.agentId` | `runtime.command({ agentId })` | threadId 前缀约定仍是 demo 自己的事 |
| `tools` / `context` / `resume` / `parentRunId` / 其他 forwardedProps | —— | 未支持（见 §4） |

### 出站（`AgentEvent` → AG-UI）

| diy | AG-UI |
|---|---|
| `run.started` / `run.finished` / `run.failed` | `RUN_STARTED` / `RUN_FINISHED`（outcome + usage + metadata.diy{reason,cost}）/ `RUN_ERROR` |
| `text.delta` | `TEXT_MESSAGE_START` → `TEXT_MESSAGE_CONTENT`×n → `TEXT_MESSAGE_END` |
| `reasoning.delta` | `REASONING_START` → `REASONING_MESSAGE_START` → `REASONING_MESSAGE_CONTENT`×n → `REASONING_MESSAGE_END` → `REASONING_END` |
| `tool.call` / `tool.result` | `TOOL_CALL_START` + `TOOL_CALL_ARGS` + `TOOL_CALL_END` / `TOOL_CALL_RESULT` |
| `state` | `STATE_SNAPSHOT`（暂不做 delta） |
| `item.type='a2ui'` | `ACTIVITY_SNAPSHOT`（`activityType:'a2ui'`） |
| `item`（chat / tool / reasoning） | 丢弃（已被 text / tool / reasoning 事件表达） |
| `item` 其它（step / error / compact…） | `CUSTOM diy.item` |
| `ask` / `notice` / `context.usage` / `progress` / `turn.usage` / `model.changed` / `skill.loaded` / `context.changed` | `CUSTOM diy.<name>`（8 类） |

## 3. 实测

- 单测 16 例全绿（`pkgs.ts/agent/agui-compat/tests/*`）：投影 10（首条 RUN_STARTED、块配对、CUSTOM、a2ui、截断、终态）、handler 6（SSE 帧、4xx 不开流、入流 RUN_ERROR、前置命令、abort 退订）。
- 真模型实跑（`opencode-go / deepseek-v4.1-flash`，agent-demo `/agui`）：`RUN_STARTED` → `diy.progress`… → `REASONING_*` → `TOOL_CALL_START/ARGS/END` → `TOOL_CALL_RESULT` → `diy.turn.usage` → `TEXT_MESSAGE_*` → `RUN_FINISHED`（带 usage + `metadata.diy`）；带 `state`/`forwardedProps.modelKey` 时前面多 `STATE_SNAPSHOT` + `diy.model.changed`。
- `./sha.sh check fast` 0；`oxlint` 0 warning。

## 4. 缺口 / 语义损耗（观察期重点）

| 缺口 | 现状 | 影响 |
|---|---|---|
| 客户端命令通道 | AG-UI 1.0 只有 `RunAgentInput`（无 diy 的 7 条命令）；现只走通 `user.message` / `state.patch` / `model.set` | `run.cancel` / `ask.answer` / `compact` / `skill.load` 只能自定义 `forwardedProps` 或另开接口 |
| 取消 | AG-UI 1.0 无取消入口 → 只能断连接 | 断连 = 截断 run（无 outcome）；diy 侧靠 unsubscribe → abort |
| ask vs interrupt | diy 的 ask 是房间级持久状态（非阻塞、可重连恢复）；AG-UI 的 Interrupt 是 run 级暂停 + 下次 `resume` 回答 | 现在映射成 `CUSTOM diy.ask`，没用 Interrupt |
| 断线续流 | HTTP+SSE 标准 binding **明文不提供 resumption**（不用 Last-Event-ID） | diy 现有 snapshot/seq 重连在这条出口上丢失；要续流得自定义传输 / durability 层 |
| 服务端主动开 run（房间投递） | AG-UI = 一次 `RunAgentInput` 换一条流 | 投递触发的 run 在标准 binding 下没有入口（自定义传输可承载） |
| 产品语义（多成员房间 / 投递 / 账本 / 工件 / 作业） | AG-UI 无槽位 | 只能放 `state` / `CUSTOM`，或用 diy 自己的协议 |
| 前端工具 / `tools` / `resume` / `parentRunId` | 忽略 | 需要时再做 |

## 5. 对照 AG-UI 1.0 规范的规则（自查）

| 规则（spec/1.0） | 状态 |
|---|---|
| 流的第一条必须是 `RUN_STARTED`（之前的事件先缓冲） | 实现 + 单测 |
| `TEXT_MESSAGE_*` / `REASONING_*` / `TOOL_CALL_*` START→END 配对 | 实现 + 单测 |
| 终态之后不得再发事件 | 实现（finished 后 `project()` 返回空） |
| 截断的 run 没有 outcome（不得伪造 `RUN_FINISHED`） | 实现：`close()` 只补未闭合的 END |
| 坏输入在 `RUN_STARTED` 之前用 HTTP 错误状态拒绝（不开流） | 实现 + 单测（400 JSON） |
| 流内失败走 `RUN_ERROR` | 实现 + 单测 |
| 事件字段照 schema（必填项：如 `TEXT_MESSAGE_START.messageId`、`TOOL_CALL_START.toolCallId+toolCallName`…） | 按 `spec/1.0/schema.json` 手抄进 `src/agui-types.ts` |
| 官方 conformance 套件（`spec/1.0/conformance/streams/*.json`） | **未跑**（要接 `@ag-ui/core` 校验 / runner —— 下一批可做） |

## 6. 观察期判据（「确实好就换掉」）

看四条，任一明显不行 = 不换（保留 `/agui` 当互操作出口即可）：

1. **覆盖**：现有 UI 的主路径（发消息 / 流式 / 工具行 / ask / 取消 / 压缩 / 换模型 / 技能 / a2ui）能不能在 AG-UI 客户端上做完；要靠多少 `CUSTOM` + `state` 才凑出来。
2. **合规**：官方 conformance fixture 能过多少条（把 §5 未跑那条补上）。
3. **稳定性**：断线重连 / 截断语义与现网 snapshot+seq 等价；服务端主动触发的 run 怎么承载。
4. **成本**：投影层 ≈ 600 行（现 2 文件）+ 试验台 1 页；对照 2026-12-13 CopilotKit 评估估的 300–500 行投影 + 改名升级负担。

## 7. 结论（暂）

- **不换核心**：`@diy-agent/agent*` 继续是内芯（房间 / 投递 / 账本 / ask / progress / 用量 都在它射程内）。
- **留住 `/agui` 出口**：可互操作面（CopilotKit / assistant-ui / `@ag-ui/client` 都能直连），成本很低。
- 下一批可做：① 接官方 conformance fixture 当回归测；② 把 `run.cancel` 等命令用 `forwardedProps` 约定补齐；③ 试验台换成 `@ag-ui/client` 验证「标准客户端直连」。
