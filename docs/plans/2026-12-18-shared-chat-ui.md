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

## 阶段 1c 差距表（diy2 域能力 ↔ 共享组件）

已接（`diy2ChatSlots` → `AgentChatShadcn` 槽位，数据从 `AgentItem.data` 取）：

- chat：共享默认气泡（BotAvatar / 作者 / 时间 / 复制 / Markdown）
- reasoning：`Diy2ReasoningCard`（data.chars 字数）
- tool：`Diy2ToolCard`（args / result / output 预览 / state / durationMs / exitCode / error）
- notice：job-done → `JobCard`；compact request/result → `CompactRequestCard` / `CompactResultCard`；其余 → 通知卡
- error：`ErrorCard`（message / facts / modelKey；agent-ui 的 AgentChat 新增 `error` 槽位）

尚未进共享组件（阶段 1d 前要补或留作槽位）：

1. **时间线分组**：diy2 的 buildTimeline「一轮 = 一条 assistant，过程（思考/工具/压缩）收进 ProcessGroup」——共享 AgentChat 目前逐 item 平铺，没有按轮分组 / 过程折叠组。需共享组件加分组渲染（或 timeline slot）。
2. **视图**：TraceLedger（执行视图）/ NextRequestView /「对话·执行」切换 —— AgentChatWorkspace 还没有 `views` 配置。
3. **ask 卡**：diy2 的 AskRequest 在 ConversationState.asks/answered（不在 items）；agent-source 还没映射成 `type:'ask'` item；diy2 AskCard 依赖 drafts store（chatId/draftField）。
4. **状态条 / 运行状态行**：ChatStatusBar / LiveStatusLine / queued 提示 —— workspace 有 status/composerAbove 位置，数据要从 snapshot 域状态（deliveries/asks/turns）取。
5. **统计行 / 成本 / 作业 chip**：TurnFooter、CostChip、CostForecastChart、JobsChip。
6. **Composer 域能力**：工作方式 chip（workModes）、@mention 候选、附件、PlusMenu —— 共享 AgentComposerShadcn 只有 skills slash 补全 + extras。
7. **域标签**：OriginTag（跨房间来源）、ScopeBadge（可见性）、RequirementRefChip、CiteChip、链接跳转。
8. **定位 / 跳转动作**：askJump、takeLocate（滚到某条并高亮）。
9. **失败动作**：RetryButton（canManualRetry）、ErrorBar reload、loadMore（truncated 提示）。
10. **底栏整体**：ComposerBar（ModelConfigChip + ContextPanel + 成本预估）+ Sidebar/ConversationBar（外壳）。

## 阶段 1f 实测（diy2 lab `?mock=1` vs `?mock=1&surface=shared`）

- 开关：`apps/diy2/src/workbench/pages.tsx` 的 `sharedSurfaceOn()`（`?surface=shared`）；`EntityChatApp surface="shared"` → `Diy2AgentSurface`（`App.tsx`）。默认面未动。
- 实测环境：worktree lab（run/diy2/lab，端口见 `run/diy2/lab/app.port`）+ `?mock=1`（MockChatClient 预置 24 条填充 + 工具/作业/压缩/ask/error 全形态）。
- 两面都出的：填充消息、用户/助手气泡、过程折叠组「执行了 N 步」、JobCard「后台任务 r-3 已结束 1m02s 退出码 0」、错误行「上游返回 429…」、共享 AskCard（三题选项+提交）、模型 chip 底栏。共享面控制台 0 error。
- 修复（实测踩到的真 bug）：
  1. `agent-ui` Provider 的**快照晚到会盖掉 watch 事件**（StrictMode 重挂时先收到 items 又被空快照覆盖）→ 快照 resolved 时按 seq/items 数判断新旧，旧快照不覆盖；`agent-source` 的 watch 订阅时把当前快照补发一遍（幂等 upsert）。
  2. `buildAgentTimeline` 的 key 在同轮同作者被用户插话打断成多段时重复（`turn-seed:bot` 撞 key）→ 第二段起带 `#n` 后缀。
  3. `entity-chat/src/skills.ts`：mock 传输没有 `skills` 面时 `useSkills` 抛错把输入区炸掉 → 缺该面时返回空数组。
