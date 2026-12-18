# 共享聊天 UI + 统一 runtime（批 18，u56 / u57）

> 状态：草稿（分支 `feat/18-shared-chat-ui`）
> 用户 2026-12-18 纠偏：**不是**「对照 demo 和主 app 的渲染顺序、逐项摘抄细节对齐」——
> 是**把主 app（entity-chat）整个聊天组件抽成可配置的公共组件**，主 app 与 demo 用同一份；
> **后端也用同一个 runtime 服务**，不同 app 只配不同的 tools 等参数。

## 现状（两侧各一套，这是不一致的根因）

| 层 | 主 app（diy2） | demo | 问题 |
|---|---|---|---|
| 聊天 UI | `pkgs.ts/ui/entity-chat/src/App.tsx` + `surfaces/shadcn/Surface.tsx`（2222 行，自带 Composer / 时间线渲染 / 状态条） | `apps/agent-demo/src/main.tsx` 里手写的 `ChatWorkspace` + `AgentChatShadcn` | 两套页面拼装 ⇒ 组件顺序/分组/统计行天然对不齐 |
| 数据/协议 | `@diy-agent/chat-core` 的 `Item` / `buildTimeline` + `chat-transport-rpc` | `@diy-agent/agent-protocol` 的 `AgentItem` + `agent-ui` reducer + `agent-client` | 两个 item 模型（agent-protocol 就是 chat-core 的通用子集） |
| 服务端 | `@diy-agent/entity-runtime`（sqlite + 域） | `apps/agent-demo/server.ts` 的 `createAgentRuntime` + `createAgentRuntimeHandler` | demo 自己拼服务端，不是同一条服务路径 |

已有基础（u26–u55）：`agent-protocol` / `agent-runtime` / `agent-client` / `agent-ui` / `agent-ui-shadcn` 五包，
entity-chat 已经复用了 `BotAvatar / CompactCard / CopyButton / ModelPicker / EffortButtons / ModelSelectPanel /
ComposerEditor / slashTrigger / ModelConfigChip / ContextPanel(CompactPanel)` 等薄适配件。

## 目标形态

```
        ┌─────────────── @diy-agent/agent-ui-shadcn（整页聊天组件，可配置） ───────────────┐
        │  AgentChatWorkspace: 消息区（timeline 渲染） + 输入框 + 底栏 + 视图 tab + 插件槽位 │
        │  配置项：views / plugins(item 渲染) / composer(extras·above·skills·attachments)      │
        │         header·status 槽位 / features 开关（成本·步骤·压缩卡·工作方式…）              │
        └───────────────────────────────────────────────────────────────────────────────┘
             ↑ diy2 传「域插件 + ChatSource 适配」              ↑ demo 传「最小配置 + ChatSource 适配」
        entity-chat = 薄适配层（域件 + rpc Adapter）             apps/agent-demo = 薄配置
             ↑ 后端：同一 createAgentRuntime + createAgentRuntimeHandler（tools 作为参数）
        diy2: AgentAdapter + AgentStore（包 entity-runtime）    demo: createSafeAgent + tools
```

## 阶段（每阶段一个 PR，diy2 行为不变）

| 阶段 | 内容 | 判据 |
|---|---|---|
| 1 · u56-a | agent-ui-shadcn 定义 `AgentChatWorkspace` 接口 + `ChatSource` 端口（从 entity-chat conversation store 抽最小集）；把 Surface.tsx 里独占的渲染件（时间线渲染 EntryView/MessageList/ThreadViewport、Composer）搬进共享包（依赖走 props/config） | check all 绿；entity-chat 现有测试不改仍绿 |
| 2 · u56-b | entity-chat `surfaces/shadcn/Surface.tsx` 变薄壳：构造 diy2 `ChatSource` + 传 diy2 plugins/config，再导出现有导出；`ShadcnSurface` 签名不变 | entity-chat 全测试绿；lab 实测聊天页一致 |
| 3 · u56-c | demo `main.tsx` 删掉手写 `ChatWorkspace`，改挂同一个 `AgentChatWorkspace`（agent-ui client 适配 ChatSource + 最小 config） | demo 实测（deepseek-v4.1-flash）与主 app 组件顺序一致 |
| 4 · u57 | diy2 聊天后端实现 `AgentAdapter` + `AgentStore`（包 entity-runtime，域不动）；demo server 与 diy2 共用 `createAgentRuntime` + `createAgentRuntimeHandler`，差异仅 tools/参数配置；旧 rpc 通道并存过渡 | 两侧同一套 runtime 入口；check all 绿 |

## 硬约束

- api 包（agent-protocol / agent-runtime / agent-client / agent-ui / agent-ui-shadcn）不 import diy2 域包（task/unit/entity-runtime/entity-chat）。
- 域扩展（任务/需求账本/产物/作业/成本/工作方式/附件/回执）只能经 `Item.data` 扩展字段 + plugins/config 进共享组件。
- 不做大爆炸重写：每阶段 diy2 行为不变、测试绿、CI pass 后再进下一阶段。
