// store.tsx —— React 适配层：chat / 选择（本包）+ 会话状态（chat-core 的 ConversationStore）。
//
// 词表：Chat = 容器（项目/任务/股票…），BotRole = 类型的固定席位（全局表），
// Bot = 角色在某个房间里的化身（`botOfRole` 派生），BotSession = 它在那个房间里的对话。

import {
    ConversationStore,
    type AskAnswer,
    type Bot,
    type ChatClient,
    type SessionCacheState,
    type CompactEstimate,
    type CompactOutcome,
    type SessionInfo,
} from '@diy-agent/chat-core';
import { RpcChatClient } from '@diy-agent/chat-transport-rpc';
import type { AttentionAlert } from '@diy-agent/protocol';
/**
 * 界面上「一个 bot 行」的形状。
 *
 * 类型定义在 UI 这边（2026-12-09）：`BotProfile` 已经从协议里删掉了（数据库里也没有
 * 模板表），这里只是为了不改模型 chip 那一圈代码而保留的同形视图。
 */
export interface BotProfile {
    readonly id: string;
    readonly type: string;
    readonly name: string;
    readonly color: string;
    readonly instructions: string;
    readonly modelKey: string | null;
    readonly reasoningEffort: string | null;
    readonly createdAt: number;
    readonly updatedAt: number;
}
import * as React from 'react';

import {
    addressOf,
    canonicalEntityAddress,
    DEFAULT_PAGE,
    formatAddress,
    isCanonicalPath,
    knownPage,
    ENTITY_PAGES,
    entityAddressOf,
    parseAddress,
    pickAddress,
    chatAddressOf,
    chatOfEntityAddress,
    sameAddress,
    resolveLegacyWorkAddress,
} from './address';
import type { NavAddress } from './address';
import { drafts, type DraftsTransport } from './drafts';
import { isClosed, type Chat, type WorkStatus } from './model';
import type { ModelSetup, Provider } from './models';
import { mergePendingAsks } from './pendingAsk';

// ─── 会话（chat-core）─────────────────────────────────────────────

// 传输层唯一注入点：换 diy-rpc 时只改这一行
let client = new RpcChatClient();
/** 命令面出口：drafts 等用它（同一条 RPC 连接） */
export { client as diy };
drafts.configure(client.drafts);

/**
 * 替换传输层：dev 演示与测试用（生产路径永远不调）。
 *
 * 收 `ChatClient` 而不是 `RpcChatClient`：任何同契约实现都该能换进来 —— 内存版
 * （chat-core 的 MockChatClient）没有 `drafts` 通道，草稿就保持原样不动。
 */
export function setDiyClient(next: ChatClient): void {
    client = next as typeof client;
    const withDrafts = next as { drafts?: DraftsTransport };
    if (withDrafts.drafts !== undefined) drafts.configure(withDrafts.drafts);
}

const conversations = new Map<string, ConversationStore>();

/** 回答一次挂起的提问（整批一次提交）。失败会抛，由界面显示原因（含服务端说的差哪几题）。 */
export async function answerAsk(chatId: string, askId: string, answer: AskAnswer): Promise<void> {
    if (client.answerAsk === undefined) throw new Error('当前传输不支持回答提问');
    await client.answerAsk(chatId, askId, answer);
}

/**
 * 撤回一问：卡片失效、待回答计数减一，**不触发任何运行**。失败会抛，由界面显示原因。
 *
 * 跟 `conversationOf(chatId).cancel()` 是两件事：那条停的是「正在生成」，而 ask 不阻塞，
 * 点它时那一轮早就跑完了 —— 拿它当「不要这个提问」用，只会什么都不发生。
 */
export async function cancelAsk(chatId: string, askId: string): Promise<void> {
    if (client.cancelAsk === undefined) throw new Error('当前传输不支持撤回提问');
    await client.cancelAsk(chatId, askId);
}

export function conversationOf(chatId: string): ConversationStore {
    let store = conversations.get(chatId);
    if (store === undefined) {
        store = new ConversationStore(client, chatId);
        conversations.set(chatId, store);
        store.reload();
    } else {
        // 切走时释放过常驻流，回来要重新挂上
        store.attach();
    }
    return store;
}

/**
 * React 组件拿会话 store 的入口：按 chatId 记忆 + 每次导航后重新挂上常驻流（幂等）。
 *
 * 不能在 render 里直接 `conversationOf(chatId)`：React Compiler / useMemo 会按 chatId 缓存
 * 那次调用；而 `actions.navigate()` 会把「不在当前地址上」的会话 store dispose 掉
 * （页面助手这种跨页常驻的也在内）—— 之后同 chatId 的组件重渲时 memo 命中、不再调
 * conversationOf，被 dispose 的 watch 就永远挂不回来（症状：navigate 后页面助手消息区停在
 * 「在跑 Ns」，刷新才好，批 17 u40）。
 */
export function useConversationOf(chatId: string): ConversationStore {
    const conversation = React.useMemo(() => conversationOf(chatId), [chatId]);
    const address = useAddress();
    React.useEffect(() => {
        conversation.attach();
    }, [conversation, address]);
    return conversation;
}

// ─── chat / 选择（这一层只做导航，属于 UI 壳）──────────────────────

interface ShellState {
    chats: Chat[];
    /**
     * Work（work_works）的 UI 行（批 11 / u43）：与 Chat 同形（type='task'）+ Work 级字段。
     * Work 不再有自己的聊天房 —— 它们不在 chats 里，从 `works.list` 单独拉。
     */
    works: Chat[];
    /**
     * 不在侧栏列表里、但由地址直达的可路由会话（worker Session：`/chat/<sessionId>`）。
     *
     * 为什么单独一份：worker Session 不进 `chat.list`（不进侧栏 / 不计入状态计数），
     * 但 `/chat/<sessionId>` 得能解析成一条房间（否则会被当坏地址落回第一间房）。
     * 只装当前地址指着的那些；`refresh()` 按地址向服务端取（`chat.get`）。
     */
    extraChats: Chat[];
    /**
     * bot 行（真源 `bots`，2026-12-09 起没有出生模板）：名字 / 颜色 / 人格 / 模型都由
     * 服务端现算后一次给全（`bots.list`）。界面按 id 反查。
     */
    botProfiles: BotProfile[];
    /** bot id → 房间里的化身（同上，按 id 索引的投影，老代码不用改） */
    bots: Record<string, Bot>;
    /**
     * 「在看哪儿」的真相 —— 一个能写进地址栏的位置（`/chat/task/t-001`）。
     *
     * `selectedId` 是它在 `chat` 页上的**投影**，留着是因为侧栏/正文一路都在用它；
     * 但真相必须是 address：将来的 `task-run` 页同样「在看某个东西」，那时候没有 selectedId 可用。
     */
    address: NavAddress;
    selectedId: string;
    /**
     * 缺省模型（新会话创建时快照进它自己的那一份的来源）。
     *
     * 真源只有一个：服务端 `diy.models.list` 的 `defaultModelKey`（= `model.yaml` 的
     * `defaultModel`）。不兜底：没设就是空串。
     *
     * 以前还叠一层本端 localStorage 覆盖（设置弹窗里改的），那和服务端用的不是一个值，
     * 2026-12-15 去掉（模型粘性那一批）。
     */
    defaultModelKey: string;
    /** `model.yaml` 顶层 `visionModel`（read_image 用它）；空串 = 未配置，走当前模型 */
    visionModelKey: string;
    /**
     * 模型目录（`diy.models.list`；真源 `model.yaml`）。页面不再自带 provider 表：
     * 选模型器 / 上下文窗口 / 模型名全部从这里取，界面只认形状。
     */
    providers: Provider[];
    /**
     * 这份目录是从**什么状态**的配置里读出来的（没 model.yaml / 缺快照 / 正常）。
     *
     * 与 `providers` 分开的原因见 `models.ts` 的 `ModelSetup`：空目录有三种成因，出路不同。
     */
    modelSetup: ModelSetup;
    loaded: boolean;
    /** 各房间的上下文概况（每个 bot 的会话 + 最近压缩事件） */
    sessions: Record<string, SessionInfo[]>;
    /**
     * 容器 id → 最后一条消息的时刻（毫秒）。服务端 `/api/chats` 的投影字段 `lastActivityAt`。
     *
     * 为什么不往 `Chat.data` 里塞：它不是房间的事实，而是「这个容器里最后一条 item 什么时候
     * 来的」—— 跟 hasDraft 同性质，进领域类型就会有人当它能写。没聊过的容器不在这里。
     */
    lastActivity: Record<string, number>;
    /**
     * 容器 id → 还有几个提问在等回答（侧栏 ?）。服务端 `/api/chats` 的投影字段 `pendingAsks`；
     * 当前房间另由会话流现算 —— 答完那一刻 gate 就结算了，不该等 30 秒轮询才灭。
     * 只有「正在看」的房间交给流，其余（含看过的）以服务端为准，见 `mergePendingAsks`。
     */
    pendingAsks: Record<string, number>;
    /**
     * 容器 id → 那些待答提问的**第一句题干**（侧栏 `?` 的 tooltip：`?` 只说几个，
     * 这里说问的是什么 —— 用户报的「进会话不知道是哪个」就是这一步缺的）。
     *
     * 同样来自 `diy.chat.list` 的投影（服务端一次算好，别逐房间问）；当前房间由会话流同步更新。
     */
    pendingAskTitles: Record<string, string[]>;
    /**
     * 容器 id → 在跑成员数（侧栏每一行的呼吸态）。
     *
     * 两个来源：`chat.list` 的 `running`（初值）与**全局活动流**（`ActivityFrame`，实时）。
     * 在跑的房间才在表里 —— 与 `pendingAsks` 同一约定（0 不占键）。
     *
     * 为什么不从「当前房间的 speaking 快照」推：那只看得到一个房间，而侧栏是跨房间的
     * 「哪个任务在干活」—— 那正是用户要的（看得见的活）。
     */
    running: Record<string, number>;
    /**
     * 容器 id → 排队中的投递数（`queued` / `delivering`，含重启后的待续跑）。
     *
     * 与 `running` 同一约定（0 不占键）。它是**系统状态**不是“要你动手”：
     * 侧栏用一颗灰旋转表达“排着队，马上轮到它”，不进标题栏那颗红点。
     * 只有 `chat.list` 一个来源（服务端每 30s 投影一次），没有活动流。
     */
    queued: Record<string, number>;
    /**
     * 容器 id → 未读条数（`seq > 已读水位` 且不是我发的，真源是 `entity_read`（2026-12-10 由 `room_read` 改名））。
     *
     * 与 `pendingAsks` 同一约定（0 不占键）。它是**“有结果了，去看看吧”**，
     * 不是“卡住了” —— 不进标题栏那颗红点，只在侧栏行上画一颗蓝点。
     */
    unread: Record<string, number>;
    /** 容器 id → 上一轮出错的成员数（侧栏任务图标变红用；在跑的不算） */
    broken: Record<string, number>;
    /** 在跑的后台作业数（实例级账本；标题栏那颗「作业 N」用它，不进房间表） */
    activeJobs: number;
    /** 需要人注意的提醒（ask 升级 / 轮次失败 / 休眠醒来；服务端推送，UI 作 OS 通知） */
    alerts: AttentionAlert[];
    error?: string;
}