- 仍差的（1f 看到，待补）：
  - 过程组标题缺失败标注（主 app「执行了 2 步（1 步失败）」；共享按 `item.status==='failed'`，diy2 的 tool 失败在 `data.state==='error'`）→ `processSummaryOf` 按 diy2 口径补判。
  - ask 卡：共享 AskCard 简化版（无分页/跳过/撤掉/多选提示）→ diy2 AskCard 作为 ask 槽位插件（依赖 drafts store，需注入）。
  - 输入框 placeholder / @mention / 工作方式 / 附件 / PlusMenu 未接（ComposerBar 的 extras 已接）。
  - 用户消息行出现重复时间/作者（共享 ChatBubble + turn 壳叠加）待去重。
  - 默认面已有的「后端：Cannot read properties of undefined (reading 'list')」是 `?mock=1` 只换 chat 传输、其它 RPC 面缺的 mock 假象（两面都有）。

## 阶段 1g 补差（实测收口）

- **ask 槽位接回 diy2 AskCard**：`agent-source` 的 ask 条目 `data` 加 `askRaw`（原始 diy2 AskRequest；allowFreeform/note/翻页等域字段协议装不下）；`diy2ChatSlots({ chatId })` 在传 chatId 时提供 `ask` 槽（把 `data.answer/cancelled/expired/reason` 还原成 `ResolvedAsk`，直接挂 entity-chat 的 `AskCard`——草稿 / 分页 / 跳过 / 撤掉 都回来了）；不传 chatId 不接（回退共享简化卡）。lab 实测：三题卡与默认面文案一致（1/3、跳过、提交（3 题）、撤掉这一批、还有 1 题没答…）。
- **composer placeholder**：`Diy2AgentSurface` 缺省传「和这个实体对话…（@ 选 bot、粘贴/拖入图片）」（与主 app 一致）。
- **更正**：「用户消息重复时间/作者」是 1f 误读 —— 用户条目一行时间、下一条取助条目的「mock 时间」是头，不是重复。

## u57 · 后端统一 runtime（设计草案）

目标：demo server 与 diy2 聊天**共用同一条 agent-runtime 服务入口**，只差 tools / 参数配置（用户 2026-12-18）。

| | 现在 | 目标 |
|---|---|---|
| demo | `apps/agent-demo/server.ts` 手写 `createAgentRuntime({storeConfig, modelStoreConfig, skills, context, agents:{default: createSafeAgent(...)}})` + `createAgentRuntimeHandler` | 调共用 `createAgentService(config)`；agent=createSafeAgent，tools=buildTools/shell/echo/now |
| diy2 聊天 | `entity-runtime` 的 `BotRuntime`（TurnEngine，3056 行）+ diy-rpc `chat.*`（`chat-transport-rpc`） | `entity-runtime` 实现 `AgentAdapter`（`run(input)` Observable<AgentEvent>，把 BotRuntime 的 SessionEvent/ChatEvent 翻成 text.delta/reasoning.delta/tool.call/tool.result/ask/notice/item；取消→BotRuntime.cancel）+ `AgentStore`（读 entity_items / 落 items）；**域表与域行为不动** |

- **公共入口**：`@diy-agent/agent-runtime` 的 `createAgentService(config)` = `createAgentRuntime` + `createAgentRuntimeHandler` 一把给（本 PR 先落这层 + demo server 改用它，行为不变）。
- **差异只剩配置**：diy2 传自己的 `buildChatTools`（ChatToolsOptions 已有注入点）+ AgentAdapter；demo 传 buildTools/makeShellTools——同一 runtime 装配、同一 handler 路由。
- **过渡**：diy2 旧 rpc 通道并存；UI 侧 diy2 `?surface=shared` 已走 AgentClient（`createDiy2AgentClient`，阶段 1），后端接上 AgentAdapter 后同一套 AgentPostInput/AgentEvent 走通。

### 下一步（u57 第二刀）

1. `pkgs.ts/agent/entity-runtime/src/agent-adapter.ts`：`createBotRuntimeAgentAdapter({ runtime, botId, ...})` 骨架 + 单测（用 `tests/support/harness.ts` 的 BotRuntime）。
2. diy2 聊天页/服务端接上同一个 `createAgentService` 入口（diy2 装配方传 adapter + buildChatTools + 它的 store）。
3. 核对：demo 与 diy2 两边只差 tools/参数，check all 绿。

### u57 · 前端 HTTP 客户端实测（`?surface=shared&client=http`）

