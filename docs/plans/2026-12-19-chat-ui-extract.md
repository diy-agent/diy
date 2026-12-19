# 从当前 UI 重构提取共享聊天组件（批 19：u62 清单 + 对照基线）

> 状态：草稿（分支 `feat/19-shared-extract`，基于 origin/main `540c2c769`）
> 用户 2026-12-19 定调：**从当前 UI 重新提取组件，是重构，不是重写两套**。单一实现：legacy `ShadcnSurface`
> 与共享面 / demo 只留各自的数据适配层，共用同一份渲染代码；每次交付给 lab + demo 地址对比验证。
> 不再做「另写简化版 + 逐项补差」（批 18 的摘抄路线已作废，PR #1120 已关闭）。

## 1. 盘点：当前聊天页渲染树（legacy `entity-chat/surfaces/shadcn/Surface.tsx`，2233 行）

| 渲染单元 | 位置 | 作用 | 依赖的数据 / 回调端口 | 目标归属 |
|---|---|---|---|---|
| `fenceActionSender` | 164 | 围栏 A2UI 按钮 → 发回人消息 | `chatId` + `actions` | 端口回调 `onFenceAction` |
| `Time` / `formatClock` / `formatAtAbsolute` | 177 / model.ts | 时间显示 | 纯函数 | 共享纯工具 |
| `inputOf` / `outputOf` / `intentOf` / `shortPath` / `offloadedOf` / `stringify` | 191–311 | 工具行入参/输出/意图/tooltip 文本 | 纯函数 + `parseBashHead` / `jobOf` 等 chat-core 纯函数 | 共享纯工具（`chat-view/format`） |
| `ProcessGroup` | 328 | 过程折叠组（Trace 折叠 + 图标 + 摘要 + 左侧竖线） | `runs` + `live` + `chatId` + 子件 `ReasoningBlock/ToolRow/CompactResultCard` | 共享组件（ports 给子件与 fenceAction） |
| `ReasoningBlock` | 413 | 思考单行（图标+正文开头，点开全文）；截断时 `GET /api/reasoning` | `loadReasoning?(botId, turn)` 端口 | 共享组件 + 端口 |
| `ToolText` | 474 | 长正文预览 + 就地展开 + 按需 `load()` | 端口 `loadToolOutput(callId)` | 共享组件 + 端口 |
| `ToolRow` | 536 | 工具行（图标 + `cwd: 意图 耗时`/`name: target` + 失败徽标；展开 args/输出/附件/JobCard） | `jobOf/parseBashHead/factOf/humanizeToolError`、`readAttachment`、`loadToolOutput`、`JobCard` | 共享组件 + 端口 |
| `ErrorBox` / `ErrorCard` | 702 | 错误卡 + 重试按钮 | `ErrorCard`（已在 shared skeleton 有）+ retry 回调 | 共享（组件参数化） |
| `RunsView` | 710 | 一条 assistant 内的块切分（`displayOf`） | `runsOf/displayOf/plainTextOf`（surfaces/shared.ts）+ 子件 | 共享组件（`displayOf` 纯函数一起移） |
| `RawItemsContext` / `SystemNotice` / `SystemLine` / `summaryOf` | 781–870 | 系统卡（源代码可展开）/ 系统分隔行 | `rawItemById`、`sourceLabelOf`、`ORIGIN_LABEL` | 共享组件 + ports |
| `EntryView` | 873 | 一条时间线条目：notice / system / error / typing / user / assistant（头像、名字 `botDisplayName`、模型 chip `modelLabel`、续段、结算行、stopNote） | `shell.bots`、`providers`（模型标签）、`botDisplayName`、`modelLabel`、`TurnFooter`、`RunsView`、`MessageAttachments`、`UserMessageText`、`CopyButton`、`BotAvatar`、`ScopeBadge` | 共享组件 + ports（模型标签、bot 显示名、结论/复制按钮） |
| `MessageList` | 1095 | 消息列表（last-user 锚点、外部 locate、retryTexts、OriginTag） | `entries`、`chatId`、`onStopBot`、`locate`、`takeLocate`、`OriginTag` | 共享组件 + ports |
| `ThreadViewport` | 1193 | 滚动视口（MessageScroller + 空态 + olderHint + ask 定位） | `entries`、`olderHint`、`registerAskJumper` | 共享组件 + ports |
| `fuzzyMatch` / `SkillDetailCard` / `MentionMenu` | 1254–1300 | slash 技能候选与详情、@ 候选浮层 | skills 数据、mentions 数据 | 共享组件（部分已在 agent-ui-shadcn，但须合并为单一实现） |
| `Composer` | 1359 | 输入框（draft、workMode、skills、mentions、附件、粘贴/拖拽、菜单、发送/停止、above/extras） | `useDraft`、`loadWorkMode`、`useSkills`、`useMentionCandidates`、`useComposerAttachments`、`setComposerMentions`、`applyWorkMode`、`acceptsImages`、`conversation.send/stop/cancel` | 共享组件 + ports（draft/key、skills、mentions、workMode、vision 判据） |
| `PlusMenu` | 1857 | 加号菜单（附件 / 技能列表 + 过滤 + 详情卡） | `skills`、`attachDisabled`、`onAttach`、`onInsert` | 共享组件 |
| `ShadcnSurface` | 2000 | 壳：订阅 ConversationStore、`buildTimeline`、view 切换（chat / trace / next）、queued 行、ErrorBar、ChatStatusBar、LiveStatusLine、loadMore | `conversationOf`、`useStore`、`useQueuedOf`、`state`、`buildTimeline`、`TraceLedger`、`NextRequestView`、`ChatStatusBar`、`LiveStatusLine` | legacy 适配层保留；通用壳组件进共享 |

