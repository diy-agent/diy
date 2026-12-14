# 执行视图当调试对话：组件清单与落点（2026-12-14）

> 状态：**候选**（实施中，随时会改）。来源：用户 2026-12-13「你看下当前执行view能否达到实时消息更新的程度，
> 方便我直接用执行view对话，即调试模式对话，你看需要做哪些view组件」。

## 1. 目标

执行视图（`TraceLedger`）从「事后账本」变成「边跑边看、还能直接说话」的调试面板：

- 看得到**正在进行**的事（这一步在等模型 / 这个工具在跑 3.2s）；
- 看得到**模型在想什么**（思考正文）与**工具在做什么**（完整命令 / 目标）；
- 看到**人说了什么**（用户发言行），与对话页逐条对得上；
- 底下就是输入框：发出去进当前房间，随时能中止这一轮。

## 2. 数据源分层（这是本页最要紧的一张表）

| 数据 | 来源 | 实时性 | 权威性 |
|---|---|---|---|
| 对话条目（用户发言 / 工具 / bot 文本） | `entity_items` → 客户端 `state.items` | **实时**（`item` 事件推送） | 实时状态与完整入参的唯一真源 |
| 调用链 span（请求 / 工具 / 压缩 / 轮） | 服务端内存环 + 落盘 trace | **仅「结束」时**（`trace` 事件在 span 导出后推） | 耗时 / token / 花费 / 体量 |
| 请求正文（system / messages / tools） | 正文仓 `~/.diy2/content/`（按 sha 去重） | 落在写侧（随请求） | 逐条原文（span 只剩骨架） |

推论：**「进行中」的东西必须来自条目，不能来自 span**；span 负责「结束后把这一行补全」。

## 3. 组件清单

### 已有、直接复用

| 组件 | 位置 | 用在哪 |
|---|---|---|
| `Composer`（输入 + 附件 + 模型 + 发送 + 中止） | `surfaces/shadcn/Surface.tsx` | 对话 / 执行两个视图**共用**，已在执行视图底部 |
| `LiveStatusLine` | `components/LiveStatusLine.tsx` | 输入框上沿的固定状态条（本轮在跑吗 / 已用多久 / tokens / 花费） |
| `MessageScroller*`（Provider / Viewport / Content / Button） | `@diy-agent/ui-shadcn` | 执行表的贴底跟随 + 「回到最新」箭头 |
| `RowDetail`（抽屉 + 页签） | `components/TraceLedger.tsx` | 点行看全文（概览 / 差异 / 全量 / 体量 / 原始 / 输出） |
| `RunningIndicator` / `RetryingIndicator` | `components/` | 状态条里的秒表与重试提示 |

### 本批新建 / 改造

| 项 | 落点 | 负责什么 | 状态 |
|---|---|---|---|
| 工具行核心信息 | `TraceLedger.toolRowOf` + `surfaces/shared.ts`（`intentFromArgs` / `toolTargetFromArgs`） | 行上显示 `description · cwd`（bash）或文件名（读写），与对话页同一份函数 | ✅ |
| 用户发言行 | `Surface.turnPrompts` → `TraceLedger` 的 `prompts` | 每轮第一行 = 人说的那句话（`type:'chat'` + `author.role==='human'`） | ✅ |
| 进行中的工具行 | `Surface.toolItems` → `TraceLedger` 的 `tools` | 条目里的 `state:'running'` 工具直接成行（完整入参），`运行中` 徽标；结束时由 span 那一行接管（按 `gen_ai.tool.call.id` 去重，条目 id = `tool-` + callId） | ✅ |
| 思考正文行 | 待定（见第 5 节） | 模型的 thinking / reasoning | ⏸ 等决定 |
| 进行中的**模型请求**行 | 需服务端补 `trace.start`，或用 `running` + 最近一条 span 推断 | 「正在等模型 · 已 2.4s · 首字 1.1s」 | ⏳ |
| 组件清单文档 | 本篇 | —— | ✅ |

## 4. 已完成的行为变化（2026-12-13 ~ 14）

1. **状态行固定在输入框上沿**：不再挂在时间线末尾的 `typing` 占位条目上（占位条目随本轮消息重建，位置会跳）。
2. **执行表贴底跟随**：与对话面同一套 `MessageScroller`；上翻不打扰，底部浮出箭头。
3. **行上核心信息**：工具（命令 / 文件名 / 描述）、用户发言、模型请求的思考字数（`diy2.llm.reasoning_chars`）。

## 5. 未决：思考正文存哪

现状：**没被持久化**。证据：

- `entity_items` 里没有任何 `thinking` / `reasoning` 字段（只有 `chat` 的 `data.text`、`tool` 的 `data.name/args`）；
- trace span 上只有 `diy2.llm.reasoning_chars` / `reasoning_bytes`（真机 1148/1399 条有），正文在本地骨架策略（`trace.ts` 文件出口 `{ strip: true }`）里被剔掉。

三条路：① 落进 assistant 条目（可回看，磁盘每天几十 MB）；② 只放进程内存环（当场能看，重启就没）；③ 只留字数。

## 6. 验收口径（用户 2026-12-13）

- **先人肉看，没问题再跑测试**；lab：`apps/diy2/sha.sh lab --home /tmp/ui98 -p 53100`（worktree 源码 + 生产数据副本）。
- 逐条对：同一轮里，执行行读到的句子必须和对话页一致（用户发言 / 工具命令 / 模型请求）。
