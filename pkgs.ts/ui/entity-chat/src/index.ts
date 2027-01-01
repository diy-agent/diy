// @diy-agent/entity-chat —— 实体即对话的 UI 包（项目/任务/bot）
//
// 导出面就两样，其余（store / model / models 的内部）实验期不对外：
//   1. 页面组件 —— 直接挂；
//   2. 导航 —— 「去某个位置」是视图与插件唯一需要的能力，所以单独给 `navigate` +
//      `NavAddress`，而不是把整个 `actions`（改名、删房、压上下文…）露出去。
//      （侧栏插槽 `registerNavSource` 2026-12-21 已删：零外部贡献者。）
//
// 位置相关的纯函数也一并导出：`<a href={formatAddress(...)}>` 要能自己拼地址，
// 否则调用方只能猜格式，格式一变就全错。

export { App as EntityChatApp } from './App';
export type { Bot, Item, Chat } from './model';
export { chatTitle, statusInkOf, taskNumberOf, taskStatusOf, closedWorksOf, formatClosedAgo, formatAtAbsolute, formatWorkActivity } from './model';
export type { ModelInfo, ModelKey, ModelSetup, Provider } from './models';

// ── 导航 ──────────────────────────────────────────────────────
export { conversationOf, navigate, openEntity, setWorkApprovalMode, setWorkFlow, useStore, actions, openWork, openLinkedChat, useWorks, isCurrentChat } from './store';
/** 房间事件订阅：账本 / 租约变更（ledger.changed / worker.changed）与重连 ready → 调 onChange 重拉 */
export { useLedgerChange } from './useLedgerChange';
export { useAlerts } from './store';
export { jumpToAsk } from './askJump';
export { useComposerMentions } from './composerMentions';

// dev / 测试用：把传输换成内存实现（`chat-core` 的 MockChatClient）。
// 生产路径永远不调 —— 入口在 apps/diy 的 `?mock=1` 后面。
export { diy, setDiyClient } from './store';
export {
    addressOf,
    canonicalEntityAddress,
    ENTITY_PAGES,
    entityAddressOf,
    formatAddress,
    knownPage,
    parseAddress,
    registerPage,
    chatAddressOf,
    chatOfEntityAddress,
    sameAddress,
    resolveLegacyWorkAddress,
} from './address';
export type { NavAddress } from './address';

// ── 通用 agent 协议适配（批 18 / u56）─────────────────────────
export {
    createDiyAgentClient,
    diffAgentEvents,
    domainStateOf,
    toAgentAskAnswer,
    toAgentAskItems,
    toAgentAskRequest,
    toAgentItem,
    toAgentSnapshot,
    toDiyAskAnswer,
} from './agent-source';
export type { DiyAgentDeps } from './agent-source';
export { DiyAgentSurface } from './agent-surface';
export type { DiyAgentSurfaceProps } from './agent-surface';
export { DiyChatView } from './diy-chat-view';

