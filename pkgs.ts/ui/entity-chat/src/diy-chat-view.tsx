// diy-chat-view.tsx —— diy 数据（ConversationStore）→ 共享聊天渲染（agent-ui-shadcn chat-view）的适配层（批 19 / u64）。
//
// 唯一的 diy 适配：legacy Surface（ShadcnSurface）与共享面（DiyAgentSurface）都挂这一份 DiyChatView，
// 渲染树是 @diy-agent/agent-ui-shadcn 的 ChatViewSurface（MessageList / EntryView / ChatViewComposer…），
// 域组件与 IO 经 ChatViewPorts 注入；本文件只做数据与端口的装配，不另写渲染。

import * as React from 'react';

import type { AgentAttachmentRef } from '@diy-agent/agent-protocol';
import {
    botDisplayName,
    buildTimeline,
    type AttachmentRef,
    type MentionCandidate,
} from '@diy-agent/chat-core';
import {
    ChatViewProvider,
    ChatViewSurface,
    type ChatViewComposerProps,
    type ChatViewPorts,
} from '@diy-agent/agent-ui-shadcn';

import { AskCard } from './components/AskCard';
import { WorkEventCards } from './components/WorkEventCards';
import { ChatStatusBar } from './components/ChatStatusBar';

import { ErrorBar } from './components/ErrorBar';
import { GoLimitNotice } from './components/GoUsageMeter';
import { ErrorCard, ORIGIN_LABEL } from './components/ErrorCard';
import { JobCard } from './components/JobCard';
import { CompactResultCard } from './components/CompactCard';
import { Markdown } from './components/Markdown';
import { MessageAttachments } from './components/MessageAttachments';
import { LiveStatusLine } from './components/LiveStatusLine';
import { RetryButton } from './components/RetryButton';
import { BotAvatar } from './components/BotAvatar';
import { ScopeBadge } from './components/ScopeBadge';
import { OriginTag } from './components/OriginTag';
import { UserMessageText } from './components/SkillCitation';
import { ComposerSkillCard } from './components/ComposerSkillCard';
import { NextRequestView } from './components/NextRequestView';
import { SessionMessagesView } from './components/SessionMessagesView';
import { TraceLedger } from './components/TraceLedger';
import { TraceTree } from './components/TraceTree';
import { useComposerAttachments } from './components/useComposerAttachments';
import { DEFAULT_CONVERSATION_VIEW, type ConversationView } from './view';
import { chatTitle, isClosed } from './model';
import { acceptsImages, modelLabel } from './models';
import { takeLocate } from './originLocate';
import { locateWorkItem } from './workItemLocate';
import { flashAskCardWhenRendered, registerAskJumper } from './askJump';
import { openLinkInNewWindow } from './links';
import { useDraft } from './drafts';
import { userMessageSourceOf } from './messageSource';
import { useSkills } from './skills';
import { mentionIdsOf, setComposerMentions } from './composerMentions';
import { useMentionCandidates, useRefCandidates, useRoomBotMentionCandidates } from './mentions';
import {
    actions,
    conversationOf,
    diy,
    useBotProfiles,
    useProviders,
    useQueuedOf,
    useChats,
    useConversationOf,
    useVisionModelKey,
    useStore,
    useBots,
} from './store';
import type { FenceAction } from './extensions/fences';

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

export interface DiyChatViewProps {
    chatId: string;
    composerExtras?: React.ReactNode;
    composerAbove?: React.ReactNode;
    /** 输入框占位（各 app / 宿主可传；缺省见下） */
    placeholder?: string;
    /** 空对话提示（各 app 可传；缺省走 ChatViewSurface 的 DEFAULT_EMPTY_PROMPT） */
    emptyPrompt?: React.ReactNode;
    /** 发送前处理文本（宿主在发送前统一加前缀 / 改写的口子，如带当前页面地址） */
    transformSend?: (text: string) => string;
    locate?: { itemId: string; seq: number } | undefined;
    /** 「对话 / 执行 / 下一步请求」看哪一面（缺省「对话」）；由宿主（工作台的区域视图）给 */
    view?: ConversationView;
    /** 打开宿主的「设置 → 模型」页（错卡的「模型设置」链接用） */
    onOpenModelSettings?: () => void;
}

/**
 * 共享端口（`AgentAttachmentRef` 最小形状）→ diy legacy MessageAttachments（完整 AttachmentRef）：
 * diy 时间线里的附件本来就是 chat-core 的 AttachmentRef，这里在边界收窄一次（ref 类型是子集关系）。
 */
