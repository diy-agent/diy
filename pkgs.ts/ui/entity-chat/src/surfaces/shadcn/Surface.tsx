// Surface.tsx —— shadcn 面：**不引 chat 框架的 runtime**，只用 @diy-agent/ui-shadcn 的组件层。
//
// 分组语义在 chat-core.buildTimeline、状态在 ConversationStore；这里只写「怎么画」。
// 与 astryx 面的关系：两面共用 shared.ts 的纯映射（工具行 target / parts 分组）与
// components/ 里的业务件（AskCard / BotAvatar / Markdown / RunningIndicator …），
// 差别只在「用谁的组件拼外壳」。
//
// 2026-11-25：从「全裸 Tailwind」收敛到官方会话形态 ——
//   · 消息 → `Message` / `MessageAvatar` / `MessageHeader`，气泡 → `Bubble`；
//   · 输入区 → `InputGroup` / `InputGroupTextarea` / `InputGroupAddon`；
//   · 滚动 → `MessageScroller`（autoScroll + scrollAnchor），**不再是手写的贴底跟随 + 补窗**；
//   · 字号回到 `text-xs` / `text-sm` 两档（不再 `text-[13px]` 这种任意值）。
// 规范见仓根 `DESIGN.md`；改这里之前先看它。
//
// 唯一保留的手写元素是 `MentionMenu` 的 `<ul>/<li>/<button role="option">`：
// 它是 listbox 语义（role=option + aria-selected + 键盘上下选），而 `Button` 自带 role/样式
// 会与 option 语义打架；这里手写是为了可访问性，不是因为组件层不够用。

import { Hourglass } from 'lucide-react';
import * as React from 'react';


import { buildTimeline, type AttachmentRef, type TimelineEntry } from '@diy-agent/chat-core';
import {
    botDisplayName,
    canManualRetry,
    sourceLabelOf,
    type ErrorFacts,
    type EventSource,
} from '@diy-agent/chat-core';

import {
    Bubble,
    BubbleContent,
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
    Message,
    MessageAvatar,
    MessageContent,
    MessageHeader,
    MessageScroller,
    MessageScrollerButton,
    MessageScrollerContent,
    MessageScrollerItem,
    MessageScrollerProvider,
    MessageScrollerViewport,
    useMessageScroller,
    Marker,
    MarkerContent,
    Textarea,
} from '@diy-agent/ui-shadcn';


import { AskCard } from '../../components/AskCard';
import { TraceLedger } from '../../components/TraceLedger';
import { NextRequestView } from '../../components/NextRequestView';
import { DEFAULT_CONVERSATION_VIEW, type ConversationView } from '../../view';
import { AuthorName } from '../../components/AuthorName';
import { ScopeBadge } from '../../components/ScopeBadge';
import { OriginTag } from '../../components/OriginTag';
import { takeLocate } from '../../originLocate';
import { AttachmentsRow } from '../../components/AttachmentsRow';
import { MessageAttachments } from '../../components/MessageAttachments';
import { UserMessageText } from '../../components/SkillCitation';
import { useComposerAttachments } from '../../components/useComposerAttachments';
import { acceptsImages, modelLabel } from '../../models';
import { CopyButton } from '../../components/CopyButton';
import { BotAvatar } from '../../components/BotAvatar';
import { flashAskCardWhenRendered, registerAskJumper } from '../../askJump';
import { openLinkInNewWindow } from '../../links';
import { ErrorBar } from '../../components/ErrorBar';
import { ErrorCard, ORIGIN_LABEL } from '../../components/ErrorCard';
import { JobCard } from '../../components/JobCard';
import { CompactRequestCard, CompactResultCard } from '../../components/CompactCard';
import { Markdown } from '../../components/Markdown';
import { ChatStatusBar } from '../../components/ChatStatusBar';
import { RetryButton } from '../../components/RetryButton';
import { LiveStatusLine } from '../../components/LiveStatusLine';
import { useDraft } from '../../drafts';
import { useSkills } from '../../skills';
import { mentionIdsOf, setComposerMentions } from '../../composerMentions';
import { useMentionCandidates } from '../../mentions';
import {
    actions,
    conversationOf,
    diy2,
    openEntity,
    useBotProfiles,
    useProviders,
    useQueuedOf,
    useChats,
    useVisionModelKey,
    useStore,
    useBots,
} from '../../store';
import { addressOf } from '../../address';
import {
    ChatViewComposer,
    ChatViewProvider,
    RawItemsContext,
    ThreadViewport,
    type ChatViewPorts,
} from '@diy-agent/agent-ui-shadcn';
import type { Item } from '../../model';
import type { FenceAction } from '../../extensions/fences';