// ── 宿主装配用的部件 ──────────────────────────────────────
//
// 工作台把「外壳」拆给各个区域：左边是侧栏、详情区是任务面板、center 只留对话。
// 这些部件自己不知道被装在哪里 —— 宽度 / 收起由外层 area 决定（`widthMode="fill"`），
// 弹窗由宿主挂一次 `useChatDialogs()`（整页 App 与工作台共用同一套状态）。
export { Modal } from './components/Dialogs';
// 三段式模型选择器（provider → account → model）：角色的「模型」字段复用它，
// 空串 = 跟随房间 / 全局默认 —— 不让使用方自己再写一份 key 拼法
export { ModelPicker } from './components/ModelPicker';
// WorkItem 优先级（P0 最高）：徽章 + 选择器（2026-12-30 Work #278）—— 目标页 / 左栏 / 详情对话框共用
export { PriorityBadge, PrioritySelect, WORK_ITEM_PRIORITIES } from './components/WorkItemPriority';
// 三处同构的模型选择：默认模型配置 / bot 配置 / 聊天页配置共用这一份表格与胶囊
export { ModelSelectPanel, ModelSelectButton } from './components/ModelSelectPanel';
// 推理强度：档位来自模型（models.dev reasoning_options），缺省占位符对齐 dsh
export { EffortButtons, useEffortOptions } from './components/EffortButtons';
// 模型窗口 / 收图这两件「参数事实」也放出来：宿主（工作流配置抽屉）要按 bot 列参数，
// 不该自己再写一份 catalog 读法。
export { acceptsImages, contextWindowLabel, contextWindowOf, modelLabel, modelOfKey } from './models';
export { Sidebar, nextNavMode, type NavMode } from './components/Sidebar';
// 对话区那一条的房间菜单：宿主可以把它摆进自己的区域标题栏
// （工作台就是这么做的，`bar="host"` 时对话区不再自己画那一行）。
export { ChatMenu, chatMenuItems } from './components/ConversationBar';
export { MenuButton, type MenuItem } from './components/Menu';
export { ComposerBar, ComposerBarForChat } from './components/ComposerBar';
export { CostAlertBanner } from './components/CostAlertBanner';
export { TraceLedger } from './components/TraceLedger';
export { TraceTree } from './components/TraceTree';
// 工作流页要嵌一段「这个 chat 的对话」：直接复用同一份 shadcn 面，不另写一套消息流
export { ShadcnSurface } from './surfaces/shadcn/Surface';
export { DEFAULT_CONVERSATION_VIEW, type ConversationView } from './view';
// 左栏 bot 列表（2026-12-04）：头像与模型 chip 都复用会话面那一份，
// readonly 是**能力参数**（只显示、不给改），不是在只读处另画一枚。
export { BotAvatar } from './components/BotAvatar';
// 上下文 window 半圆环（所有 bot 头像共用）：hook + 组件
export {
    ContextWindowArc,
    fmtWindowTokens,
    useSessionWindowRatio,
    windowRatioTitleOf,
    type SessionWindowInfo,
} from './contextWindow';
// bot 状态口径（唯一一处）：主状态推导 + 状态色 + 动效（蜂窝 / 工作视图 bot 卡片 / 字形共用）
export {
    BOT_STATE_DASHED,
    BOT_STATE_DASHED_RING,
    BOT_STATE_DOT,
    BOT_STATE_RING,
    botStateMotionClass,
    botStatePings,
    botTagsOf,
    botVisualStateOf,
    type BotState,
    type BotStateFacts,
    type BotTag,
} from './botState';
// Work 状态 × 评审态的读 / 显示口径（唯一一处；导航蜂窝 / 工作卡共用）：事实 → 多标签（+ 视觉选色）
export {
    WORK_REVIEW_STATE_LABEL,
    WORK_REVIEW_STATE_TONE,
    WORK_TAG_LABEL,
    WORK_TAG_PRIORITY,
    WORK_TAG_TONE,
    sortWorkTags,
    workFactsOf,
    workIntentOf,
    workItemsAwaitingAccept,
    workReviewStateOf,
    workStartedOf,
    workTagsOf,
    workVisualStateOf,
    type WorkStartedFacts,
    type WorkStateFacts,
    type WorkTag,
} from './workState';
// bot 状态图标（无容器形状，与导航栏 StatusGlyph 同一口径）——工作视图的子 bot 卡片用
export { BotStatusGlyph } from './components/ChatName';
// 缓存剩余时间 chip 的判据（纯函数）—— bot 卡片也要显示缓存
export { cacheChipViewOf, type CacheChipView } from './cacheChip';
// opencode-go 套餐限额（三色 Meter）+ 发送前提示（#240 调研 §6.3）
export { ChatGoUsageMeter, GoLimitNotice, GoUsageMeter } from './components/GoUsageMeter';
// markdown 渲染（react-markdown + gfm，行内 code / 表格 / 代码块高亮都在里面）：
// 工作流页的「WorkItem」是 md 正文（用户 2026-12-08 第 4 条），它要的是**同一份**渲染，
// 不是宿主再写一遍 —— 两处各一份，代码块高亮 / 链接 target / 排版刻度迟早各走一路。
export { Markdown } from './components/Markdown';
// 作业卡片：两个 surface 共用（判据在 chat-core 的 `jobOf`）。导出是为了让
// 选择型实验台能直接拿真组件摆样子 —— 别在 demo 里另画一份。
export { JobCard } from './components/JobCard';
export { CompactRequestCard, CompactResultCard } from './components/CompactCard';
export { ListRow, LIST_ROW_BASE, LIST_ROW_META, LIST_ROW_TITLE } from './components/ListRow';
export { WorkItemBoardView } from './components/WorkItemBoardView';
export { WorkItemSourceToggle } from './components/WorkItemSourceToggle';
export { CodePane } from './components/CodePane';
export { humanizeTimestamps, toYamlDisplay, toYamlText } from './lib/yaml';
export { setLocator, locateWorkItem, locateWork } from './workItemLocate';
// 标题栏右端的两颗活动图标（会话 N / 作业 M）：壳只负责把它们摆进 tools，
// 数字由组件自己订阅（全实例活动流）—— 宿主不会为「有人开跑」重渲一遍。
export { ActiveJobsGlyph, ActiveSessionsGlyph } from './components/ActiveGlyphs';
// 标题栏那颗「状态」：每个席位现在什么状态（在跑 / 等你回答 / 上一轮出错 / 空闲）。
// 与「Bot N」**各答一件事**：那颗数谁在动，这颗说该推谁一把（用户 2026-11-28 裁）。
// 「所有房间」四类状态总表（一行一个房间，与标题栏四颗同构）—— 页内容，不是 Sheet
export { ChatStatusBoard } from './components/ChatStatusTable';
// 标题栏那四颗「符号 + 数字」：按 **chat** 计数（chat 有 URL，点开能导航过去）
export { ChatStatusChips } from './components/ChatStatusChips';
// 状态图标「在跑」动效偏好（标题栏与左侧导航共用一份；Theme 面板里调）
export {
    STATUS_MOTIONS,
    StatusMotionMark,
    setStatusMotion,
    useStatusMotion,
    type StatusMotion,
} from './statusMotion';
export { chatsOfStatus, useChatStatusCounts, type ChatStatusCounts, type ChatStatusKind } from './store';
export { needsYou, outcomeTextOf, sortRows, STATE_TEXT, useBotRows } from './bots';
// 后台任务面板（u67）：标题栏那颗是唯一入口（原输入框底栏 chip 已合并进来，
// 面板里按当前会话 / 全部会话过滤）——「结局无人接」发生在房间被删之后，没有会话面也能开。
export { JobsPanel } from './components/JobsChip';
// 判据也放出来：工作流页的「每席位一行」要自己按 bot 收窄作业（`origin.taskUri` 的
// `<房间>#<bot>`），那份切分只该有一处实现 —— 各页各写一遍必然漂。
export { belongsToBot, belongsToChat, jobSourceOf, type JobSource } from './components/JobsChip';
export { DialogsProvider, useChatDialogs, useChatDialogsContext } from './useChatDialogs';
export type { Dialogs } from './useChatDialogs';