- `Diy2AgentSurface` 加 `client?: AgentClient` 注入；`entity-chat` 的 `diy2HttpAgentClient()` = `createHttpClient({ baseUrl: '/api/agent' })`；`App.tsx` 读 `?client=http` 选它（缺省仍 `createDiy2AgentClient` rpc 适配，mock 路径不变）。
- lab 58454 实测（真数据根 / diy-test 模型）：打开 `/project/diy?surface=shared&client=http` → 发「现在几点」→ 3 个条目：用户消息 + 助手（思考 1 段 + 执行了 1 步 · 思考 1 段）+ 回复「现在是 2026-12-19 08:57:10（CST）」；console 0 error。全链路 `createHttpClient → /api/agent → createAgentService → BotRuntime adapter → AgentEvent → AgentChatShadcn` 跑通。
- 发现两条待补（下一步）：
  1. **用户消息重复**：runtime 自己补一条 `u-<runId>` user item（emit 给客户端），diy2 的 BotRuntime.say 也落一条用户消息（经 adapter item 事件转发）→ 时间线上两条「现在几点」。⇒ 要么 adapter 不转发人类 user chat item，要么 runtime 不对 diy2 adapter 造 userItem。
  2. **历史快照空**：runtime 缺省 memory store → `GET /api/agent/snapshot` 的 items 只有本次进程内的；要读 diy2 的 chat_entries 需写 `AgentStore`（load → actor.items() 映射 / append no-op 或同步）。

### u57 · 两条修复后的实测

- 修：`agent-adapter` 的 subscribe 过滤 `item.type==='chat' && author.role==='human'`（runtime 自己会造 `u-<runId>`）；`createBotRuntimeAgentStore({resolve})` → `load` = `actor.items()` 映射、`append` no-op；diy2 `createAgentService` 传上它。
- lab 58454 重测：`/project/diy?surface=shared&client=http` → 历史 3 条目（旧消息 + 过程组 + 回复）直接出现；再发 `pwd` → 只有 **1** 个「pwd」用户条目、回复 `/Users/ccc/git/diy/diy`、console 0 error。
- 又一条域差异（待补）：diy2 的 **结论项** `c-<turnId>-<botId>`（`publishConclusion` 的 chat item、无 author）与最后一条 `msg-*#1` 文本相同 → 共享 turns 分组下把两处都画出来（回复文字重复）；diy2 默认面怎么处理它待对照（可能跳过无 author 的 chat 或按 conclusion 行渲染）。

## u58 · 继续分离公共组件（未验收不合 main）

> 用户 2026-12-19：继续对接和分离出公共组件，并提供 demo 对齐；**未验收的不要合 main**。

### 第一刀 · @ 提及补全进公共 composer（feat/18-shared-mentions）

- **纯逻辑进 api 包**：`@diy-agent/agent-ui` 新增 `src/mention.ts`（`AgentMentionCandidate` + `mentionQuery / filterMentionCandidates / completeMention / moveActive / mentionNamesOf`；与 chat-core mention.ts 同一套规则），5 个单测。
- **皮肤接上**：`AgentComposerShadcn` 新增 props `mentions` / `onMentionsChange` —— 输入 `@` 弹候选菜单（颜色点 / owner 标记 / 没匹配提示），↑↓ / Enter / Tab / Esc（优先于 slash 菜单），选中把末尾 `@query` 补成 `@name `；草稿变化时回调「当前 @ 了谁」。
- **主 app 对接**：`Diy2AgentSurface` 缺省候选取 `useMentionCandidates(chatId)`，缺省回调把名字映射成 id 写进 diy2 的 `setComposerMentions(chatId, ids)` 通道（`AgentChatWorkspace` 透传）。
- **demo 对齐**：`apps/agent-demo` 传单 bot 候选 `[{id:'demo-bot', name:'演示助手', color, isOwner}]`，底栏显示「发给：…」指示器（与主 app 的 @ 对象指示同一形态）。
- **实测**：demo 5350（worktree）输入 `@` → 菜单「演示助手 owner」→ Enter → 输入框 `@演示助手 ` + 底栏「发给：演示助手」；diy2 lab 58454 `/project/diy` 共享面输入 `@` → 菜单「diy owner」→ Enter → `@diy`；两边 console 0 error。
- **下一步（u58 后续，未做）**：附件（粘贴/拖拽/缩略图行 + AgentClient 上传口）→ LiveStatusLine / loadMore / 重试按钮（turns 外壳槽位）。

### 第二刀 · 附件进公共 composer（feat/18-shared-mentions 追加提交）