function DiyMessageAttachmentsPort(
    props: React.ComponentProps<NonNullable<ChatViewPorts['MessageAttachments']>>,
): React.ReactElement | null {
    const { refs, read, onOpenImage } = props;
    return (
        <MessageAttachments
            {...(refs === undefined ? {} : { refs: refs as readonly AttachmentRef[] })}
            {...(read === undefined ? {} : { read })}
            {...(onOpenImage === undefined ? {} : { onOpenImage })}
        />
    );
}

/**
 * diy 会话视图（单一实现）：数据 = conversationOf(chatId) 的 ConversationState → buildTimeline，
 * 渲染 = 共享 ChatViewSurface，域组件 = ChatViewPorts。
 */
export function DiyChatView({
    chatId,
    composerExtras,
    composerAbove,
    placeholder = '和这个实体对话…（@ 选 bot、粘贴/拖入图片）',
    emptyPrompt,
    transformSend,
    locate,
    view,
    onOpenModelSettings,
}: DiyChatViewProps) {
    const shell = useStore();
    const conversationView = view ?? DEFAULT_CONVERSATION_VIEW;
    const queued = useQueuedOf(chatId);
    const conversation = useConversationOf(chatId);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const providers = useProviders();
    const bots = useBots();
    const chats = useChats();
    const chatViewPorts = React.useMemo<ChatViewPorts>(() => {
        const fenceAction = fenceActionSender(chatId);
        return {
            authorName: (author) => {
                if (author === undefined) return '系统';
                const name = botDisplayName(bots, author.id, chatId, author.name);
                // 老消息作者没 id 且名字存成「bot」：退回这个房间自己的 bot 名字（u71）
                if (name !== '' && name !== 'bot') return name;
                const roomBot = Object.values(bots).find((bot) => bot.homeChatId === chatId);
                if (roomBot !== undefined && roomBot.name !== '') return roomBot.name;
                const roomChat = chats.find((chat) => chat.id === chatId);
                if (roomChat !== undefined) return chatTitle(roomChat);
                return name === '' ? '系统' : name;
            },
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
            // 共享端口只契约到最小形状；diy 运行时 ref 是完整 AttachmentRef（时间线产出）
            readAttachment: (ref: AgentAttachmentRef) =>
                conversation.readAttachment?.(ref as AttachmentRef) ?? Promise.reject(new Error('当前后端不支持附件')),
            ...(fenceAction === undefined ? {} : { fenceAction }),
            takeLocate,
            registerAskJumper: (jumper) => {
                registerAskJumper(jumper);
                return () => registerAskJumper(undefined);
            },
            flashAskCard: flashAskCardWhenRendered,
            Markdown: ChatViewMarkdown,
            MessageAttachments: DiyMessageAttachmentsPort,
            JobCard,
            CompactResultCard,
            // 错卡上的「模型设置」——宿主给了回调就接上（SPA 导航），没给就让它退化成裸链接
            ErrorCard: (props) => (
                <ErrorCard {...props} {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })} />
            ),
            AskCard,
            UserMessageText,
            userMessageSource: userMessageSourceOf,
            BotAvatar,
            ScopeBadge,
            OriginTag,
            RetryButton,
            LiveStatusLine,
        };
    }, [chatId, providers, bots, chats, conversation, onOpenModelSettings]);

    const draft = useDraft(chatId, 'composer');
    const skills = useSkills(chatId);
    // u40：输入框 `@` 候选覆盖全部任务 / 项目 bot（不只当前房间的）；本房间 bot 另算一份
    // 给底栏「发给谁」指示器（reportMentions 只认纯文本 `@名字`）
    const mentionCandidates = useMentionCandidates();
    const refCandidates = useRefCandidates(chatId);
    const botMentionCandidates = useRoomBotMentionCandidates(chatId);
    const attachments = useComposerAttachments(conversation, chatId);
    const visionModelKey = useVisionModelKey();
    const botProfiles = useBotProfiles();
    const chat = chats.find((item) => item.id === chatId);
    const modelKeyOfChat = botProfiles.find((profile) => profile.id === chat?.botId)?.modelKey ?? '';
    const visionKey = visionModelKey !== '' ? visionModelKey : modelKeyOfChat;
    const noVision = attachments.items.length > 0 && !acceptsImages(providers, visionKey);
    // 底栏「发给谁」只认 bot 名字（任务号不是收件人）
    const reportMentions = React.useCallback(
        (text: string) => setComposerMentions(chatId, mentionIdsOf(text, botMentionCandidates)),
        [chatId, botMentionCandidates],
    );
    /** 任务 chip 点击 / 悬停卡片里的「打开任务」：跳去那个任务的页 */
    const openTask = React.useCallback((taskId: string) => {
        actions.select(taskId);
    }, []);
    /**
     * 输入框里任何引用 chip 的导航（u99）：任务/项目/全局打开对应页面；
     * WorkItem 没有自己的页面 → 聚焦左栏账本条目并高亮。
     */
    const navigateMention = React.useCallback((candidate: MentionCandidate) => {
        if (candidate.kind === 'workitem') locateWorkItem(candidate.id);
        else if (candidate.id !== '') actions.select(candidate.id);
    }, []);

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
                chatId,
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
            // chatId 参与 buildTimeline（本房间 bot 显示名）：切换房间必须重建时间线
            chatId,
        ],
    );

    /** 原始条目按 id 索引（系统卡「源代码」用）：`state.items` 就是库里的 Item 原文 */
    const rawItemById = React.useMemo(
        () => new Map(state.items.map((item) => [item.id, item] as const)),
        [state.items],
    );

    /** 每一轮「人说的那句话」（u98）：`turnId → 第一条 human 的 chat`（执行视图用） */
    const turnPrompts = React.useMemo(() => {
        const map: Record<string, string> = {};
        for (const item of state.items) {
            if (item.type !== 'chat') continue;
            if (item.author?.role !== 'human') continue;
            const text = item.data.text.trim();
            if (text === '') continue;
            if (map[item.turnId] === undefined) map[item.turnId] = text;
        }
        return map;
    }, [state.items]);

    /** 工具条目（u100）：实时（running → ok/error）+ 完整入参（执行视图用） */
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

    // u69：已关闭的任务会话题输入框 disable（不能再发消息）
    const closed = chat !== undefined && isClosed(chat);
    const composer: Omit<ChatViewComposerProps, 'chatId' | 'above'> = {
        running: state.running,
        ...(closed
            ? { disabled: true, disabledReason: '任务已关闭，不能再发送消息（在侧栏任务行上点「重新打开」可恢复）' }
            : {}),
        ...(composerExtras === undefined ? {} : { extras: composerExtras }),
        draft,
        skills,
        mentionCandidates,
        refCandidates,
        openTask,
        navigateMention,
        // u100：输入框 skill chip 悬停卡片（与消息历史同一个 SkillCard）
        renderSkillCard: (name) => <ComposerSkillCard name={name} />,
        attachments,
        noVision,
        placeholder,
        // 共享 composer 的 ref 是 AgentAttachmentRef 最小形状；diy 运行时它就是完整 AttachmentRef（上传口产出）
        send: (text, refs) =>
            conversation.send(transformSend === undefined ? text : transformSend(text), refs as readonly AttachmentRef[] | undefined),
        cancel: () => conversation.cancel(),
        reportMentions,
    };

    return (
        <ChatViewProvider ports={chatViewPorts}>
            <ChatViewSurface
                chatId={chatId}
                entries={entries}
                {...(chat !== undefined && chat.type === 'project' && conversationView === 'chat'
                    ? { extraEntries: <WorkEventCards chat={chat} /> }
                    : {})}
                onStopBot={stopBot}
                locate={locate}
                olderHint={olderHint}
                {...(emptyPrompt === undefined ? {} : { emptyPrompt })}
                rawItems={rawItemById}
                {...(conversationView === 'trace'
                    ? {
                          content: (
                              <TraceLedger chatId={chatId} prompts={turnPrompts} tools={toolItems} />
                          ),
                      }
                    : conversationView === 'debug'
                      ? {
                            // debug：按 trace 的 span 父子关系看事件流（一棵树）—— 与执行看同一份 span
                            content: <TraceTree chatId={chatId} />,
                        }
                      : conversationView === 'next'
                        ? { content: <NextRequestView chatId={chatId} /> }
                        : conversationView === 'messages'
                          ? { content: <SessionMessagesView chatId={chatId} /> }
                          : {})}
                {...(state.error !== undefined && state.error !== ''
                    ? { top: <ErrorBar error={state.error} onRetry={conversation.reload} /> }
                    : {})}
                queued={queued}
                status={<ChatStatusBar chatId={chatId} />}
                composer={composer}
                composerAbove={
                    <>
                        {/* opencode-go 限额发送前提示（rate-limited / >=90%）：模型不是 opencode-go 时不画 */}
                        <GoLimitNotice chatId={chatId} />
                        {composerAbove}
                    </>
                }
            />
        </ChatViewProvider>
    );
}
