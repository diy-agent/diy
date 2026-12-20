# AG-UI 1.0 conformance 自查（producer 侧，u19）

> 状态：候选（分支 `feat/146-agui-compat`，worktree `146-agui-compat`）· 2026-12-20 · 批 8 / u19
> 前情：批 3 报告 §6 记了「官方 conformance 68 条**未跑**」；本轮做**能立刻落地的那半**（producer 侧规则自查），
> 官方 fixture 的 client lane 仍留给接 `@ag-ui/client` harness 时再跑（下面写清楚为什么）。

## 1. 官方 68 条是什么口径（为什么没直接跑）

`ag-ui` 仓 `spec/1.0/conformance/streams/*.json` 共 **68 条**，它的 README 写得很清楚：fixture = **回放进客户端**的一条事件流 + 规范要求的客户端结果；两条 lane（TS `@ag-ui/client` 的 `HttpAgent`、.NET）跑的是**消费端**规则：

- chunk 展开（`TEXT_MESSAGE_CHUNK` / `TOOL_CALL_CHUNK`）、era shims（0.0.39/45/47/57 → 1.0 的 6 条兼容）、
  未知事件/未知 role 的容忍、warnings、metadata 合并、subagent 归属…
- **要跑它需要一个实现了这些规则的客户端 + harness**——本包不依赖 `@ag-ui/client`（diy 侧客户端是
  `reverse` 的「子集反向投影」，不是标准客户端状态机）；要跑得单独接官方 harness，属于后续可选项。

## 2. 本轮做的：producer 侧规则自查（`tests/conformance.test.ts`）

把**我们产出的流**喂给按 1.0 规范写的校验器 `checkStream(events, { truncated? })`，规则来自
`spec/1.0` 的 lifecycle / text-messages / tool-calls / reasoning / state / activity：

| # | 规则（producer 侧） |
|---|---|
| 1 | 流的第一条必须是 `RUN_STARTED`（或 `RUN_ERROR`）；事件 type 必须是协议定义过的 |
| 2 | 终态（`RUN_FINISHED`/`RUN_ERROR`）之后不得再发事件（新 run 得先关旧 run） |
| 3 | `TEXT_MESSAGE_START → CONTENT* → END` 配对（messageId；CONTENT 的 delta 是 string） |
| 4 | `REASONING_START → REASONING_MESSAGE_START → CONTENT* → MESSAGE_END → REASONING_END` 配对；`role='reasoning'` |
| 5 | `TOOL_CALL_START(+toolCallName) → ARGS* → END` 配对；`TOOL_CALL_RESULT` 必须挂在已 END 的 toolCallId 上（messageId/content） |
| 6 | `RUN_FINISHED` 必须带 threadId/runId；`outcome` 只能是 schema 里的 `success` / `cancelled` / `interrupt` |
| 7 | `RUN_ERROR` 要有非空 message |
| 8 | `STATE_SNAPSHOT` 必须有 `snapshot` 字段；`ACTIVITY_SNAPSHOT` 必须有 messageId/activityType/content |
| 9 | `CUSTOM` 必须有 name |
| 10 | **截断**（`truncated: true`）：不许出现 `RUN_FINISHED`/`RUN_ERROR`（不得伪造 outcome）；干净结束的流必须以终态收尾 |

**跑的场景（6 例）**：

1. 正常一轮：推理 → 工具 → 状态 → a2ui → 文本 → ask/notice/progress → RUN_FINISHED(success)　→ 零违规
2. 取消：`run.finished reason=cancelled` → `RUN_FINISHED(outcome=cancelled)`；失败：`run.failed` → `RUN_ERROR(非空 message)`
3. 命令流（`state.patch`，无 user.message）→ `STARTED → STATE_SNAPSHOT → RUN_FINISHED(reason=command)`
4. 截断：`signal abort` 中途取消 → 没有 `RUN_FINISHED`/`RUN_ERROR`；`checkStream(truncated)` 零违规
5. 入站坏输入：`parseRunAgentInput` 在 `RUN_STARTED` 之前拒（无任何事件）；终态后投影器 `project()` 返回空
6. 同一条流里「第二个 run」：我们的投影器在 `finished` 后不再投影（流在第一个 `RUN_FINISHED` 处关闭）→ 合规

复跑：`cd pkgs.ts/agent/agui-compat && npx vitest run tests/conformance.test.ts`（全套现有 8 文件 **48 例**）。

## 3. 还没做 / 边界

- **官方 68 条 fixture 未跑**（client lane：要 `@ag-ui/client` harness / chunk 展开 / era shims / warnings）——
  这是**消费端**的合规；diy 自己不是标准 AG-UI 客户端（`createAguiWsClient` 面向 `AgentClient` 接口）。
  若有人要拿 diy 当「标准客户端」接第三方，再接官方 runner 最省事。
- `checkStream` 只校验**结构/顺序**，不校验 usage 数字口径、text 非空 delta 等更细的 MUST（那些要么我们
  不发、要么留给官方 fixture）。
- producer 侧规则与批 3 §6 自查表一致：本轮把那张表**机器化**了（以后改投影谁破了配对/顺序就红）。