let state: ShellState = {
    chats: [],
    works: [],
    extraChats: [],
    botProfiles: [],
    bots: {},
    // id 为空 = 「还没定」，首屏由 resolveAddress 从地址栏或第一个房间补上
    address: addressOf(DEFAULT_PAGE, ''),
    selectedId: '',
    // 空串 = 「还不知道」：首屏 refresh 会从服务端（model.yaml）补上
    defaultModelKey: '',
    visionModelKey: '',
    providers: [],
    // 首屏之前不指控：没问过服务端就说「你没配置」会在每次刷新时闪一下横幅
    modelSetup: { configured: true, modelConfigPath: '', snapshotMissing: false },
    loaded: false,
    sessions: {},
    lastActivity: {},
    pendingAsks: {},
    pendingAskTitles: {},
    running: {},
    queued: {},
    unread: {},
    broken: {},
    activeJobs: 0,
    alerts: [],
};
const listeners = new Set<() => void>();

function emit(next: ShellState): void {
    state = next;
    for (const listener of listeners) listener();
}

/**
 * 订阅回调提成模块级常量：每次 render 传一个新函数，`useSyncExternalStore` 会每轮
 * 退订再订阅一遍（它对 subscribe 的引用做比较）。下面的几个 hook 共用同一个。
 */
function subscribeShell(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/**
 * 整份快照。**这是兜底，不是默认**：它每次 `emit` 都会让调用者重渲，因为快照对象
 * 每次都是新的。界面里能说清「我要哪个值」的，就用下面那些窄选择器。
 *
 * 现在还剩：正文 / 对话框 / 表面（它们本来就跟着会话和错误一起变）。壳和侧栏
 * 一行都不用这个 —— 一行重渲是由「这一行看到的值变了」决定的。
 */
export function useShell(): ShellState {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state,
        () => state,
    );
}

export const useStore = useShell;

/**
 * 只订阅「当前地址」。侧栏每一行都要判断自己是不是当前那一行，用 `useShell()` 就是
 * 整份快照：某个房间的最后活动变了、一条错误来了，整张表跟着重渲。
 *
 * 返回的引用只在地址真的换了时才变 —— `pickAddress` 在旧地址还合法时原样返回它。
 */
export function useAddress(): NavAddress {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.address,
        () => state.address,
    );
}

/**
 * 只订阅房间列表本身。`emit` 换掉的是 `lastActivity` / `pendingAsks` / `error` 这些
 * 字段（浅拷贝），`chats` 引用不变 —— 侧栏三块因此不会因为「某个房间来了条消息」重渲。
 * 列表真的变了（改名 / 增删 / 改状态）时才会。
 */
export function useChats(): Chat[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.chats,
        () => state.chats,
    );
}

/** 只订阅 Work 列表（批 11 / u43：Work 不在 chats 里，侧栏 Work 行 / Work 页读这份） */
export function useWorks(): Chat[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.works,
        () => state.works,
    );
}

/** 只订阅 bot 行（模型 chip 按房间反查它自己那一个）。 */
export function useBotProfiles(): BotProfile[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.botProfiles,
        () => state.botProfiles,
    );
}

/** 只订阅 bot 表（头部成员胶囊用）。同理：别的字段变了，引用不变。 */
export function useBots(): Record<string, Bot> {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.bots,
        () => state.bots,
    );
}

/** 只订阅 `loaded`（首屏「连接中」/ 空壳两态）。 */
export function useLoaded(): boolean {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.loaded,
        () => state.loaded,
    );
}

/** 只订阅当前错误串。没有错误时是 `undefined`（同一个值），错误清了才变。 */
export function useError(): string | undefined {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.error,
        () => state.error,
    );
}

/**
 * 只订阅默认模型（对话框与新建时用）。
 *
 * 注意它和「当前房间的 modelKey」是两件事：后者在 `Chat` 对象上，跟着 `useChats()` 走。
 */
/** 模型目录（`diy.models.list` 的 providers；形状见 `models.ts`） */
export function useProviders(): Provider[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.providers,
        () => state.providers,
    );
}

export function useDefaultModelKey(): string {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.defaultModelKey,
        () => state.defaultModelKey,
    );
}

/** 全局视觉模型（read_image 优先用它）；空串 = 未配置，走当前模型 */
export function useVisionModelKey(): string {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.visionModelKey,
        () => state.visionModelKey,
    );
}

/**
 * 模型配置的状态（没 model.yaml / 缺目录快照）。
 *
 * 宿主拿它画横幅：没配置是个**要看见**的状态，不是「目录恰好空着」的副作用。
 */
export function useModelSetup(): ModelSetup {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.modelSetup,
        () => state.modelSetup,
    );
}

/**
 * 只订阅「正在看的那个房间」。快照是 `chats` 数组里的**那个元素**，引用稳定 ——
 * 列表里别的房间变了（新消息、改了状态）不会把正文头部重渲一遍。
 *
 * 用元素而不是 `find(...)` 的结果包一层：包出来的新对象每次都不等，等于整份快照。
 */
export function useSelectedChat(): Chat | undefined {
    const pick = (): Chat | undefined =>
        state.chats.find((chat) => chat.id === state.selectedId) ??
        state.works.find((work) => work.id === state.selectedId) ??
        state.extraChats.find((chat) => chat.id === state.selectedId);
    return React.useSyncExternalStore(subscribeShell, pick, pick);
}

/**
 * 只订阅「这一行是不是当前行」（布尔）。
 *
 * 为什么不给每一行 `useAddress()`：地址一变，所有行拿到的快照都是新对象，整张表
 * 跟着重渲 —— 而实际要变的只有「旧的高亮灭掉、新的亮起来」这两行。这里比完
 * 只剩一个 true/false，没翻转的行不会被通知。
 */
export function useIsCurrentChat(chatId: string): boolean {
    const matches = (): boolean => {
        const chat = chatOf(chatId);
        return chat === undefined ? false : isCurrentChat(state.address, chat);
    };
    return React.useSyncExternalStore(
        subscribeShell,
        matches,
        // 服务端渲染时按已有快照算，而不是一律 false：SSR 出来的第一屏也要有高亮
        matches,
    );
}

/**
 * 只订阅一个房间的最后活动。`emit` 每次换掉 `lastActivity` 的整份记录（浅拷贝），
 * 但这里取到的是单个毫秒数：React 用 `Object.is` 比快照，数没变就不重渲这一行。
 */
export function useLastActivityOf(chatId: string): number | undefined {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.lastActivity[chatId],
        () => state.lastActivity[chatId],
    );
}

/**
 * 只订阅一个房间的「还有几个提问在等我答」（侧栏 ?）。和 `useLastActivityOf` 同理：
 * 取到的是单个数字，别的房间加减提问不会重渲这一行。
 */
export function usePendingAskOf(chatId: string): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.pendingAsks[chatId] ?? 0,
        () => state.pendingAsks[chatId] ?? 0,
    );
}

/**
 * 只订阅一个房间的「有几个成员在跑」（侧栏每一行的呼吸态）。
 *
 * 和 `usePendingAskOf` 同理：取到的是单个数字，别的房间起停不会重渲这一行。
 */
export function useRunningOf(chatId: string): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.running[chatId] ?? 0,
        () => state.running[chatId] ?? 0,
    );
}

/**
 * 只订阅一个房间的「还有几条投递在排队」（侧栏灰旋转）。
 *
 * 与 `useRunningOf` 同理：单个数字订阅，别的房间排队变化不会重渲这一行。
 */
export function useQueuedOf(chatId: string): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.queued[chatId] ?? 0,
        () => state.queued[chatId] ?? 0,
    );
}

/**
 * 只订阅一个房间的「还有几条没看过」（侧栏蓝点）。
 *
 * 与 `useRunningOf` 同理：单个数字订阅，别的房间未读变化不重渲这一行。
 */
export function useUnreadOf(chatId: string): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.unread[chatId] ?? 0,
        () => state.unread[chatId] ?? 0,
    );
}

/**
 * 只订阅一个房间的**实际生效模型**（`chat.sessions` 里那一条的 modelKey）。
 *
 * 与 `useRunningOf` 同理：取单个字符串，别的房间 / 别的字段变化不重渲这一处。
 * 空串 = 还没建会话（调用方退回配置值）。
 */
export function useSessionModelOf(chatId: string): string {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.sessions[chatId]?.[0]?.modelKey ?? '',
        () => state.sessions[chatId]?.[0]?.modelKey ?? '',
    );
}

/**
 * 只订阅一个房间的会话概况（`chat.sessions` 里的那一条；还没拉过 / 没建会话 = undefined）。
 *
 * 工作视图的 bot 卡片拿它画「上下文 window 半圆」（`stats.tokens / windowTokens`）；
 * worker 会话也能查（`chat.sessions` 对 worker session id 一样成立）。
 */
export function useSessionInfoOf(chatId: string): SessionInfo | undefined {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.sessions[chatId]?.[0],
        () => state.sessions[chatId]?.[0],
    );
}