// ── 宿主装配用的只读钩子 ──────────────────────────────────────
//
// 为什么必须放出来：宿主要自己画「有哪些房间 / 现在在看哪个 / 连上了没有」这类**导航**
// （workbench-dock 的左栏、页实例身份都从这里取），而这些状态只活在 store 里 ——
// 不导出，宿主就只能猜或者重连一次 API。
//
// 只给**读**：`actions`（改名 / 删房 / 压上下文 / 换模型）仍然不露 —— 写路径要一条一条
// 设计语义（谁审、失败了怎么回滚），不适合顺手放出来当便利 API。
/**
 * 模型配置的写面（配置页专用）—— 与 `actions` 分开的**唯一**例外，理由见 `modelConfig.ts`：
 * 模型配置是这一轮的核心能力（没配置就发不出去），它需要一个写入口；别的写路径仍然不放。
 */
export { modelConfig } from './modelConfig';
/**
 * dev 专用的故障注入面板（**只在 dev 渲染**）。
 *
 * 为什么从 entity-chat 出而不从 diy 出：它说的话是「模型请求怎么坏」，与 chat 是同一层关注；
 * 而 diy 那边只负责决定「要不要把这一页显示出来」（`import.meta.env.DEV`）。
 * 生产实例上 `diy.dev.*` 根本没绑 —— 两个面是同一件事。
 */
export { ChaosPanel } from './components/ChaosPanel';
export { ChaosDock } from './components/ChaosDock';
export {
    devChaos,
    isLocalChaosLine,
    chaosViewLabel,
    chaosCategoriesOf,
    chaosCategoryLabelOf,
    filterChaosPresets,
    type ChaosApplyResult,
    type ChaosLocalSource,
    type ChaosPreset,
    type ChaosState,
} from './devChaos';

/** 系统维护任务一行（设置页「维护任务」用） */
export type { MaintenanceTaskRow } from '@diy-agent/chat-transport-rpc';

/**
 * 机器人配置的写面（设置页「机器人」那一段专用）—— 与 `modelConfig` 同一个理由：
 * 成员是**从配置表派生**的，改配置 = 该类型所有房间同时变，它也需要一个写入口。
 */
export type {
    ModelConfigAccount,
    ModelConfigModel,
    ModelConfigProvider,
    ModelConfigSnapshot,
    ModelConfigSourceProvider,
    ModelConfigSourceView,
    ProviderPatchInput,
} from './modelConfig';

export {
    bootstrapStore,
    jumpToFirstRunningChat,
    chatOf,
    shellSnapshot,
    useAddress,
    useBots,
    useBrokenOf,
    useDefaultModelKey,
    useVisionModelKey,
    useIsCurrentChat,
    useLastActivityOf,
    useLoaded,
    useMarkChatRead,
    useModelSetup,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useProviders,
    useBotProfiles,
    useChats,
    useSessionInfoOf,
    useSessionModelOf,
    useSessionCacheOf,
    useConversationOf,
    useRunningOf,
    useSelectedChat,
    useUnreadOf,
} from './store';
export {
    useDraft,
    useDraftForm,
    useDraftFormSync,
    useDraftValue,
    useHasDraft,
    dialogOwner,
    pageOwner,
    formField,
    draftValueOf,
} from './drafts';
export type { DraftForm, DraftStatus } from './drafts';
export { DraftBadge, PendingAskBadge, UnreadBadge } from './components/StatusBadges';
export { EdgeHandle } from './components/EdgeHandle';
export type { EdgeHandleProps } from './components/EdgeHandle';

// ── 扩展点（依赖倒置的「端口」）：围栏渲染器 ──────────────────
//
// 宿主不认识 A2UI / Mermaid 这些具体实现：Markdown 块级代码块按语言查这张注册表，
// `@diy-agent/a2ui` 里，由 apps/diy 注册进来。
export {
    registerFenceRenderer,
    getFenceRenderer,
    clearFenceRenderers,
    type FenceAction,
    type FenceRenderer,
    type FenceRendererProps,
} from './extensions/fences';