/**
 * 围栏渲染器里的 UI 操作（A2UI 按钮等）→ 当作一条人消息发回房间。
 *
 * 形状是通用的 `{name, context}`（见 extensions/fences.tsx）；这里把它拍成一句给 bot 读的话
 * （带 context 的 JSON），下一轮 bot 可以据此回 `updateComponents` / `updateDataModel`。
 * 没有 chatId（预览件）就没有回调。
 */
function fenceActionSender(chatId: string | undefined): ((action: FenceAction) => void) | undefined {
    if (chatId === undefined) return undefined;
    return (action) => {
        const context = JSON.stringify(action.context ?? {});
        void conversationOf(chatId).send(`（UI 操作）${action.name} ${context}`);
    };
}

/** 过程组里的 Markdown 端口：legacy 链接策略挂上（其余透传） */
const ChatViewMarkdown: NonNullable<ChatViewPorts['Markdown']> = (props) => (
    <Markdown {...props} onLinkClick={openLinkInNewWindow} />
);

export function ShadcnSurface({
    targetId,
    composerExtras,
    composerAbove,
    locate,
    view,
}: {
    targetId: string;
    /** 会话区看哪一面（缺省「对话」）；由宿主（工作台的区域视图）给，理由见 `../../view.ts` */
    view?: ConversationView;
    composerExtras?: React.ReactNode;
    /** 输入框**上方**的块（工作流：bot 参数卡） */
    composerAbove?: React.ReactNode;
    /** 外部定位：滚到某条消息并高亮（工作流左栏点工作卡 → 右栏对应轮次） */
    locate?: { itemId: string; seq: number } | undefined;
}) {
    const shell = useStore();
    // 「对话 / 执行」看哪一面（u30）。**由宿主给**（工作台的两个区域视图），不在这里存状态。
    const conversationView = view ?? DEFAULT_CONVERSATION_VIEW;
    // 这个房间自己的排队数（`queued` / `delivering`）。聊天窗口是**事实的来源**：
    // 侧栏那颗沙漏、标题栏那颗 queued 胶囊都是它的投影 —— 所以这里也得有，
    // 否则用户看得见「别处在排队」却在自己正在看的窗口里找不到原因（用户 2026-11-27）。
    const queued = useQueuedOf(targetId);
    const conversation = conversationOf(targetId);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);

    const providers = useProviders();
    const bots = useBots();
    const chatViewPorts = React.useMemo<ChatViewPorts>(() => {
        const fenceAction = fenceActionSender(targetId);
        return {
            authorName: (author) =>
                author === undefined ? 'bot' : botDisplayName(bots, author.id, targetId, author.name),
            modelLabel: (modelKey) => modelLabel(providers, modelKey),
            originLabel: (origin) => ORIGIN_LABEL[origin],
            loadReasoning: (botId, turn) =>
                fetch(`/api/reasoning?bot=${encodeURIComponent(botId)}&turn=${String(turn)}`).then((response) =>
                    response.ok ? response.text() : Promise.reject(new Error('no')),
                ),
            loadToolOutput: async ({ id, bytes }) => {
                const url = `/api/tool-output?call=${encodeURIComponent(id)}`;
                if ((bytes ?? 0) > 2 * 1024 * 1024) {
                    window.open(url, '_blank', 'noopener');
                    return '[原文超过 2 MB，已在新窗口打开]';
                }
                return (await fetch(url)).text();
            },
            readAttachment: (ref) =>
                conversation.readAttachment?.(ref) ?? Promise.reject(new Error('当前后端不支持附件')),
            ...(fenceAction === undefined ? {} : { fenceAction }),
            takeLocate,
            registerAskJumper: (jumper) => {
                registerAskJumper('shadcn', jumper);
                return () => registerAskJumper('shadcn', undefined);
            },
            flashAskCard: flashAskCardWhenRendered,
            Markdown: ChatViewMarkdown,
            MessageAttachments,
            JobCard,
            CompactResultCard,
            ErrorCard,
            AskCard,
            UserMessageText,
            BotAvatar,
            ScopeBadge,
            OriginTag,
            RetryButton,
        };
    }, [targetId, providers, bots, conversation]);

    const draft = useDraft(targetId, 'composer');
    const skills = useSkills(targetId);
    const mentionCandidates = useMentionCandidates(targetId);
    const attachments = useComposerAttachments(conversation, targetId);
    const chats = useChats();
    const visionModelKey = useVisionModelKey();
    const botProfiles = useBotProfiles();
    const chat = chats.find((item) => item.id === targetId);
    const modelKeyOfChat = botProfiles.find((profile) => profile.id === chat?.botId)?.modelKey ?? '';
    const visionKey = visionModelKey !== '' ? visionModelKey : modelKeyOfChat;
    const noVision = attachments.items.length > 0 && !acceptsImages(providers, visionKey);
    const reportMentions = React.useCallback(
        (text: string) => setComposerMentions(targetId, mentionIdsOf(text, mentionCandidates)),
        [targetId, mentionCandidates],
    );

    // 停某个成员：入口在「那一轮的底行」（房间状态条不再重复谁在跑）
    const stopBot = React.useCallback((botId: string) => conversation.stop(botId), [conversation]);

    const entries = React.useMemo(
        () =>
            buildTimeline(state.items, state.deliveries, shell.bots, {
                speaking: state.speaking,
                asks: state.asks,
                answered: state.answered,
                turns: state.turns,
                // 本房间的 bot 显示名统一成 `bot`（用户 2026-12-10：「发给：」要显示 bot 名）
                chatId: targetId,
            }),
        [
            state.items,
            state.deliveries,
            shell.bots,
            state.speaking,
            state.asks,
            state.answered,
            // 轮次时刻 / 结算随 turns 变化：漏了它，收尾时底部行不会从「已用」换成结算
            state.turns,
        ],
    );

    /** 原始条目按 id 索引（系统卡「源代码」用）：`state.items` 就是库里的 Item 原文 */
    const rawItemById = React.useMemo(
        () => new Map(state.items.map((item) => [item.id, item] as const)),
        [state.items],
    );

    /**
     * 每一轮「人说的那句话」（u98）：`turnId → 第一条 human 的 chat`。
     *
     * 为什么在客户端算：条目本来就在手上（`state.items`），为一行文字再开一个后端接口
     * 不值；而执行视图的行本来就是按 `turnId` 分组的，这一份直接对得上。
     * 只认 `author.role === 'human'` —— bot 的 chat 不是「人说的」。
     */
    const turnPrompts = React.useMemo(() => {
        const map: Record<string, string> = {};
        for (const item of state.items) {
            if (item.type !== 'chat') continue;
            if (item.author?.role !== 'human') continue;
            const text = item.data.text.trim();
            if (text === '') continue;
            // 第一条（最早）就是发起这一轮的那句；同一轮后面再说的不算「开场」
            if (map[item.turnId] === undefined) map[item.turnId] = text;
        }
        return map;
    }, [state.items]);

    /**
     * 工具**条目**（u100）：实时（`running` → `ok`/`error`）+ 完整入参。
     *
     * 执行视图的行原本全来自 span，而 span 是**工具结束后**才导出的 —— 于是「正在跑的 bash」
     * 在那里根本不存在。条目这边是实时的，`callId` 就是 span 上的 `gen_ai.tool.call.id`，
     * 两边靠它对齐（结束后的那一行仍由 span 给，带耗时）。
     */
    const toolItems = React.useMemo(
        () =>
            state.items.flatMap((item) =>
                item.type === 'tool'
                    ? [
                          {
                              callId: item.id,
                              turnId: item.turnId,
                              name: item.data.name,
                              ...(item.data.args === undefined ? {} : { args: item.data.args }),
                              state: item.data.state,
                              at: item.at,
                              ...(item.data.error === undefined ? {} : { error: item.data.error.message }),
                          },
                      ]
                    : [],
            ),
        [state.items],
    );

    /**
     * 运行中的状态行（u104，用户 2026-12-13：「这个动态提示行会因为显示字数行数变化产生跳动，
     * 把它变成固定在输入框上边沿的固定栏」）。
     *
     * 它原来是挂在**列表末尾那条 `typing` 占位条目**上的 —— 占位条目会随着本轮消息的出现被
     * 新建 / 替换，状态行就跟着上下跳。现在把**位置**交给输入框上沿（`Composer` 的 `above`
     * 插槽）：那一块永远在同一个位置，只换里面的字。
     */
    const liveEntry = [...entries].reverse().find((entry) => entry.kind === 'typing');

    // 形状沿用 main 的 `inner`（不是直接 return JSX）：合并时这里长过一次东西，
    // 留着这个变量名下次再长出「return 之前还要做点什么」时不用再改一遍缩进。
    // 原来的 `sessions` / `refreshSessions` 随 `CompactCutBar` 一起去掉了（2026-12-06）。
    /** 滚动内容的第一条（有更早的消息可加载时才有）—— 见上面那段注释 */
    const olderHint =
        state.truncated === true ? (
            <button
                onClick={() => conversation.loadMore()}
                title="每次加载当前的再一倍（不是一次全量）"
                className="my-1 w-full rounded border border-border px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
            >
                上面还有 {Math.max(0, (state.totalItems ?? 0) - state.items.length)} 条更早的消息未加载 ·
                点此再加载一倍
            </button>
        ) : null;
    const inner = (
        <ChatViewProvider ports={chatViewPorts}>
        <div className="flex min-h-0 flex-1 flex-col">
            {state.error !== undefined && state.error !== '' && (
                <ErrorBar error={state.error} onRetry={conversation.reload} />
            )}
            {/*
             * 历史分页（2026-11-26）：服务端默认只发最近 400 条 —— 6000+ 条的房间里
             * 全量回包 5.7 MB，JSON.parse + 渲染就是 2~5 秒的长任务（切任务/点输入框卡）。
             *
             * 点它**不要再一次全量**（那是给“几百兆的会话”留的最大一个坑）：`loadMore`
             * 每次把窗口翻一倍，回包永远可控；真要看到头就多点几下。
             *
             * 外面那层「顶部常驻」容器随 `CompactCutBar` 一起删了（2026-12-06）：那条
             * 「更早的内容已压缩」常驻横幅每进一次房间都占掉两行，而压缩状态在**压缩结论卡**
             * 与**上下文面板**里都查得到 —— 一条常驻横幅不是唯一的入口。
             */}
            {/*
             * 「上面还有 N 条更早的消息未加载」不再挂在列表**上方**（用户 2026-12-09：
             * 「不要总显示，占地方」）—— 它现在是滚动内容里的**第一条**：只有翻到顶上才看得见，
             * 贴着底部跟进时不可见。构造好交给 ThreadViewport。
             */}
            {/*
             * 滚动的「谁说了算」交给 MessageScroller：
             *   · autoScroll —— 人在底部时跟随新内容，上翻就不打扰；
             *   · defaultScrollPosition="last-anchor" —— 进来先定位到最后一条用户消息；
             *   · scrollAnchor 挂在用户回合上（见 MessageList）—— 新问题落顶部、回复在它下面长。
             * 以前这套（贴底跟随 + 回底按钮 + 补窗）是手写的 40 行 state + ref。
             */}
            {/*
             * 视图分支（u30）：`chat` = 对话（气泡，给人读）；`trace` = 执行（事件账本，
             * 给排查读）。**两个视图看同一份数据** —— 账本的数字与对话里的结算行必须对得上，
             * 所以它也从 span（送模型的请求 / 工具调用）读，不另开一套来源 —— `chat.requests` 已于 2026-12-11 下线。
             *
             * trace 视图**不挂** MessageScroller：账本是自上而下的表格，套一层「贴底跟随」
             * 只会把人锁在底部（新的一轮插在顶部时最烦）。
             */}
            {conversationView === 'trace' ? (
                // 滚动由 TraceLedger **自己**管：它里面的表格才是真正要滚的那层（上面还有筛选/排序条），
                // 所以在那边接 MessageScroller（跟对话面同一套：贴底跟随 + 回到底部的箭头）。
                <div className="min-h-0 flex-1 overflow-hidden">
                    <TraceLedger chatId={targetId} prompts={turnPrompts} tools={toolItems} />
                </div>
            ) : conversationView === 'next' ? (
                <NextRequestView chatId={targetId} />
            ) : (
                <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                    <MessageScroller className="relative min-h-0 flex-1">
                        <RawItemsContext.Provider value={rawItemById}>
                            <ThreadViewport
                                entries={entries}
                                chatId={targetId}
                                onStopBot={stopBot}
                                locate={locate}
                                olderHint={olderHint}
                            />
                        </RawItemsContext.Provider>
                        {/* 上翻看历史时的「回到最新」：显隐与位移动画自己管（data-active） */}
                        <MessageScrollerButton className="rounded-full" />
                    </MessageScroller>
                </MessageScrollerProvider>
            )}
            {/* 排队提示：只在真有投递排队时出现，一条细行，不折叠也不弹窗 ——
                它不是「要你动手」，是个「稍等」的说明（判据与侧栏那颗沙漏同源）。 */}
            {queued > 0 && (
                <div className="flex items-center gap-1.5 px-4 pb-1 text-xs text-muted-foreground">
                    <Hourglass className="size-3 shrink-0" />
                    <span>
                        <span className="tabular-nums">{queued}</span> 条消息排队中，等 bot 接收
                    </span>
                </div>
            )}
            {/* 房间状态一条道：谁在等你（待答提问）、谁没动（投递挂着）。
                **2026-11-27 补回**：这个组件（c5cc6442）从建立起只挂在 astryx 面，
                11-26 删 astryx 时随它一起消失，全仓零引用 —— 界面上「谁在等你 / 谁没动」
                就再没地方说了。位置按 d523bf81 定的口径：房间级唯一收容处，在底部一条。 */}
            <div className="px-4">
                <ChatStatusBar chatId={targetId} surfaceId="shadcn" />
            </div>
            <ChatViewComposer
                chatId={targetId}
                running={state.running}
                extras={composerExtras}
                above={
                    <>
                        {composerAbove}
                        {liveEntry === undefined ? null : (
                            <div data-live-status>
                                <LiveStatusLine
                                    entry={liveEntry}
                                    chatId={targetId}
                                    {...(liveEntry.author === undefined ? {} : { name: liveEntry.author.name })}
                                    onStopBot={stopBot}
                                />
                            </div>
                        )}
                    </>
                }
                draft={draft}
                skills={skills}
                mentionCandidates={mentionCandidates}
                attachments={attachments}
                noVision={noVision}
                placeholder="和这个实体对话…（@ 选 bot、粘贴/拖入图片）"
                send={(text, refs) => conversation.send(text, refs)}
                cancel={() => conversation.cancel()}
                reportMentions={reportMentions}
            />
        </div>
        </ChatViewProvider>
    );

    return inner;
}