**配套模块（legacy 专属，提取时一起搬 / 参数化）**

- `surfaces/shared.ts`（210 行）：`runsOf` / `displayOf` / `plainTextOf` / `toolTargetOf` / `intentFromArgs` / `toolTargetFromArgs`（纯函数，全部要搬）
- `components/` 里聊天渲染件：`AskCard`、`JobCard`、`CompactCard`（共享版已有一份 → 需合并为一份）、`ErrorCard`、`Markdown`、`TurnFooter`、`RetryButton`、`LiveStatusLine`、`ChatStatusBar`、`ErrorBar`、`MessageAttachments`、`AttachmentsRow`、`SkillCitation`、`CopyButton`、`BotAvatar`、`AuthorName`、`ScopeBadge`、`OriginTag`、`ChatStatusChips`、`TraceLedger`、`NextRequestView`
- 域 helpers / hooks：`models.ts`（`modelLabel/acceptsImages`）、`model.ts`（`formatClock/formatAtAbsolute`）、`workModes.ts`、`drafts.ts`、`mentions.tsx`、`composerMentions.ts`、`skills.ts`、`loopCommands.ts`、`originLocate.ts`、`askJump.ts`、`links.ts`、`address.ts`、`store.tsx`（`conversationOf/useStore/useBots/useProviders/useBotProfiles/useChats/useQueuedOf/useVisionModelKey/actions`）、`surfaces/shared.ts`

## 2. 目标分层（单一实现）

```
shared view layer（agent-ui-shadcn / chat-view，唯一实现）
  EntryView / ProcessGroup / ReasoningBlock / ToolRow / RunsView / TurnFooter /
  MessageList / ThreadViewport / Composer / PlusMenu / MentionMenu / 纯 format 工具与 displayOf
  ↑ 只吃：ChatViewEntry[]（视图模型）+ ChatViewPorts（数据 / 回调 / 域子件）
  ├─ legacy 适配层（entity-chat/surfaces/shadcn/Surface.tsx 变薄壳）：
  │    conversationOf + buildTimeline → ChatViewEntry[]；域子件 = diy2 AskCard/JobCard/…
  ├─ 共享面适配层（entity-chat/agent-surface.tsx + agent-source）：AgentSnapshot → 同一 ChatViewEntry[]
  └─ demo 适配层（apps/agent-demo）：AgentSnapshot → 同一 ChatViewEntry[]（最小 ports）
```