/** 只订阅一个房间的「缓存剩余时间」估算（`chat.sessions` 的 `stats.cache`；#240 §6.2） */
export function useSessionCacheOf(chatId: string): SessionCacheState | undefined {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.sessions[chatId]?.[0]?.stats.cache,
        () => state.sessions[chatId]?.[0]?.stats.cache,
    );
}

/** 只订阅一个房间的「上一轮有几个成员出错」（侧栏图标颜色） */
export function useBrokenOf(chatId: string): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.broken[chatId] ?? 0,
        () => state.broken[chatId] ?? 0,
    );
}

/**
 * 上报「我在看这个房间」（未读水位）。传 `seq` 就报到那一条，不传 = **当前最后一条**。
 *
 * 老传输层没有这个能力就沉默：未读只是“更清楚”，不该因为上报失败而报错。
 */
export async function markRead(chatId: string, seq?: number): Promise<void> {
    const api = client.chat as { markRead?: (id: string, seq?: number) => Promise<unknown> } | undefined;
    if (api?.markRead === undefined) return;
    await api.markRead(chatId, seq);
    // 乐观清掉本地的未读：否则侧栏蓝点要等下一次 `chat.list`（30s 一次）才灭 ——
    // 用户已经在这个房间里看着它了，“还有 3 条未读”再挂着 30 秒就是在骗人
    if ((state.unread[chatId] ?? 0) > 0) {
        const next = { ...state.unread };
        delete next[chatId];
        emit({ ...state, unread: next });
    }
}

/**
 * 「房间打开且页面可见」时把未读水位推到最后一条（2026-11-26 裁：打开即算读）。
 *
 * 三条口径：
 * · **只在该房间被看**：切走就不再报（别的房间的未读要靠侧栏提醒）；
 * · **页面可见才算**：后台标签页看不到新消息，不能算读；
 * · **新条目到达也算看过**：订阅会话状态，bot 说完话就报（节流 1s，不跟着流逐字发请求）。
 *
 * 不做「滚到底才算读」：那是另一套（逐条已读 / 未读分割线），当前没这个需求。
 */
export function useMarkChatRead(chatId: string | undefined): void {
    React.useEffect(() => {
        if (chatId === undefined || chatId === '') return;
        let last = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const report = (): void => {
            if (document.visibilityState !== 'visible') return;
            const wait = 1000 - (Date.now() - last);
            if (wait > 0) {
                if (timer === undefined) {
                    timer = setTimeout(() => {
                        timer = undefined;
                        report();
                    }, wait);
                }
                return;
            }
            last = Date.now();
            void markRead(chatId).catch(() => undefined);
        };
        const store = conversationOf(chatId);
        const off = store.subscribe(report);
        report();
        document.addEventListener('visibilitychange', report);
        return () => {
            off();
            document.removeEventListener('visibilitychange', report);
            if (timer !== undefined) clearTimeout(timer);
        };
    }, [chatId]);
}

/**
 * 「一个房间算不算会话在跑」的**唯一判据** —— 标题栏那个数字、它弹出的列表、
 * 以及「点一下跳过去」三处共用一份。
 *
 * 各写一份必然走散：2026-11-25 出现过数字把 project 行也算进去、列表却排除，于是「会话 1」点开是空的；
 * 而 `jumpToFirstRunningChat` 当时又只看 `running` 不看这个谓词 —— 数字说 0、点跳却能跳到项目上。
 *
 * 两个条件都不能省：closed 任务里的旧 turn 不算、0 不算。
 *
 * **项目算**（2026-11-26 用户：「项目也是 bot」）：项目房间自己就有成员和轮次（实数据里
 * `proj:diy` 跑到 131 轮），它的会话真的在跑；侧栏项目行现在也会为此亮呼吸点（`ChatRow`），
 * 两处必须说同一件事 —— 不然「行上亮着、计数说 0」。
 */
export function isRunningSession(chat: Chat, running: number): boolean {
    return !isClosed(chat) && running > 0;
}

/** 正在跑的会话房间（顺序同侧栏）。标题栏的数字就是这个数组的长度 */
export function useRunningSessionChats(): Chat[] {
    const chats = useChats();
    const running = React.useSyncExternalStore(
        subscribeShell,
        () => state.running,
        () => state.running,
    );
    return React.useMemo(() => chats.filter((chat) => isRunningSession(chat, running[chat.id] ?? 0)), [chats, running]);
}

/**
 * 只订阅「全实例有几个会话房间在跑」（标题栏会话入口）。
 *
 * 数字与弹出的房间列表一一对应；同一房间多个成员运行仍只算一个会话。
 */
export function useRunningSessions(): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () =>
            state.chats.reduce(
                (total, chat) => total + (isRunningSession(chat, state.running[chat.id] ?? 0) ? 1 : 0),
                0,
            ),
        () =>
            state.chats.reduce(
                (total, chat) => total + (isRunningSession(chat, state.running[chat.id] ?? 0) ? 1 : 0),
                0,
            ),
    );
}

/**
 * 跳到**第一个在跑的房间**（标题栏那颗会话图标点一下）。
 *
 * 做成**命令**而不是 hook：它只在点击那一刻读一次快照（`shellSnapshot()`）。
 * 写成订阅的话，每次有人起停都会把宿主往里重渲一遍 —— 而宿主是整页的根，
 * 为了一个点击目标不值。
 */
export function jumpToFirstRunningChat(): void {
    const target = state.chats.find((chat) => isRunningSession(chat, state.running[chat.id] ?? 0))?.id;
    if (target !== undefined) actions.select(target);
}

/**
 * 全部房间的未读表（`chatId → 条数`）。给「按未读筛选」这种**要遍历**的场合用。
 *
 * 单行渲染仍然用 `useUnreadOf(chatId)`：那一个只在这个房间的未读数变时才重渲那一行。
 */
export function useUnreadByChat(): Record<string, number> {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.unread,
        () => state.unread,
    );
}

/**
 * chat 级状态的四类计数（##43，2026-11-29）。
 *
 * 为什么按 **chat** 而不是席位：chat 是有 URL 的实体（`/chat/proj/diy`），所以标题栏该回答
 * 「有几个房间需要我」而不是「有几个席位在跑」—— 后者同一房间 3 个席位出错会算 3，
 * 而且没有名字、点不进去（用户 2026-11-29 的原话）。
 *
 * 四类口径（同一个房间可以同时计入多类）：
 *   · asking    —— 有未答提问（`pendingAsks > 0`）
 *   · attention —— 上一轮出错（`broken > 0`，与 `botPhaseOf` 同一判据）
 *   · running   —— 有成员在跑（`running > 0`）
 *   · unread    —— 有未读（`unread > 0`）
 *
 * 用 `useSyncExternalStore` + **值相同就复用旧对象**：四个数没变就不重渲宿主，
 * 否则标题栏会跟着每一条消息重画。
 */
export interface ChatStatusCounts {
    asking: number;
    attention: number;
    running: number;
    unread: number;
}

export type ChatStatusKind = keyof ChatStatusCounts;

let countsCache: ChatStatusCounts = { asking: 0, attention: 0, running: 0, unread: 0 };

/**
 * u69：已关闭会话不算状态指示（ask / 未读 / 出错 / 在跑）——
 * 例外 = 已关闭但**还在跑**的会话（偶尔会有点关闭仍在运行中的会话），那算活跃会话。
 */
function countsForStatus(chat: Chat, snapshot: ShellState): boolean {
    if (!isClosed(chat)) return true;
    return (snapshot.running[chat.id] ?? 0) > 0;
}

function countsOf(snapshot: ShellState): ChatStatusCounts {
    const next: ChatStatusCounts = { asking: 0, attention: 0, running: 0, unread: 0 };
    for (const chat of snapshot.chats) {
        if (!countsForStatus(chat, snapshot)) continue;
        if ((snapshot.pendingAsks[chat.id] ?? 0) > 0) next.asking += 1;
        if ((snapshot.broken[chat.id] ?? 0) > 0) next.attention += 1;
        if ((snapshot.running[chat.id] ?? 0) > 0) next.running += 1;
        if ((snapshot.unread[chat.id] ?? 0) > 0) next.unread += 1;
    }
    return next;
}

export function useChatStatusCounts(): ChatStatusCounts {
    return React.useSyncExternalStore(
        subscribeShell,
        () => {
            const next = countsOf(state);
            const prev = countsCache;
            if (
                prev.asking === next.asking &&
                prev.attention === next.attention &&
                prev.running === next.running &&
                prev.unread === next.unread
            ) {
                return prev;
            }
            countsCache = next;
            return next;
        },
        () => countsCache,
    );
}

/**
 * 某一类的房间清单 —— **点击时读一次快照**，不订阅。
 *
 * 做成普通函数而不是 hook：它只在下拉打开那一刻用一次；订阅的话，任何一个房间的
 * 状态变化都会把宿主重渲一遍，而宿主是整页的根。
 */
export function chatsOfStatus(kind: ChatStatusKind): Chat[] {
    const snapshot = state;
    const hit = (chatId: string): boolean => {
        switch (kind) {
            case 'asking':
                return (snapshot.pendingAsks[chatId] ?? 0) > 0;
            case 'attention':
                return (snapshot.broken[chatId] ?? 0) > 0;
            case 'running':
                return (snapshot.running[chatId] ?? 0) > 0;
            case 'unread':
                return (snapshot.unread[chatId] ?? 0) > 0;
        }
    };
    // u69：与 countsOf 同一口径（已关闭会话不算；已关闭但在跑的例外）
    return snapshot.chats.filter((chat) => countsForStatus(chat, snapshot) && hit(chat.id));
}

/** 只订阅「全实例有几个后台作业在跑」（标题栏那颗图标） */
export function useActiveJobs(): number {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.activeJobs,
        () => state.activeJobs,
    );
}

/** 稳定的空数组：每次 `?? []` 都造新对象会让 useSyncExternalStore 每轮都判"变了" */
const EMPTY_TITLES: readonly string[] = [];

/** 提醒列表是否同一份（ids + 级/时；同则不让调用者重渲） */
function sameAlerts(a: readonly AttentionAlert[], b: readonly AttentionAlert[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i]!.id !== b[i]!.id || a[i]!.at !== b[i]!.at || a[i]!.level !== b[i]!.level) return false;
    }
    return true;
}