- **协议 / 客户端**：`AgentAttachmentRef` 补可选 `displayName / bytes / kind`（让 diy2 的 AttachmentRef 直接结构兼容，原对象透传不搬字）；`AgentClient` 加可选 `putAttachment` / `readAttachment`（缺 = 不支持附件）；`AgentProvider.send(text, attachments?)` 把 refs 带进 `user.message`；`AgentChatSlots.composer` 的 `send` 同步加参数；`useComposer` 加 `allowEmptySubmit`（空正文 + 有附件可发）。
- **公共附件层**：`agent-ui-shadcn/src/attachments.tsx` —— `useComposerAttachments({ putAttachment?, resetKey })` / `AttachmentsRow` / `MessageAttachments`（图：url 直接显示或按需 read + 缓存；非图：文件条）、归一函数 `attachmentLabelOf / attachmentSizeOf / attachmentKindOf`。
- **公共 composer / chat**：`AgentComposerShadcn` 接 `uploadAttachment / attachmentsKey`（粘贴 / 拖拽 / 文件选择 → 缩略图行 / 上传中 / 移除 / 错误提示；加号菜单「添加附件」+ 技能；无上传口 = 禁用）；`AgentChatShadcn` 从 `useAgentContext().client` 自动取 put/read 并渲染气泡 `data.attachments`。
- **diy2 对接**：`createDiy2AgentClient` 挂 `putAttachment / readAttachment`（conversation 有才挂）+ `user.message` 附件透传 `conversation.send(text, refs)`；entity-chat 的 `useComposerAttachments` / `AttachmentsRow` 改为薄适配层（逻辑在公共包）。
- **修掉一个共享 composer 老 bug**：`ComposerEditor` 的 ChangePlugin 把内联 onChange 放进 useCallback 依赖，每次渲染都重跑初始同步 → 点加号菜单刚开就被关掉；改成 ref 存最新 onChange，初始同步只在挂载跑一次。
- **实测**：demo 5350 加号菜单「添加附件（不支持）」disabled（mock/http 无上传口）；diy2 lab 58454 `/project/diy` 共享面加号菜单「添加附件」可点 → 选 `/tmp/mxt-test.png` → 缩略图行 → 输入「看这张图」发送 → 待发行清空、气泡里 `<img src="data:image/png;base64,…">`（readAttachment 拉回），console 0 error。
- **未做（u58 剩余）**：LiveStatusLine / loadMore / 重试按钮 / 工作方式 chip / 通知/回执域槽位。

## u59 · 纠偏：默认聊天面回到 legacy（2026-12-19）

> 用户反馈：对话显示格式漂移成问题代码（对照未重启 prod 的正确格式）；查历史（`git log`）定位。

- **根因**：#1113 把聊天页默认切到了共享面（`apps/diy2/src/workbench/pages.tsx` 的 `sharedSurfaceOn()` 默认 true、`?surface=legacy` 回退）。但共享面（`AgentChatWorkspace` + `Diy2AgentSurface`）是**新写的简化渲染**，尚未补齐 legacy `ShadcnSurface` 的显示细节 → 默认页格式漂移。legacy `Surface.tsx` 本身没有被改坏（git diff 确认 #1108–#1114 未动它）。
- **修复**：`sharedSurfaceOn()` 收回 opt-in —— 默认 false（走 legacy `ShadcnSurface`），只有 `?surface=shared` 才挂共享面；`App.tsx` 的 `surface` 注释同步。lab 58454 已热更新：默认 `/project/diy` 回到「发给：bot / 模型 chip DeepSeek V4.1 Flash · gh@commandcode / 执行步骤『执行了 1 步 · 思考 2 段』展开=思考行+bash 行 / 结论复制·查看按钮 / 结束于 08:57」，console 0 error。
- **共享面还欠的 parity（补齐并验收前不切默认）**：
  1. bot 头部：名字应按 `botDisplayName`（显示 `bot` 而非 `author.name=diy`）；缺本轮实际模型 chip（`turn.modelKey` → `modelLabel`）
  2. 用户消息：缺回执「发给：bot」/ 未送达提示 / `/skill:` inline 引用
  3. 过程组：legacy 是 `TraceCollapsible`（ListTreeIcon + summary + 展开后左侧竖线里逐行 `ReasoningBlock` 思考行 / `ToolRow` 工具行：图标 + cwd:意图 + 耗时 + 失败徽标 / CompactResultCard，运行中默认展开）；共享面只是 `<details><summary>` 平铺简化 `Diy2ReasoningCard`（思考（N 字））/ `Diy2ToolCard`（JSON 大块），缺图标、单行折叠、running/failed 状态，且分组拆成两个（「思考 1 段」+「执行了 1 步 · 思考 1 段」）
  4. 结算行：缺「复制这一轮的结论正文 / 看这一轮的结论正文」按钮、`结束于 HH:MM`、工具次数与步骤口径、tone 颜色 / detail tooltip（legacy `TurnFooter` + `settleFactsOf`）
  5. 缺 LiveStatusLine（运行中状态行）/ RetryButton（失败重试）/ loadMore（truncated 提示）/ 接收人回执等

