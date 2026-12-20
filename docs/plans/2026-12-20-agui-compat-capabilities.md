# AG-UI 能力声明（`agui.capabilities`，u18）

> 状态：候选（分支 `feat/146-agui-compat`，worktree `146-agui-compat`）· 2026-12-20 · 批 8 / u18
> 起因：`forwardedProps.command`、`CUSTOM diy.*`、`agui.snapshot` / `agui.replay` 都是 **diy 扩展**——标准 AG-UI 客户端不认识（调研里 OpenBot 的做法是 `GET <endpoint>/capabilities` 让客户端自报能力）。

## 是什么

WS 绑定（`aguiWsApi`）新增一个 unary 方法 **`agui.capabilities`**（`{}` → 能力声明对象）；骨架在 `pkgs.ts/agent/agui-compat/src/capabilities.ts`，服务端 `ws.ts` 直接返回 `AGUI_CAPABILITIES`（静态、无 IO）。

```jsonc
// 调 agui.capabilities（挂载前缀 demo 是 agui）
// params: { input: {}, meta: {} }  →  result:
{
  "protocolVersion": "1.0",          // = AGUI_PROTOCOL_VERSION（RunAgentInput.protocolVersion 同值）
  "extensionsVersion": 1,            // diy 扩展目录版本（只加不删）
  "methods": [
    { "name": "run",          "mode": "serverStream", "desc": "…" },
    { "name": "snapshot",     "mode": "unary",        "desc": "…" },
    { "name": "replay",       "mode": "serverStream", "desc": "…" },
    { "name": "capabilities", "mode": "unary",        "desc": "…" }
  ],
  "runInput": {
    "standard": ["threadId", "runId", "messages", "state"],
    "forwardedProps": ["modelKey", "reasoningEffort", "agentId", "command"], // 扩展：标准客户端不会发
    "unsupported": ["tools", "context", "resume", "parentRunId"]           // 标准字段但未接（会被忽略）
  },
  "events": {
    "standard": ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR", "TEXT_MESSAGE_*", "REASONING_*",
                 "TOOL_CALL_*", "TOOL_CALL_RESULT", "STATE_SNAPSHOT", "ACTIVITY_SNAPSHOT"],
    "custom":   ["diy.item", "diy.ask", "diy.notice", "diy.progress", "diy.turn.usage",
                 "diy.context.usage", "diy.model.changed", "diy.skill.loaded",
                 "diy.context.changed", "diy.event"],
    "dropped":  ["item:tool", "item:reasoning"]   // 重复物，故意不发
  },
  "commands": ["run.cancel", "ask.answer", "compact", "model.set", "skill.load", "state.patch"],
  "unsupported": ["resume", "interrupt", "STATE_DELTA", "MESSAGES_SNAPSHOT", "SUBAGENT_*",
                  "attachments", "server-initiated run"],
  "notes": [ "seq 在 metadata.diy.seq；snapshot.aguiSeq 对账 + agui.replay 续；…" ]
}
```

## 客户端怎么用

1. 连上 WS 先 `agui.capabilities`（可缓存）：读 `protocolVersion` / `extensionsVersion`；
2. 发命令前查 `commands`（不在表里的别发；`user.message` 走 `messages` 不走 `forwardedProps.command`）；
3. 收事件时按 `events.standard` / `events.custom` 解读——`CUSTOM` 里不认识的名字直接忽略（标准客户端行为）；
4. 看 `unsupported` 避坑（别指望 resume/interrupt/STATE_DELTA/attachments…）。
5. 断线补洞：`agui.snapshot`（带 `aguiSeq`）+ `agui.replay({threadId, fromSeq: seq})`。

## 一致性（防表与实现漂移）

`tests/capabilities.test.ts` 钉住：
- `protocolVersion === AGUI_PROTOCOL_VERSION === '1.0'`、`extensionsVersion === 1`、`methods` 四件套；
- `commands` ↔ `parseRunAgentInput` 的 `forwardedProps.command` 解析：**每个声明的命令都真的能收**；`user.message` 不在表里且会被拒；
- `events.custom` ↔ 投影实际产出：拿覆盖全部 `CUSTOM` 的 diy 事件跑 `createAguiProjector`，产出的 `CUSTOM` 名集合**恰好等于**声明；
- `ws.test.ts` 有一例走内存 diy-rpc 调 `agui.capabilities` 实拿对象。

## 版本与边界

- **版本**：`protocolVersion` = 1.0（与 AG-UI 对齐）；`extensionsVersion` 是**本目录**的版本，承诺**只加不删**（字段/枚举加值不升；删/改语义必须升它并在 `notes` 写明）。
- **全绑定统一**：声明是 `aguiWsApi` 这一份绑定的全局能力（不含宿主自定义扩展）；SSE 出口（`POST /agui`）**没有**挂这个 unary——它是 HTTP 单端点，宿主要用可自行加文档/端点。
- **当前只挂在 agent-demo 的 `/agui-ws`**（diy2 主服务未挂 AG-UI 面，见盘点表）。
- 文件：`pkgs.ts/agent/agui-compat/src/capabilities.ts`（骨架 + 自检表）、`src/ws.ts`（方法）、`tests/capabilities.test.ts`。