/** 服务端推来的「需人注意」提醒（ask 升级 / 轮次失败 / 休眠醒来）；UI 据此弹 OS 通知 */
export function useAlerts(): readonly AttentionAlert[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.alerts,
        () => state.alerts,
    );
}

/** 那些待答提问的题干（侧栏 `?` 的 tooltip）。与计数分开订阅：题干变不影响别人的行 */
export function usePendingAskTitlesOf(chatId: string): readonly string[] {
    return React.useSyncExternalStore(
        subscribeShell,
        () => state.pendingAskTitles[chatId] ?? EMPTY_TITLES,
        () => state.pendingAskTitles[chatId] ?? EMPTY_TITLES,
    );
}

/** 当前快照的只读视图 —— 给测试与调试用（界面里请用 `useShell` 订阅，别读这个） */
export function shellSnapshot(): ShellState {
    return state;
}

/**
 * 改一个**域对象**（任务 / 项目）—— `chats.update` 的替代（2026-12-11，u248）。
 *
 * 为什么要有它：以前是一个泛型 `chats.update({id, name, data})` 同时改任务与项目，
 * 名字落在哪个键上由服务端按类型猜（任务叫 `title`、项目叫 `name`）。
 * 现在入口按域分开，客户端这一层就得自己知道「我在改谁」—— 房间类型就是域类型。
 */
function updateEntityOf(id: string, patch: { name?: string; data?: Record<string, unknown> }): Promise<unknown> {
    const chat = chatOf(id);
    if (chat?.type === 'project') {
        if (patch.name === undefined && patch.data === undefined) return Promise.resolve();
        return client.projects.update({
            id,
            ...(patch.name === undefined ? {} : { name: patch.name }),
            ...(patch.data === undefined ? {} : { data: patch.data }),
        });
    }
    return client.works.update({
        id,
        ...(patch.name === undefined ? {} : { title: patch.name }),
        ...(patch.data === undefined ? {} : { data: patch.data }),
    });
}

/** 删一个域对象：项目连带子任务（服务端做级联），任务只删自己 */
function removeEntityOf(id: string): Promise<{ deleted?: string[] }> {
    return chatOf(id)?.type === 'project' ? client.projects.remove(id) : client.works.remove(id);
}

export function chatOf(id: string): Chat | undefined {
    return (
        state.chats.find((chat) => chat.id === id) ??
        state.works.find((work) => work.id === id) ??
        state.extraChats.find((chat) => chat.id === id)
    );
}

/**
 * 这一项是不是「正在看的那个容器」—— 比的是**地址**，不是 selectedId。
 *
 * 只比 id 早晚要错：将来 `task-run` 页同样在看 `task:t-001`，那时 selectedId 是空字符串，
 * 侧栏这一行的高亮就会消失。地址是位置的真相，selectedId 只是它在 chat 页上的投影。
 */
export function isCurrentChat(
    address: NavAddress,
    chat: { id: string; type: string; data?: Record<string, unknown> },
): boolean {
    return sameAddress(address, entityAddressOf(chat));
}

// ─── 地址栏同步（只在这里碰 window）───────────────────────────────
//
// 真相在 `state.address`，地址栏是它的投影。两个方向：
//   内存 → 地址栏：`writeAddress`（navigate / refresh 时）
//   地址栏 → 内存：`popstate` 监听（用户按前进后退）

/**
 * 位置同步开关：true = store 读写地址栏（App 的默认形态，URL 就是路由）。
 *
 * 宿主挂在**自己的**路由页上时关掉它（见 bootstrapStore 的 syncAddress）：那种壳的地址
 * 另有含义，store 一 bootstrap 就 replaceState 成 /chat/xxx，会把壳的地址顶掉。
 * 工作台不关 —— 它的 URL 就是「在看哪个房间」。
 */
let addressSync = true;

/**
 * 把地址写进地址栏。
 *
 * `replace` 用严格判定（写法不对就改写）：首屏从 `/` 落到第一个房间、老地址
 * `/chat/task:t-001` 收编成 `/chat/task/t-001`、目标房间已删 —— 这些都是「地址栏现在是
 * 谎话」，必须纠正，而 replaceState 不往历史里堆东西，多写一次没有代价。
 *
 * 用户主动换位置（`replace` 缺省）时只比**位置**：浏览器会把 pathname 规范化（中文转
 * `%XX`），字符串直比会把同一个位置误判成变了，多堆一条历史。
 */
function writeAddress(target: NavAddress, replace: boolean): void {
    if (!addressSync) return;
    if (typeof window === 'undefined') return;
    if (replace) {
        if (isCanonicalPath(window.location.pathname, target)) return;
        window.history.replaceState(null, '', formatAddress(target));
        return;
    }
    if (sameAddress(parseAddress(window.location.pathname), target)) return;
    window.history.pushState(null, '', formatAddress(target));
}

/**
 * 刷新后重新确定「在看哪儿」，顺序是**地址优先**：
 *
 *   1. 内存里已有合法位置 → 保持（改名 / 改状态触发的 refresh 不该动位置）；
 *   2. 地址栏里有 → 用它（首屏、别人贴进来的链接）；
 *   3. 都没有（或那个房间已经不存在）→ 第一个房间。
 *
 * 三步的优先级在 address.ts 的 `pickAddress` 里 —— 它依赖 window 之外的只是这份 chats，
 * 所以纯函数才测得动。这里的 `known` 就是「位置还有效吗」：页类型已注册 + 房间还在。
 */
function isKnown(address: NavAddress, chats: Chat[], works: Chat[], extraChats: Chat[] = []): boolean {
    if (!knownPage(address.page)) return false;
    // 房间还没加载完：先认这个地址，等 refresh 拿到列表再校正（否则首屏直接贴
    // `/task/xxx` 会被当成坏地址、落到空态）
    if (chats.length === 0 && works.length === 0) return true;
    // 实体页（project）：要能在房间列表里反查到容器
    if ((ENTITY_PAGES as readonly string[]).includes(address.page)) {
        return chatOfEntityAddress(address, chats) !== undefined;
    }
    // 其余是**工具页**（settings / status / usage …）：注册过就合法 —— 它们不对应任何房间，
    // 拿「反查房间」去判会把标题栏的配置 / 花费 / 所有房间全判成坏地址、点了没反应（2026-12-02 实测）
    if (address.page !== DEFAULT_PAGE) return true;
    return chats.some((chat) => chat.id === address.id) || extraChats.some((chat) => chat.id === address.id);
}

/** 一个房间都没有时的空地址（首屏还在加载，或后端一个房间都没建） */
function fallbackAddress(chats: Chat[]): NavAddress {
    const first = chats[0];
    return first === undefined ? addressOf(DEFAULT_PAGE, '') : entityAddressOf(first);
}

function resolveAddress(chats: Chat[], works: Chat[], extraChats: Chat[]): NavAddress {
    const normalize = (address: NavAddress | undefined): NavAddress | undefined =>
        address === undefined
            ? undefined
            : canonicalEntityAddress(resolveLegacyWorkAddress(address, works), chats);
    const picked = pickAddress({
        current: normalize(state.address) ?? state.address,
        fromUrl:
            addressSync && typeof window !== 'undefined'
                ? normalize(parseAddress(window.location.pathname))
                : undefined,
        known: (candidate) => isKnown(candidate, chats, works, extraChats),
        fallback: fallbackAddress(chats),
    });
    // 旧的长 id 链接（刚被 normalize 认回来时可能还是长 id）再归一到短编号规范地址
    return canonicalEntityAddress(picked, chats);
}

/**
 * `/chat/<id>` 直达一个**不在房间列表里**的可路由会话（worker Session）：
 * 向服务端取该房间的一行（`chat.get`）；已取到的沿用缓存，不等于每次轮询都多一次 RPC。
 */
async function extraChatsFor(address: NavAddress | undefined, visibleChats: Chat[], works: Chat[]): Promise<Chat[]> {
    if (address === undefined || address.page !== DEFAULT_PAGE || address.id === '') return [];
    const id = address.id;
    if (visibleChats.some((chat) => chat.id === id) || works.some((work) => work.id === id)) return [];
    const cached = state.extraChats.find((chat) => chat.id === id);
    if (cached !== undefined) return [cached];
    const fetched = await fetchExtraChat(id);
    return fetched === undefined ? [] : [fetched];
}

/** 向服务端要一个不在列表里的房间（worker Session 等）；取不到 / 老服务端没有这条 → undefined */
async function fetchExtraChat(id: string): Promise<Chat | undefined> {
    try {
        const row = await client.chat.get?.(id);
        return row == null ? undefined : (row as unknown as Chat);
    } catch {
        return undefined;
    }
}

let addressHooksInstalled = false;

/**
 * 浏览器前进 / 后退 → 跟着换位置。
 *
 * **只**监听 `popstate`：`pushState` / `replaceState` 自己不发事件，而这两处只有 navigate 在调，
 * 状态本来就是对的。真去监听 hashchange 或轮询 pathname，会让「自己发起的变更」再触发一次导航。
 */
function installAddressHooks(): void {
    if (addressHooksInstalled || typeof window === 'undefined' || !addressSync) return;
    addressHooksInstalled = true;
    window.addEventListener('popstate', () => {
        // 旧 Work 地址（/work/<id> 等）一律归一到所属 project 页（2026-12-28 u80 去聚焦）
        const parsed = parseAddress(window.location.pathname);
        const target = parsed === undefined ? undefined : resolveLegacyWorkAddress(parsed, state.works);
        // 退到一个认不得的地址（初始的 `/`、手改的 `/foo/bar`）：落回第一个房间，
        // 不要把界面清空。但 `/chat/<id>` 是可能存在的可路由会话（worker Session）：
        // 先问服务端取一行，取不到才落回。
        if (target === undefined || !isKnown(target, state.chats, state.works, state.extraChats)) {
            if (target !== undefined && target.page === DEFAULT_PAGE && target.id !== '') {
                void fetchExtraChat(target.id).then((chat) => {
                    if (chat === undefined) {
                        const fallback = fallbackAddress(state.chats);
                        if (fallback.id !== '') actions.navigate(fallback, { replace: true });
                        return;
                    }
                    emit({ ...state, extraChats: [chat] });
                    actions.navigate(target, { replace: true });
                });
                return;
            }
            const fallback = fallbackAddress(state.chats);
            if (fallback.id !== '') actions.navigate(fallback, { replace: true });
            return;
        }
        // 这次是浏览器已经在改地址了，我们只对齐内存 —— 不能再 push 一条
        actions.navigate(target, { replace: true });
    });
}