**端口（待 u63 定稿，先列所需类别）**

1. 文案/格式化：`botDisplayName(author)`、`modelLabel(modelKey)`、`formatClock/formatAtAbsolute`、`sourceLabelOf`
2. 数据读取：`loadReasoning(botId, turn)`（截断思考全文）、`loadToolOutput(callId)`（外置输出全文）、`readAttachment(ref)`、`rawItemById`（系统卡源代码）
3. 交互：`onStopBot`、`retryRound`、`loadMore`、`reload`、`onFenceAction`、`onOpenLink`、`takeLocate / onLocate`、`registerAskJumper`
4. 域子件（组件槽）：`AskCard`、`JobCard`、`CompactCard`、`ErrorCard`、`ChatStatusBar`、`LiveStatusLine`、`TraceLedger`、`NextRequestView`
5. Composer 域能力：`skills`、`mentionCandidates`、`workMode`（load/save/apply）、`draft`（draft store 接口）、`attachments`、`vision 判据`、`send/stop/cancel`

## 3. 分阶段提取（每阶段都做 lab + demo 对照）

- **P1（u62）**：本清单 + 同状态对照基线（见 §4）。
- **P2（u63-a）**：搬纯函数与视图模型：`displayOf/runsOf/plainTextOf/toolTargetOf/intentFromArgs/format helpers` 进共享；定义 `ChatViewEntry` + `ChatViewPorts`；legacy 改 import 共享纯函数（行为零变化）。
- **P3（u63-b）**：搬 `ProcessGroup / ReasoningBlock / ToolText / ToolRow / RunsView / SystemNotice / SystemLine / EntryView / MessageList / ThreadViewport` 进共享；legacy 用 ports 适配；Playwright 对照 legacy 前后零变化。
- **P4（u63-c）**：搬 `Composer / PlusMenu / MentionMenu` 与聊天域组件；合并到 agent-ui-shadcn 现有 composer（去掉重复实现，而不是保留两份）。
- **P5（u64）**：共享面 + demo 适配 `ChatViewEntry`/端口，挂同一组件；删掉摘抄版渲染（`AgentChatShadcn` 简化渲染 / `diy2-chat-kit` 重写件）；lab + demo 对照报告。

## 4. 同状态对照基线（2026-12-19 实测，main `540c2c769`，lab 58454）

同一 `proj:diy` 会话，`/project/diy`（legacy） vs `/project/diy?surface=shared` 的 `[role=tabpanel].innerText` diff 摘要：

| 项 | legacy（正确） | shared（摘抄版现状，缺） |
|---|---|---|
| 用户回执 | `发给：bot` | 没有 |
| bot 名 | `bot`（`botDisplayName`） | `diy`（author.name） |
| 模型 chip | `DeepSeek V4.1 Flash · gh@commandcode` | 没有 |
| 过程组 | 单按钮 `执行了 1 步 · 思考 2 段`（展开=思考行/工具行/思考行） | 拆成 `思考 1 段` + `执行了 1 步 · 思考 1 段`，且缺思考行/工具行样式 |
| 结算行 | 有结论复制/查看按钮、`· 2 步 · 1 次工具`、`· 结束于 HH:MM`、耗时 4s | 仅 `完成 · 4.6s · tokens · cost · 1 步`，缺按钮/结束于/工具次数 |
| 耗时精度 | `4s`（整秒） | `4.6s` |
| 工作方式 chip | `普通对话` | 没有 |
| 其它 | typed 占位、LiveStatusLine、错误条… | 待 P3 逐块对齐 |

复现命令（lab 起在 58454）：

```bash
playwright-cli open http://localhost:58454/project/diy
playwright-cli eval "document.querySelector('[role=tabpanel]').innerText" --raw > /tmp/legacy.txt
playwright-cli goto "http://localhost:58454/project/diy?surface=shared"
playwright-cli eval "document.querySelector('[role=tabpanel]').innerText" --raw > /tmp/shared.txt
diff -u /tmp/legacy.txt /tmp/shared.txt
```