## u60 · 修复 PR 合入 main + 共享面 parity 第一刀（2026-12-19）

- **合 main**：PR #1118（@提及 + 附件 + 默认面回退 legacy 修复）squash 合入 main（`78b265007`）；本地 main 已跟到该提交。prod 未重启（guard：生产实例不动）。
- **继续 lab 开发（分支 `feat/18-shared-parity`，基于 origin/main，共享面仍 opt-in `?surface=shared`）**——过程组 parity：
  - `agent-ui/src/timeline.ts`：**空正文 chat 条目不切开过程组**（对齐 chat-core `runsOf` 的 `text.trim()==='' continue`）——修掉同一轮被拆成「思考 1 段」+「执行了 1 步 · 思考 1 段」两组的 bug；新增单测。
  - `agent-ui/src/chat.tsx`：`AgentChatSlots` 加 `processGroup` 槽（缺省仍是 `<details>`）；`renderTurns` 走槽位渲染。
  - `agent-ui-shadcn/src/process-group.tsx`（新）：`AgentProcessGroup` —— 对齐 legacy `ProcessGroup` 的 Trace 折叠行（ListTree 图标 + 摘要「执行了 N 步 · 思考 N 段」、运行中默认展开、展开体左侧竖线）；`AgentChatShadcn` 默认挂这个槽。
  - `entity-chat/src/diy2-chat-kit.tsx`：`Diy2ReasoningCard` 改成 Trace 单行（Brain 图标 + 思考正文开头一行，点开看全文）；`Diy2ToolCard` 改成 Trace 单行（SquareTerminal/Terminal/X 图标 + `cwd: 意图 耗时` / `name: target`，点开看 args/输出）；与 legacy `ReasoningBlock` / `ToolRow` 同形。
  - lab `?surface=shared` 实测：那轮不再是两组，而是单按钮「执行了 1 步 · 思考 2 段」；展开=思考行（正文开头）/ `~/git/diy/diy: 查看当前时间 17ms` / 思考行；console 0 error。默认页仍 legacy（正确格式）。
- **仍欠 parity**（下一刀）：bot 头部模型 chip + `botDisplayName`；用户回执「发给：…」/失败提示；结算行结论按钮 + 结束于 + 步数口径；LiveStatusLine / 重试 / loadMore；过程组 compact 卡。

## u61 · 方法论纠正（2026-12-19 用户指出）

> 用户：共享页面是**摘抄**出来的、没有通过**重构提取**，所以差异很大 / 漏了啥也查不出；方法论错了。

**认账**：`agent-ui-shadcn` 的共享聊天渲染（AgentChatShadcn / AgentChat / timeline / diy2-chat-kit / 过程组 / 结算行…）是照着 legacy `ShadcnSurface` **另写的一份简化版**，不是把原实现抽出来。两份实现并存 → 永远在追 parity，且差距无法自动发现（靠眼睛和实测碰）。**不要再做「逐项补差」**。

**改成「重构提取 → 单一实现」**：
1. 把 legacy `pkgs.ts/ui/entity-chat/src/surfaces/shadcn/Surface.tsx` 的实际渲染子树（`EntryView` / `ProcessGroup` / `ReasoningBlock` / `ToolRow` / `RunsView` / `TurnFooter` / `MessageAttachments` / `Composer` / `MessageList`…）**整块搬进共享包**（`@diy-agent/agent-ui-shadcn` 的 chat 视图层），原样保留代码与行为。
2. 共享视图只吃一份 **视图模型**（`TimelineEntry` 等价物）+ 注入的回调/数据端口（readAttachment / ask / 定位 / 重试 / 模型目录 / bot 显示名）。legacy `ShadcnSurface` 与共享面 `Diy2AgentSurface` 都走这份视图——`ShadcnSurface` 变薄壳（只提供 diy2 数据适配），共享面提供 Agent* 数据适配（agent-source）。**同一页面同一份代码**，不存在「摘抄漂移」。
3. 验收工具：同一条会话分别走 legacy 与共享适配 → 渲染文本/结构 diff（Playwright / SSR markup）必须为空或只剩数据差异，作为回归判据。
4. 过渡期的 `?surface=shared` 实验分支（PR #1120 的摘抄补差）**不再投入**；默认页继续 legacy。