// ─── 侧栏的「最后活动」跟着消息走 ────────────────────────────
//
// `refresh()` 里那份 `/chats` 投影是 lastActivity 唯一的**服务端**来源，但当前房间收到消息
// 走的是 ConversationStore 的常驻 SSE，壳完全听不到。后果：正在聊的任务，侧栏行尾停在
// 几小时前（发一堆消息也不出现「刚刚」）；新建任务发完第一条，行尾还是「—」。
// 这里订阅当前房间的会话流，把最新的 item.at 抬上去；服务端投影追上后两边一致。

let activityUnsub: (() => void) | undefined;
let activityChatId = '';
/**
 * 已经「热」过的房间：**当前这条订阅**至少到过一份快照。
 *
 * 刚调 `conversationOf()` 时 asks 还是空的（快照在路上），这时它的计数不能盖住
 * `/api/chats` 的投影 —— 否则每切进一个有提问的房间，? 都会先灭一下再亮起来。
 *
 * 离开就销号（见 `watchActivity`）：`conversations` 是按房间复用的，切走时只是
 * `dispose()` 摘流，缓存里还留着离开前那份 asks。留着「热」标记的话，切回去的瞬间
 * 会先按旧快照报一次数，可能把服务端的 0 又盖回成一个旧的正数。
 */
const warmChats = new Set<string>();

/**
 * 只跟当前房间：切走就退订，别让看过的每个房间各留一个订阅。
 * 一份订阅喂两个标记：最后活动（⌚ 行尾）+ 待答提问（?）。
 */
function watchActivity(chatId: string): void {
    if (chatId === activityChatId) return;
    activityUnsub?.();
    activityUnsub = undefined;
    // 这条订阅到此为止：它送过的快照从这一刻起不再作数（复用的 store 里还留着旧数）
    if (activityChatId !== '') warmChats.delete(activityChatId);
    activityChatId = chatId;
    if (chatId === '') return;
    // 切回一个建过 store 的房间：额外重拉一次快照。
    //
    // 缓存里是上次离开时的状态，而离开期间订阅是摘掉的（dispose）—— 虽然重开流会靠首帧
    // `ready` 重拉，但那要等建流往返，而且旧流若还在（hub 的 controller 命中）压根不会有新
    // `ready`。进房间就地拉一次最稳：ask 卡片 / 半截输出当场补齐（症状：侧栏有 ? 图标，
    // 进去聊天却没有任何提问卡片，刷新才对）。
    const cached = conversations.has(chatId);
    const store = conversationOf(chatId);
    if (cached) store.reload();
    activityUnsub = store.subscribe(() => {
        const snapshot = store.get();
        // 快照到了（有 item / 有 seq / 有提问）才算热：此后以这条流为准
        if (snapshot.items.length > 0 || snapshot.seq > 0 || snapshot.asks.length > 0) warmChats.add(chatId);
        // 取最大而不是最后一条：跨 bot 的消息按 order 插入，数组尾巴不是最新的那个时刻
        let at = 0;
        for (const item of snapshot.items) if (item.at > at) at = item.at;
        const next: Partial<ShellState> = {};
        if (at > 0 && at > (state.lastActivity[chatId] ?? 0)) {
            next.lastActivity = { ...state.lastActivity, [chatId]: at };
        }
        if (warmChats.has(chatId) && (state.pendingAsks[chatId] ?? 0) !== snapshot.asks.length) {
            next.pendingAsks = { ...state.pendingAsks, [chatId]: snapshot.asks.length };
        }
        // 题干也跟着流走：新提问在服务端投影追上之前（30 秒）也得能看到问的是什么
        if (warmChats.has(chatId)) {
            const titles = snapshot.asks.map((request) => request.questions[0]?.question ?? '');
            const current = state.pendingAskTitles[chatId] ?? EMPTY_TITLES;
            if (titles.join('\u0000') !== current.join('\u0000')) {
                next.pendingAskTitles = { ...state.pendingAskTitles, [chatId]: titles };
            }
        }
        if (next.lastActivity === undefined && next.pendingAsks === undefined && next.pendingAskTitles === undefined)
            return;
        emit({ ...state, ...next });
    });
}

/**
 * 重拉**模型面**（配置页写完调）：`providers`（选模型器）+ `modelSetup`（横幅）+ 缺省模型。
 *
 * 刻意不重拉 chats、不动地址：写完一次配置不该把用户看的位置挪走。缺省模型的算法与
 * `refresh()` 同一口径（本端覆盖 > model.yaml > 目录里第一个可用的），别在这里另写一份。
 */
export async function refreshCatalog(): Promise<void> {
    const catalog = await client.models.list();
    // 用户 2026-11-28 裁：**不兜底**。没设默认就是没有 —— 界面显示「未设置」，
    // 建实体时不带模型，不再悄悄用「第一个可用模型」顶替（那会让配置页与 bot 处两个口径）。
    const defaultModelKey = catalog.defaultModelKey ?? '';
    const visionModelKey = catalog.visionModelKey ?? '';
    emit({
        ...state,
        providers: catalog.providers,
        visionModelKey,
        modelSetup: {
            configured: catalog.configured,
            modelConfigPath: catalog.modelConfigPath,
            snapshotMissing: catalog.snapshotMissing,
        },
        defaultModelKey,
    });
}

/** `bots.list` 的返回 → 化身表 + 给模型 chip 用的「行」视图 */
type BotListRow = Bot & { type?: string; reasoningEffort?: string };

function projectionOf(rows: readonly BotListRow[]): { bots: Record<string, Bot>; profiles: BotProfile[] } {
    const bots: Record<string, Bot> = {};
    const profiles: BotProfile[] = [];
    for (const row of rows) {
        bots[row.id] = row;
        profiles.push({
            id: row.id,
            type: row.type ?? '',
            // 用户 2026-12-09：「名字在本 chat 统一为 bot」—— 界面上不再有可编辑的角色名
            name: row.name,
            color: row.color,
            instructions: row.persona,
            modelKey: row.modelKey === '' ? null : row.modelKey,
            reasoningEffort: row.reasoningEffort ?? null,
            createdAt: 0,
            updatedAt: 0,
        });
    }
    return { bots, profiles };
}

/**
 * 重拉**角色表**（角色页写完调）：`roles` + 派生出来的 `bots` 一起换。
 *
 * 与 `refreshCatalog` 一个路数：不重拉 chats、不动地址。房间头的成员胶囊读的是
 * `bots`，所以两个字段必须同一笔 emit —— 分开写会有一帧「角色新了、名字还是旧的」。
 */
export async function refreshBotProfiles(): Promise<void> {
    const rows = (client.chat?.bots === undefined ? [] : await client.chat.bots()) as BotListRow[];
    const { bots, profiles } = projectionOf(rows);
    emit({ ...state, botProfiles: profiles, bots });
}

/** 活动流已经报过帧（含首帧）⇒ 此后 `running` 以它为准，不再看 `chat.list` 的初值 */
let activityLive = false;
let activityFeedUnsub: (() => void) | undefined;

/** 逐项比「房间 → 人数」，相同就不 emit（标题栏 / 侧栏都是窄订阅，不该为无变化重渲） */
function sameRunning(a: Record<string, number>, b: Record<string, number>): boolean {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) if (a[key] !== b[key]) return false;
    return true;
}

/**
 * 订阅**实例级活动**（谁在跑 / 几个作业在跑）。
 *
 * 为什么不用轮询：`chat.list` 要算全部房间的草稿 / 待答 / 末条时间，而这里只推已算好的
 * 快照；而且 turn 起停本来就是一个事件（服务端 `syncRunning`），没理由让界面猜。
 *
 * 老传输层没有这个能力（`subscribeActivity` 可选）：那就只靠 `chat.list` 的 `running`
 * 初值 —— 图标会停在 30s 前的样子，但不会错到报警。
 */
function watchActivityFeed(): void {
    if (activityFeedUnsub !== undefined) return;
    const subscribe = client.subscribeActivity;
    if (subscribe === undefined) return;
    activityFeedUnsub = subscribe.call(client, (frame) => {
        activityLive = true;
        const running: Record<string, number> = {};
        for (const row of frame.chats) if (row.botIds.length > 0) running[row.id] = row.botIds.length;
        const alerts = frame.alerts ?? [];
        if (
            sameRunning(state.running, running) &&
            state.activeJobs === frame.jobs &&
            sameAlerts(state.alerts, alerts)
        ) {
            return;
        }
        emit({ ...state, running, activeJobs: frame.jobs, alerts });
    });
}

/**
 * refresh 并发防乱序（2026-12-30）：多次 refresh 同时飞（轮询 / 事件 / 本地写后）时，
 * 服务端回包可能后发先至 —— 只让**最新一次发起**的结果落地，旧的晚到不能把新状态盖回去。
 * 被取代的调用方等最新那次落地再 resolve（它等的结果才是最新事实）。
 */
let refreshSeq = 0;
let latestRefresh: Promise<void> | undefined;

function refresh(opts: { keepError?: boolean } = {}): Promise<void> {
    const token = ++refreshSeq;
    const run = runRefresh(token, opts);
    latestRefresh = run;
    return run;
}