**硬判据（P2 起）**：同一状态渲染文本 diff 为空（数据只允许时间/耗时等非确定性差异归一化）；提取后的共享面必须与 legacy 逐项一致，不再以「眼睛看差多少」验收。

## 5. u63-a · 重构提取第一刀（2026-12-19，分支 feat/19-shared-extract）

按清单把**纯函数 + 过程渲染件**从 legacy `Surface.tsx` 原样搬进共享 `agent-ui-shadcn/src/chat-view/`（单一实现，legacy 改为 import 它，不留两份）：

- **纯函数搬移**（删原实现）：`surfaces/shared.ts` → `chat-view/shared.ts`（runsOf / displayOf / plainTextOf / toolTargetOf / intentFromArgs / toolTargetFromArgs）；`lib/yaml.ts` → `chat-view/yaml.ts`（entity-chat 的 `lib/yaml.ts` 变薄转发）；Surface 的 `inputOf / outputOf / intentOf / shortPath / offloadedOf / stringify / TOOL_STATUS` → `chat-view/format.tsx`；`Time` 复用 bot-avatar 已有的 `ChatTime` 口径。
- **渲染件搬移**（ports 注入）：`chat-view/ports.tsx` 定义 `ChatViewPorts`（loadReasoning / loadToolOutput / readAttachment / fenceAction / Markdown / MessageAttachments / JobCard / CompactResultCard）+ `ChatViewProvider`；`chat-view/process.tsx` 搬 `ProcessGroup / ReasoningBlock / ToolText / ToolRow`（代码原样，域 IO 与域组件改从 ports 取）。
- **legacy 适配**：`Surface.tsx` 删除原实现并 import 共享件；`MessageList` 用 `ChatViewProvider` 注入 diy2 端口（`/api/reasoning`、`/api/tool-output`、`conversation.readAttachment`、fenceAction、Markdown/MessageAttachments/JobCard/CompactResultCard）；`TraceLedger` / `displayRuns.test` import 改共享出口。
- **验证**：`./sha.sh check all` exit 0；entity-chat 全量 446 tests 绿（含 displayRuns/yaml）；agent-ui-shadcn 35 绿；lab 58454 默认 `/project/diy` 提取前后 innerText diff = 0 行，展开过程组（思考行 / bash 行）与 console 0 error 正常；demo 5350 重建通过。
- **下一步（u63-b）**：搬 `EntryView / RunsView / MessageList / ThreadViewport / SystemNotice / SystemLine / ErrorBox / TurnFooter` 等更大的渲染树；共享面 / demo 适配 ports 后接同一组件（u64）。

## 6. u63-b · 重构提取第二刀（2026-12-19）

把大件渲染树继续从 legacy `Surface.tsx` 原样搬进 `agent-ui-shadcn/src/chat-view/`：

- `ports.tsx`：`ChatViewPorts` 扩到覆盖整棵消息树 —— `modelLabel / authorName / originLabel / takeLocate / registerAskJumper / flashAskCard` 回调 + `ErrorCard / AskCard / UserMessageText / BotAvatar / ScopeBadge / OriginTag / TurnFooter / RetryButton` 组件槽。
- `entry.tsx`（新）：搬 `ErrorBox / RunsView / RawItemsContext / SystemNotice / summaryOf / SystemLine / EntryView`（代码原样；域组件/文案走 ports；`CompactRequestCard/CompactResultCard` 直接用共享卡）。
- `message-list.tsx`（新）：搬 `MessageList / ThreadViewport`（锚点 / retryTexts / locate / ask 跳转注册 / olderHint 全原样）。
- `turn-footer.tsx`（新）：搬 `TurnFooter`（结算行 + 结论复制/查看）；entity-chat `components/TurnFooter.tsx` 变薄 wrapper（注入 legacy RetryButton，保留测试直接渲染）。
- `Surface.tsx`：删这一整段原实现（-600 行），只留 `ShadcnSurface` 壳 + `Composer/PlusMenu/MentionMenu` + `fenceActionSender`/`ChatViewMarkdown`；壳里建 `chatViewPorts`（providers/bots/conversation/fetch 端点/组件槽）并用 `<ChatViewProvider>` 包住消息区。
- **验证**：`./sha.sh check all` exit 0（ui-token 两处 legacy 同款任意值带 `ui-token-ok` 注释）；entity-chat 全量 446 tests 绿、agent-ui-shadcn 35 绿；lab 58454 默认 `/project/diy` 提取前后 innerText diff = **0 行**，展开过程组/思考行/结论按钮正常，console 0 error；demo 5350 重建通过 200。
- **剩余（u63-c / u64）**：`Composer / PlusMenu / MentionMenu` 还没搬（仍留在 Surface）；共享面 (`Diy2AgentSurface`) 与 demo 还没接 chat-view 的 ports；搬完后删摘抄版渲染。