async function runRefresh(token: number, opts: { keepError?: boolean } = {}): Promise<void> {
    // 模型目录跟着同一趟回来（真源 model.yaml；界面不再自带 provider 表）：
    // 走 `diy.models.list`，与 chats / bots 共用同一条 RPC 连接
    const [chats, workRes, botRows, catalog] = await Promise.all([
        client.chat.list(),
        // 批 11 / u43：Work 列表从 works.list 取（不在 chat.list 里了）；老假客户端没这条通道当空表
        client.works?.list === undefined ? Promise.resolve({ works: [] }) : client.works.list(),
        // 老客户端 / 测试的假客户端可能还没有这条通道 —— 没有就当空表（房间照样列得出来）
        client.chat?.bots === undefined ? Promise.resolve([]) : client.chat.bots(),
        client.models.list(),
    ]);
    const works = workRes?.works ?? [];
    // 化身由服务端现算（名字从依附对象来，前端算不出来）——
    // 老客户端 / 测试的假客户端没有这条通道时容错成空表
    const { bots, profiles: botProfiles } = projectionOf((botRows ?? []) as BotListRow[]);
    // 内置「页面助手」会话（type=assistant）不进侧栏 / 所有房间 / 计数：
    // 状态字段照常进下面的各张表（悬浮头像读它们，批 26），但 `chats` 只放可见房间。
    const visibleChats = chats.filter((chat) => chat.type !== 'assistant');
    // 侧栏 ✎ 的初始值：不用打开过房间；本端改过的 owner 由 drafts 自己说了算
    drafts.seed(visibleChats);
    // 「最后活动」跟着同一次列表请求回来，不逐房间查（那会是 N+1）
    const lastActivity: Record<string, number> = {};
    for (const chat of chats) {
        if (typeof chat.lastActivityAt === 'number') lastActivity[chat.id] = chat.lastActivityAt;
        // 本地刚从会话流抬起来的时刻比服务端投影新（消息刚到、`/chats` 还没算）—— 别盖回去
        const local = state.lastActivity[chat.id];
        if (local !== undefined && local > (lastActivity[chat.id] ?? 0)) lastActivity[chat.id] = local;
    }
    // 待答提问：同一次列表请求回来（服务端一次算好，别逐房间问）
    const serverPendingAsks: Record<string, number> = {};
    for (const chat of chats) {
        if (typeof chat.pendingAsks === 'number' && chat.pendingAsks > 0) {
            serverPendingAsks[chat.id] = chat.pendingAsks;
        }
    }
    // 只有当前房间（且流已热身）由流说了算；离开过的房间必须交回服务端 —— 那份本地值
    // 在切走时就跟着订阅一起冻住了，继续本地优先会让 ? 永久亮着。规则见 pendingAsk.ts
    const liveChatId = activityChatId !== '' && warmChats.has(activityChatId) ? activityChatId : '';
    /*
     * 当前房间：侧栏投影（chat.list，30s 一次）与房间会话流各算一套 ask —— 两边对不上
     * 就是有一边漏了事件（流静默卡死 / 快照与流之间的缺口）。以服务端快照为准重拉一次，
     * 让两边收敛到同一份事实上（症状：侧栏有 ask 图标，进聊天却什么都没有，刷新才对）。
     */
    // 只对 chat.list 投影里有一行的房间对账（worker 会话不在 chat.list 里，服务端这份没有它，
    // 拿它当 0 会在 worker 有待答提问时每 30s 白重拉一次）。
    if (liveChatId !== '' && chats.some((chat) => chat.id === liveChatId)) {
        const liveStore = conversations.get(liveChatId);
        const liveCount = liveStore?.get().asks.length;
        if (liveStore !== undefined && liveCount !== undefined && liveCount !== (serverPendingAsks[liveChatId] ?? 0)) {
            liveStore.reload();
        }
    }
    const pendingAsks = mergePendingAsks(serverPendingAsks, state.pendingAsks, liveChatId);
    // 题干（侧栏 ? 的 tooltip）：与计数同一次请求回来；没题干的老服务端就不给，tooltip 退回只说个数
    const serverAskTitles: Record<string, string[]> = {};
    for (const chat of chats) {
        const titles = chat.pendingAskTitles;
        if (Array.isArray(titles) && titles.length > 0) serverAskTitles[chat.id] = titles;
    }
    // 在跑成员数：活动流接过之后**以流为准**（它只在变化时发，但每次都是全实例快照）；
    // 还没接上（首屏 / 老传输层）才用列表里那份初值 —— 否则每 30s 的刷新会把
    // 流刚报的「刚开跑」盖回旧值
    const running: Record<string, number> = activityLive ? state.running : {};
    if (!activityLive) {
        for (const chat of chats) {
            if (typeof chat.running === 'number' && chat.running > 0) running[chat.id] = chat.running;
        }
    }
    const pendingAskTitles: Record<string, string[]> = { ...serverAskTitles };
    // 排队中的投递：**只有列表这一个来源**（30s 轮询，没有活动流）。慢一档但够看 ——
    // 它表达的是“马上要动”，不是“正在动”（正在动的有活动流实时推）
    const queued: Record<string, number> = {};
    for (const chat of chats) {
        if (typeof chat.queued === 'number' && chat.queued > 0) queued[chat.id] = chat.queued;
    }
    // 未读：同一次列表请求回来（服务端一条 GROUP BY 算完全实例）
    const unread: Record<string, number> = {};
    for (const chat of chats) {
        if (typeof chat.unread === 'number' && chat.unread > 0) unread[chat.id] = chat.unread;
    }
    // 上一轮出错的成员数：侧栏图标变红（与三级表格同源，不自己再算）
    const broken: Record<string, number> = {};
    for (const chat of chats) {
        if (typeof chat.broken === 'number' && chat.broken > 0) broken[chat.id] = chat.broken;
    }
    // 未送达：同一次列表请求回来（服务端按成员收敛到最新一条投递）
    // 当前房间的题干以流为准（服务端那份可能落后几十秒）
    const liveTitles = liveChatId === '' ? undefined : state.pendingAskTitles[liveChatId];
    if (liveChatId !== '' && liveTitles !== undefined) pendingAskTitles[liveChatId] = [...liveTitles];
    const rawUrl = addressSync && typeof window !== 'undefined' ? parseAddress(window.location.pathname) : undefined;
    // `/chat/<sessionId>` 直达 worker 会话：那条房间不在 chat.list 里，按地址向服务端取一行
    const extraChats = await extraChatsFor(rawUrl ?? state.address, visibleChats, works);
    const address = resolveAddress(visibleChats, works, extraChats);
    if (token !== refreshSeq) {
        // 已经被更晚发起的一次刷新取代：等它落地（它才是最新事实），不用旧结果盖掉它
        await latestRefresh?.catch(() => undefined);
        return;
    }
    // 用户 2026-11-28 裁：**不兜底**。没设默认就是没有 —— 界面显示「未设置」，
    // 建实体时不带模型，不再悄悄用「第一个可用模型」顶替（那会让配置页与 bot 处两个口径）。
    const defaultModelKey = catalog.defaultModelKey ?? '';
    const visionModelKey = catalog.visionModelKey ?? '';
    emit({
        ...state,
        providers: catalog.providers,
        visionModelKey,
        modelSetup: {
            configured: catalog.configured,
            modelConfigPath: catalog.modelConfigPath,
            snapshotMissing: catalog.snapshotMissing,
        },
        defaultModelKey,
        chats: visibleChats,
        works,
        extraChats,
        lastActivity,
        pendingAsks,
        pendingAskTitles,
        running,
        queued,
        unread,
        broken,
        botProfiles,
        bots,
        loaded: true,
        // 地址没变就沿用旧引用：`useAddress()` 的快照就是它，同值换新对象等于给整张侧栏
        // 发一次「变了」的信号。`pickAddress` 多数分支会给旧对象，但 fallback / 首屏那条
        // 每次都新建，所以在这里兜住。
        address: sameAddress(state.address, address) ? state.address : address,
        // 实体页的地址里是**实体 id**（项目名）；项目页反查回 dir bot 房
        selectedId: chatOfEntityAddress(address, visibleChats)?.id ?? (address.page === DEFAULT_PAGE ? address.id : ''),
        // 轮询成功不该抹掉用户还没看到的错误（改名失败这类和「服务端在不在」无关）
        error: opts.keepError === true ? state.error : undefined,
    });
    // 地址栏对齐内存里的真相：首屏从 `/` 落到第一个房间、旧链接里的房间已被删 ——
    // 这两种都该把地址栏改写成真正在看的位置（replace，不往历史里堆一条）
    writeAddress(address, true);
}

// ─── 首屏连接：失败就一直退避重试 ────────────────────────────────────
//
// 之前只试一次：dev 脚本先起 UI、后起 API（tsx 冷启动要几秒），页面先加载就
// 永久停在"连接 diy 后端…"，后端起来了也不会自己接上，只能手动刷新。
//
// 重试策略：0.5s 起步翻倍、5s 封顶；另外窗口重新可见 / 网络恢复时立刻补一次
// （最常见的就是切回标签页时后端已经重启完了）。
let bootTimer: ReturnType<typeof setTimeout> | undefined;
let bootAttempt = 0;

function scheduleBootstrapRetry(delayMs?: number): void {
    if (bootTimer !== undefined) return;
    const delay = delayMs ?? Math.min(5_000, 500 * 2 ** Math.min(bootAttempt, 4));
    bootAttempt += 1;
    bootTimer = setTimeout(() => {
        bootTimer = undefined;
        void runBootstrap();
    }, delay);
}

/** 目录名 → dir bot 名（路径末段；没有就用「项目」） */
function projectNameOfDir(dir: string): string {
    const trimmed = dir.replace(/[\\/]+$/, '');
    const base = trimmed.split(/[\\/]/).pop() ?? '';
    return base.trim() === '' ? '项目' : base.trim();
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function runBootstrap(): Promise<void> {
    try {
        await refresh();
        bootAttempt = 0;
        // 连上之后就开始盯着别的房间（只盖当前房间的是 watchActivity 那条 SSE）
        startChatsPoll();
        // 全实例「谁在跑 / 几个作业在跑」：一条流，切页 / 切房间都不重订
        watchActivityFeed();
    } catch (error) {
        // loaded 保持 false：界面继续显示"连接中"并带上失败原因，而不是变成半死的空壳
        emit({ ...state, error: messageOf(error) });
        scheduleBootstrapRetry();
    }
}

/** 已经连上之后再失败（后端重启）：留着现有界面，同样排队重试 */
function bootstrapIfNeeded(): void {
    if (bootTimer !== undefined) return;
    if (state.loaded) return;
    void runBootstrap();
}

// ─── 别的房间有新消息：轻轮询 ───────────────────────────
//
// `watchActivity` 只盖住**当前**房间（那是 SSE）。别的房间来了消息，壳收不到任何东西：
// 侧栏停在几小时前，非得手动刷新才更新。`/api/chats` 一次聚合（服务端算 lastActivityAt），
// 50 个房间也是毫秒级 —— 30s 拉一遍的代价可以忽略。
//
// 两个前提：已连上（没连上时 runBootstrap 自己在重试，别叠两层轮询）、页面可见
// （后台标签页每 30s 打一次接口纯属浪费，而且没人看）。

const CHATS_POLL_MS = 30_000;
let pollTimer: ReturnType<typeof setInterval> | undefined;

/** 静默刷新：失败不写 error（后端重启时每 30s 弹一条错误太吵；连不上的判定归 runBootstrap） */
function refreshQuietly(): void {
    void refresh({ keepError: true }).catch(() => undefined);
}

function startChatsPoll(): void {
    if (pollTimer !== undefined || typeof window === 'undefined') return;
    pollTimer = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        refreshQuietly();
    }, CHATS_POLL_MS);
}

let hooksInstalled = false;

/** 事件兜底：切回标签页 / 网络恢复时补一次（后端重启最常见的就是这两种时机） */
function installBootstrapHooks(): void {
    if (hooksInstalled || typeof window === 'undefined') return;
    hooksInstalled = true;
    window.addEventListener('online', () => {
        // 断网期间最可能来了消息：先把列表补一次，再谈要不要重连
        if (state.loaded) {
            refreshQuietly();
            resyncActiveConversation();
        }
        bootstrapIfNeeded();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (state.loaded) {
            refreshQuietly();
            resyncActiveConversation();
        }
        bootstrapIfNeeded();
    });
}

/**
 * 当前房间的会话快照重拉（切回标签页 / 网络恢复时用）。
 *
 * 后台标签页的计时器会被浏览器节流，汇总着醒过来时流可能已经静默断了（半开连接 / 睡死）：
 * 光靠 StreamHub 的巡检要等下一拍，切回来的那一刻先拉一次快照，界面立刻是对的。
 */
function resyncActiveConversation(): void {
    if (activityChatId === '') return;
    conversations.get(activityChatId)?.reload();
}

/**
 * 宿主装配用：把 store 拉起来（幂等）。
 *
 * App 挂载时自己会调一次，但宿主可能要在 App 之外先读房间列表 —— 工作台就是：
 * 它得先知道「有哪些房间」才知道该开哪一页，而那一刻 App 还没人挂。等 App 触发
 * 就成了死锁（不 loaded 不渲染页，不渲染页没人 bootstrap）。
 *
 * `syncAddress: false` = 别碰地址栏：位置同步是 App 的职责（它的 URL 就是路由），
 * 宿主的壳自己管地址。
 */
export function bootstrapStore(options?: { syncAddress?: boolean }): void {
    if (options?.syncAddress === false) addressSync = false;
    actions.bootstrap();
}

/*
 * `modelArg()` 已删（2026-12-11，u248）：建任务 / 建项目不再收 `modelKey` ——
 * 模型只有一条路（`bots.setModel`）。原来这个辅助函数的作用是「空串一律不发」，
 * 而服务端那个 handler 本来也没落过它，等于在为一个不存在的字段做防护。
 */