## 7. u63-c · 重构提取第三刀（2026-12-19）

把 **Composer 组**从 legacy `Surface.tsx` 原样搬进 `agent-ui-shadcn/src/chat-view/`：

- `composer.tsx`（新）：`ChatViewComposer / PlusMenu / MentionMenu / SkillDetailCard / fuzzyMatch / skillCommand`（代码原样；数据与动作用 props 注入：draft / skills / mentionCandidates / attachments / noVision / placeholder / send / cancel / reportMentions）；`ChatComposerAttachments` 端口类型（AttachmentRef）。
- `work-modes.ts`（从 entity-chat 搬 workModes：WorkModeState/applyWorkMode/loadWorkMode/saveWorkMode）；`loop-commands.ts`（loopSlashItems 搬）；`work-mode-chip.tsx`（WorkModeChip 搬，ChatSkill 类型）；entity-chat 对应文件变薄转发；`skillCommand` 移到共享、entity-chat/skills re-export；`shared.ts` 增 `ChatSkill`。
- legacy `Surface.tsx`：删整块 Composer 组（fuzzyMatch/SkillDetailCard/MentionMenu/Composer/PlusMenu，-745 行），只剩 `fenceActionSender` + `ChatViewMarkdown` + `ShadcnSurface` 壳；壳里调 `useDraft/useSkills/useMentionCandidates/useComposerAttachments/useChats/useVisionModelKey/useBotProfiles` 建 props 喂 `ChatViewComposer`，并保留 `chatViewPorts`。
- **验证**：`./sha.sh check all` exit 0（ui-token 通过）；entity-chat 446 tests 绿、agent-ui-shadcn 35 绿；lab 58454 默认 `/project/diy` 提取前后 innerText diff = 0 行；输入框 `/` slash 候选、`@` 候选、加号菜单（添加附件/使用技能/工作流）正常；发「收到请回 ok」→ 执行中（停止生成 + LiveStatusLine）→ 回复「ok」+ 结算行「完成 · 6s · 20.6k tokens · $0.0031 · 1 步 · 结束于 14:41」，console 0 error；demo 5350 重建 200。
- **剩余（u63 收口 → u64）**：`ShadcnSurface` 壳里通用部分（ErrorBar/queued 行/ChatStatusBar/LiveStatusLine/views 切面/loadMore）仍留在 legacy；共享面与 demo 还没接 chat-view（下一个：u64）。

## 8. u64 · 共享面 + demo 接同一份 chat-view（2026-12-19）

把 `chat-view` 的渲染树真正接到共享面与 demo，并删掉摘抄路线的重写件：

- **共享壳 `chat-view/surface.tsx`（新）**：`ChatViewSurface` —— 从 legacy `ShadcnSurface` 提取的整块装配（MessageScroller / ThreadViewport / 排队行 / 状态条 / `ChatViewComposer`，错误条 `top`、分支内容 `content`、`olderHint`、`rawItems` 经 props 注入）；`ChatViewPorts` 增 `LiveStatusLine`。`workspace.tsx` 增 `chat?: ReactNode` 槽位（缺省仍是 AgentChatShadcn）。
- **diy2 单一适配 `entity-chat/src/diy2-chat-view.tsx`（新）**：唯一 diy2 数据/端口/输入区装配（ConversationState → buildTimeline、ChatViewPorts 全套 diy2 组件、composer 契约）；`Diy2ChatView` = `ChatViewProvider + ChatViewSurface`。legacy `Surface.tsx` 变薄壳（`ShadcnSurface` 直接调 `Diy2ChatView`，-414 行）；共享面 `Diy2AgentSurface` = `AgentChatWorkspace chat={<Diy2ChatView/>}`（同一份渲染 + 壳的顶栏/视图/侧栏）。删除 `diy2-chat-kit.tsx`（摘抄槽位）与 `?client=http` 旧路径（共享面改直接读 diy2 store）。
- **demo 数据适配 `chat-view/agent-timeline.ts`（新）+ `chat-view/markdown.tsx`（新）**：`agentSnapshotToTimeline(snapshot)` 把 AgentSnapshot/AgentItem 转成 chat-core `TimelineEntry[]`（人消息、同轮同作者 assistant、无作者 notice/error、ask→AskRequest+at、tool 的 input/output→args/result/state）；`ChatViewMarkdown` 是通用 Markdown 端口（prose + `registerFenceRenderer` 围栏）。`apps/agent-demo/src/main.tsx` 改为 `AgentProvider` + `AgentChatWorkspace chat={<ChatViewProvider ports={最小ports}><ChatViewSurface .../></ChatViewProvider>}`（不再用 AgentChatShadcn 简化渲染）；草稿 `clearIfMatches` 与 legacy 同口径（trim 比较，修发送后输入框不清）。
- **验证**：
  - `./sha.sh check all` exit 0；agent-ui-shadcn 40 tests 绿（新增 chat-view-surface 5）、entity-chat 442 tests 绿；demo build 通过。
  - Playwright lab 58454：`/project/diy`（legacy）vs `/project/diy?surface=shared`（共享面）`innerText` **完全一致**（992 字，diff 0 行），两边 console 0 error。
  - Playwright demo 5350：首屏 0 error；发「echo 你好」→ 用户消息 +「执行了 1 步 · 思考 1 段」过程组 + 回复「你好」，发送后草稿清空，console 0 error。
- **对照地址**：lab http://127.0.0.1:58454/project/diy （legacy） / http://127.0.0.1:58454/project/diy?surface=shared （共享面，均是 diy2 lab 数据根 dev 服务）；demo http://127.0.0.1:5350/ 。
- **剩余**：默认面仍 legacy（u59 口径：验收后再谈切默认）；`AgentChatShadcn` 仍被迁移页（MigrationScreen）使用，不在共享面/demo 路径上；共享面在 `bar=self` 传 views 时的「执行」tab 仍用 Diy2TraceView（与 legacy TraceLedger 同源）。

### 补修 u65（2026-12-19）：共享面长历史把输入框挤出窗口

- 原因：`AgentChatWorkspace` 的 `chat` 槽位包在 block 容器（`min-h-0 flex-1 overflow-hidden`）里，
  而 `ChatViewSurface` 根是 `flex min-h-0 flex-1 flex-col` —— `flex-1` 在 block 父级下不生效，
  长历史把整块撑到内容高度（实测编辑器 top≈169753px、视口 800），又被外层 overflow-hidden 裁掉。
- 修：槽位容器改成 flex（`flex min-h-0 flex-1 flex-col overflow-hidden`），消息区内部滚动、输入框固定可见。
- 复测（Playwright，lab 58454 `/project/diy?surface=shared`，1280×800）：编辑器 top=711/bottom=751 在视口内；
  `[role=log]` scrollHeight 1819 / clientHeight 643 可内部滚动；输入框可正常键入；legacy `/project/diy` 与 shared innerText 仍完全一致（992 字）、console 0 error；新增 SSR 回归断言（workspace chat 槽位 class）。