export const actions = {
    /**
     * 改某个 bot 的模型 / 推理强度（2026-12-09：`bots` 行就是它的全部配置）。
     *
     * 写完重拉会话 —— 服务端已经把新模型推给已建 session，这里同步界面上的「实际模型」
     * （否则 chip 要等下一次面板刷新才变）。
     */
    async setBotModel(
        botId: string,
        patch: { modelKey?: string | null; reasoningEffort?: string | null },
    ): Promise<void> {
        // 只传真要改的那一个列：`modelKey` 不传 = 不动（只改 effort 时就用不着把模型清掉）
        await client.chat.setModel({
            botId,
            ...(patch.modelKey === undefined ? {} : { modelKey: patch.modelKey }),
            ...(patch.reasoningEffort === undefined ? {} : { reasoningEffort: patch.reasoningEffort }),
        });
        const chatId = state.bots[botId]?.homeChatId;
        if (chatId !== undefined) await actions.refreshSessions(chatId);
        await refreshBotProfiles();
    },

    bootstrap(): void {
        // 首屏：连不上后端就一直退避重试，直到成功（见 runBootstrap）
        if (bootTimer !== undefined) return;
        void runBootstrap();
        installBootstrapHooks();
        installAddressHooks();
    },

    /**
     * 导航 —— **唯一**的页面切换入口。侧栏点击、代码跳转、浏览器前进后退全汇到这里。
     *
     * `replace` 用于「不是用户主动换位置」的场合（首屏对齐、浏览器回退、目标已不存在），
     * 否则 `pushState` 会把历史堆满 —— 用户按一次返回还在同一个房间。
     */
    navigate(target: NavAddress, opts: { replace?: boolean } = {}): void {
        if (sameAddress(state.address, target)) return;
        // 目标不存在（别人贴来的旧链接 / 刚被删的房间 / 未注册的页）→ 落到第一个房间。
        // 首屏 chats 还没加载时不判 —— 那时「不存在」只是因为还没拉回来。
        const normalized = canonicalEntityAddress(resolveLegacyWorkAddress(target, state.works), state.chats);
        const knownEmpty = state.chats.length === 0 && state.works.length === 0;
        const next =
            !knownPage(normalized.page) ||
            (!knownEmpty && !isKnown(normalized, state.chats, state.works, state.extraChats))
                ? fallbackAddress(state.chats)
                : normalized;
        if (next.id === '' || sameAddress(state.address, next)) return;
        writeAddress(next, opts.replace === true);
        // 房间反解成容器 id（项目页 → dir bot 房）
        const selectedId = chatOfEntityAddress(next, state.chats)?.id ?? (next.page === DEFAULT_PAGE ? next.id : '');
        const chatId = selectedId;
        // 切走前把输入框里还没写出去的字立即落盘（防抖计时器可能还差几百毫秒）
        void drafts.flush(state.selectedId === '' ? undefined : state.selectedId);
        // 只让当前房间订着话题，其余退订。连接是共用的（一条就够），这里省的是**事件**：
        // 看过的房间不该还在往这条连接上推东西
        for (const [id, store] of conversations) {
            if (id !== chatId) store.dispose();
        }
        emit({ ...state, address: next, selectedId });
        watchActivity(chatId);
    },

    /**
     * 打开一个**刚建出来**的实体（工作流 run 起完 / 任务建完）：**先刷新房间列表再导航**。
     *
     * 为什么不能直接 `navigate`：它会把地址拿去 `state.chats` 反查容器（`isKnown`），
     * 查不到就当坏地址**静默落回第一个房间**。而刚起的 run 的 chat 要等服务端列表
     * 下一次回来才在列表里（慢的时候是 30s 轮询）—— 于是「建完跳过去」的实际观感是
     * 「命令发出去了，但页面还在原地」（2026-12-05 用户报的就是这个）。
     *
     * 刷新失败也照样跳：地址先对，页自己会去查它要的数据（比停在原地让人猜好）。
     */
    openEntity(target: NavAddress): Promise<void> {
        return refresh({ keepError: true })
            .catch(() => undefined)
            .then(() => actions.navigate(target));
    },

    /** 兼容旧名：`select(chatId)` == 导航到那个 chat 页。调用点有二十多处，先留着 */
    select(id: string): void {
        const chat = chatOf(id);
        if (chat !== undefined) {
            actions.navigate(entityAddressOf(chat));
            return;
        }
        // Work（task）没有自己的页：点它 = 回到所属项目的 dir bot 页（2026-12-28 去聚焦）
        if (state.works.some((work) => work.id === id)) {
            void actions.openWork(id);
            return;
        }
        actions.navigate(chatAddressOf({ id }));
    },

    /** 改名。空名字 = 不提交（名字是侧栏唯一能认出容器的东西）；失败把原因亮出来，别静默 */
    renameChat(id: string, name: string): Promise<void> {
        const next = name.trim();
        if (next === '') return Promise.resolve();
        return updateEntityOf(id, { name: next })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `改名失败：${messageOf(error)}` });
            });
    },

    /**
     * 任务状态（chat.data.status）：只改这一个键，别的 data 不动。
     *
     * 关闭时顺手盖 `closedAt`：「已关闭」表按它倒序。重开时传 `null` ——
     * `BotRuntime.update` 把 null 当删除，老数据里那个时刻也不该留成脏值。
     * 时刻只在这里盖：CLI / 手改 data 直接改 status 不会带时间（表里显示「—」），
     * 这是有意的 —— 枚举归 UI，不把任务语义塞进通用的 actor。
     */
    setChatStatus(id: string, status: WorkStatus): Promise<void> {
        return updateEntityOf(id, {
            data: {
                status,
                closedAt: status === 'closed' ? Date.now() : null,
            },
        })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `改状态失败：${messageOf(error)}` });
            });
    },

    /**
     * 删容器（服务端是硬删，项目会连带它的任务）。
     * 删完要把选中项和会话池一起收拾：留着指向已删房间的 selectedId，界面会停在
     * 「左侧选择一个容器」还找不到原因（那个 id 已经不存在了）。
     */
    deleteChat(id: string): Promise<void> {
        return removeEntityOf(id)
            .then((result) => {
                const gone = new Set(result.deleted ?? [id]);
                for (const chatId of gone) {
                    conversations.get(chatId)?.dispose();
                    conversations.delete(chatId);
                }
                // 看的那间被删了 → 退掉它的活动订阅（store 已 dispose，别留着 listener）
                if (gone.has(activityChatId)) watchActivity('');
                const selectedId = gone.has(state.selectedId) ? '' : state.selectedId;
                // 看的那间被删了 → 地址也清空，交给紧随其后的 refresh 落回第一个
                const address = gone.has(state.address.id) ? addressOf(DEFAULT_PAGE, '') : state.address;
                const sessions = { ...state.sessions };
                for (const chatId of gone) delete sessions[chatId];
                emit({ ...state, address, selectedId, sessions });
                return refresh();
            })
            .catch((error: unknown) => {
                emit({ ...state, error: `删除失败：${messageOf(error)}` });
            });
    },

    /**
     * 改 chat.data 的若干键（任务描述 / 正文…）：`null` = 删除该键。
     * 抛错给调用方（侧面板要保留未保存内容并提示），同时亮全局错误。
     */
    updateChatData(id: string, data: Record<string, unknown>): Promise<void> {
        return updateEntityOf(id, { data })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `保存失败：${messageOf(error)}` });
                throw error;
            });
    },

    /**
     * 任务级工作流（批 24）：启用工作 / 切换工作流 / 关闭工作（`flowId: null`）。
     *
     * 为什么不能只发 `works.update`：工作流条读的是 store 里的 chat（`data.flowId`），
     * 写完后若不立刻 `refresh()`，条要等房间列表的 30s 轮询才变（2026-12-24 lab 实测
     * 「点了启用工作很久没反应」）。
     */
    setWorkFlow(id: string, flowId: string | null): Promise<void> {
        return client.works
            .update({ id, flowId })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `改工作流失败：${messageOf(error)}` });
                throw error;
            });
    },

    /** 任务级审批挡覆写（批 24 v3）：'auto' | 'human' | null（null = 跟随全局默认）；写后重拉房间列表 */
    setWorkApprovalMode(id: string, approvalMode: 'auto' | 'human' | null): Promise<void> {
        return client.works
            .update({ id, approvalMode })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `改审批挡失败：${messageOf(error)}` });
                throw error;
            });
    },

    /**
     * 给某个房间的 bot 换模型。
     *
     * 老实现走的是 `chats.update({ modelKey })` —— 而服务端那个 handler 从来**没落过**
     * modelKey（只认 name / data），所以它一直是空操作。一房一 bot 之后 bot id 就是房间 id，
     * 直接走 `bots.setModel`（2026-12-11，u248）。
     */
    setChatModel(id: string, modelKey: string): void {
        void actions.setBotModel(id, { modelKey }).catch(() => undefined);
    },

    /**
     * 改缺省模型（写 `model.yaml` 的 `defaultModel`）。
     *
     * 以前只写本端 localStorage —— 服务端不知道，重开 / 换机器就没，而且界面的「缺省模型」
     * 与真正发请求用的缺省会变成两条口径。现在跟配置页的箭头走同一条 RPC。
     * 写完 `refreshCatalog` 拉回新的缺省（旧会话各自快照了模型，不受影响）。
     */
    setDefaultModel(modelKey: string): void {
        const save = client.models?.saveDefaultModel;
        if (save === undefined) return;
        void save.call(client.models, modelKey === '' ? null : modelKey).then(
            () => refreshCatalog(),
            (error: unknown) => emit({ ...state, error: `保存默认模型失败：${messageOf(error)}` }),
        );
    },

    /**
     * 点「新建项目」：**直接**弹系统目录选择器，选完目录就建（2026-12-29 u76）。
     *
     * 不再先开一个自己的占位弹窗（用户：那就是多一步）；取消 = 静默无事发生，
     * 真失败（不支持 / 选目录失败）写 state.error 走现有的错误条。
     */
    async createProjectFromPicker(): Promise<void> {
        let picked: { dir: string | null; reason?: string };
        try {
            picked = await client.projects.pickDirectory('选择目录（新建 dir bot）');
        } catch (error) {
            emit({ ...state, error: `选择目录失败：${messageOf(error)}` });
            return;
        }
        if (picked.dir === null || picked.dir === '') {
            if (picked.reason !== undefined && picked.reason !== 'cancelled') {
                emit({
                    ...state,
                    error:
                        picked.reason === 'unsupported'
                            ? '当前环境不支持系统目录选择器'
                            : `选择目录失败：${picked.reason}`,
                });
            }
            return;
        }
        await actions.createProject({ name: projectNameOfDir(picked.dir), dir: picked.dir }).catch(() => undefined);
    },

    createProject(input: { name: string; dir: string }): Promise<void> {
        return client.projects
            .create({ name: input.name, dir: input.dir })
            .then((chat) => actions.openEntity(entityAddressOf(chat)))
            .catch((error: unknown) => {
                emit({ ...state, error: `新建 dir bot 失败：${messageOf(error)}` });
                throw error;
            });
    },

    /**
     * 新建任务：名字由调用方给（对话框），缺省「新任务 N」由 UI 算。
     *
     * 失败会 rethrow（同时也写 state.error）：对话框要靠这个信号决定「描述草稿清不清」——
     * 建任务失败还清掉草稿，等于把用户写的一大段话丢了一次。
     */
    createWork(
        projectId: string,
        name: string,
        workItems: Array<{ workitem: string; priority: 'P0' | 'P1' | 'P2' | 'P3' }>,
    ): Promise<void> {
        const project = chatOf(projectId);
        const trimmed = name.trim();
        const items = workItems
            .map((entry) => ({ workitem: entry.workitem.trim(), priority: entry.priority }))
            .filter((entry) => entry.workitem !== '');
        if (trimmed === '' || items.length === 0) return Promise.resolve();
        return client.works
            .create({
                projectId,
                title: trimmed,
                workItems: items,
                ...(typeof project?.dir === 'string' ? { dir: project.dir } : {}),
            })
            .then((chat) => actions.openEntity(entityAddressOf(chat)))
            .catch((error: unknown) => {
                emit({ ...state, error: `新建任务失败：${messageOf(error)}` });
                throw error;
            });
    },

    /**
     * 打开一个**不在侧栏列表里**的可路由会话（worker Session 等）：
     * 先向服务端取一行（`chat.get`），再导航到 `/chat/<id>`。
     */
    openLinkedChat(id: string): Promise<void> {
        return fetchExtraChat(id).then((chat) => {
            if (chat === undefined) return;
            emit({ ...state, extraChats: [chat] });
            actions.navigate(addressOf(DEFAULT_PAGE, id));
        });
    },

    /**
     * 打开一个 Work：回到所属项目的 dir bot 页（Work 页 2026-12-28 删除；
     * 2026-12-28 u80 去聚焦后不再有 works.focus —— 只是导航）。
     */
    openWork(id: string): Promise<void> {
        const work = state.works.find((item) => item.id === id) as unknown as Record<string, unknown> | undefined;
        const projectId = typeof work?.['projectId'] === 'string' ? (work['projectId'] as string) : '';
        if (projectId !== '') actions.navigate(addressOf('project', projectId.replace(/^proj:/, '')));
        return Promise.resolve();
    },

    /**
     * 改 Work 标题 / 状态：写后 refresh 让 works / chats 同步。
     */
    updateWork(
        id: string,
        patch: {
            title?: string;
            status?: 'open' | 'closed';
        },
    ): Promise<void> {
        return client.works
            .update({ id, ...patch })
            .then(() => refresh())
            .catch((error: unknown) => {
                emit({ ...state, error: `保存 Work 失败：${messageOf(error)}` });
                throw error;
            });
    },

    /** 立刻重拉房间 / Work 列表（RPC 写完后让界面立即反映，不等轮询） */
    refresh(): Promise<void> {
        return refresh({ keepError: true });
    },

    /** 拉一次某个房间的上下文概况（面板打开 / 定时刷新时用） */
    refreshSessions(chatId: string): void {
        if (client.sessions === undefined) return;
        void client
            .sessions(chatId)
            .then((list) => emit({ ...state, sessions: { ...state.sessions, [chatId]: list } }))
            .catch(() => undefined);
    },

    /**
     * 发起一次压缩（Work #348：找回记忆 / 摘要都直接压）。
     *
     * 这里**不刷 sessions** —— 压完的结论由会话消息里下发的事实来。
     * 进展看会话里的自查指令消息与压缩结论卡。
     */
    compactSession(
        chatId: string,
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' } = {},
    ): Promise<CompactOutcome | null> {
        if (client.compact === undefined) return Promise.resolve(null);
        return client.compact(chatId, botId, options).catch(() => null);
    },

    /** 压缩对比预测（只读，不产生状态）：不压缩下一请求 vs 当前压缩选项整体 */
    estimateCompact(
        chatId: string,
        botId: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' } = {},
    ): Promise<CompactEstimate | null> {
        if (client.compactEstimate === undefined) return Promise.resolve(null);
        return client.compactEstimate(chatId, botId, options).catch(() => null);
    },
};

/**
 * 代码级导航（与 `actions.navigate` 同一实现）。
 *
 * 单独导出而不是把整个 `actions` 露出去：view / 插件只需要「去某个位置」，不需要
 * 改名、删房、压上下文那些。接口面越小，越不容易被当成内部实现来依赖。
 */
export function navigate(target: NavAddress, options: { replace?: boolean } = {}): void {
    actions.navigate(target, options);
}

/**
 * 打开一个**刚建出来**的实体（起完工作流 / 建完任务）：先刷新列表再导航。
 *
 * 与 `navigate` 的区别只有「先拉一次房间列表」这一件事，但那件事是必须的 ——
 * 列表里还没有这个容器时，`navigate` 会把它当坏地址静默吞掉（理由见 `openEntity`）。
 */
export function openEntity(target: NavAddress): Promise<void> {
    return actions.openEntity(target);
}

/** 打开一个 Work：回到所属 dir bot 页（Work 页 2026-12-28 删除；去聚焦后不写任何指针） */
export function openWork(id: string): Promise<void> {
    return actions.openWork(id);
}

/** 打开一个不在侧栏列表里的可路由会话（worker Session 等）—— `/chat/<sessionId>` 直链 */
export function openLinkedChat(id: string): Promise<void> {
    return actions.openLinkedChat(id);
}

/**
 * 任务级工作流（批 24）：启用 / 切换 / 关闭（`flowId: null`）。写后重拉房间列表，
 * 返回的 promise 解析时工作流条已是新状态（不等 30s 轮询）。
 */
export function setWorkFlow(id: string, flowId: string | null): Promise<void> {
    return actions.setWorkFlow(id, flowId);
}

/** 任务级审批挡覆写（'auto' / 'human' / null=跟随全局）；写后重拉房间列表。 */
export function setWorkApprovalMode(id: string, approvalMode: 'auto' | 'human' | null): Promise<void> {
    return actions.setWorkApprovalMode(id, approvalMode);
}
