// surface.tsx —— 聊天页的整块装配（批 19 / u64：从 legacy ShadcnSurface 提取的通用壳）。
//
// 渲染树只剩这一份：滚动视口（ThreadViewport / MessageList / EntryView）+ 排队提示 + 状态条 +
// 输入区（ChatViewComposer）。数据（entries）与域组件（ports）、输入区契约（composer）由宿主给：
//   · legacy 面（entity-chat ShadcnSurface）与 diy 共享面（DiyAgentSurface）走 diy 适配；
//   · demo（apps/agent-demo）走 AgentSnapshot 适配 + 最小 ports。
//
// 分支（执行 / 下一步请求视图）经 `content` 换掉消息区；错误条经 `top` 传入。

import * as React from 'react';

import { Hourglass } from 'lucide-react';

import type { Item, TimelineEntry } from '@diy-agent/chat-core';
import {
    MessageScroller,
    MessageScrollerButton,
    MessageScrollerProvider,
} from '@diy-agent/ui-shadcn';

import { ChatViewComposer, type ChatViewComposerProps } from './composer';
import { RawItemsContext } from './entry';
import { ThreadViewport } from './message-list';
import { useChatViewPorts } from './ports';

export interface ChatViewSurfaceProps {
    chatId: string;
    entries: readonly TimelineEntry[];
    /** 停某个成员（那一轮底行 / LiveStatusLine） */
    onStopBot?: (botId: string) => void;
    /** 外部要求「滚到某条 + 高亮」 */
    locate?: { itemId: string; seq: number } | undefined;
    /** 更早消息提示（滚动内容第一条） */
    olderHint?: React.ReactNode;
    /** 空对话提示（可配：各 app WorkItem不一样；缺省「还没有消息。发一句，或 @ 一个 bot。」） */
    emptyPrompt?: React.ReactNode;
    /** 原始条目索引（系统卡「源代码」用） */
    rawItems?: ReadonlyMap<string, Item>;
    /** 替换消息区的内容（执行视图 / 下一步请求），缺省 = 聊天滚动视口 */
    content?: React.ReactNode;
    /** 消息区上沿的块（会话级错误条） */
    top?: React.ReactNode;
    /** 排队的投递数（> 0 才画那一行提示） */
    queued?: number;
    /** 消息区下方的状态条（房间状态 / 谁在等你） */
    status?: React.ReactNode;
    /** 输入区契约（chatId / above 由本组件补） */
    composer: Omit<ChatViewComposerProps, 'chatId' | 'above'>;
    /** 输入框上方由宿主补的块（工作流参数卡等） */
    composerAbove?: React.ReactNode;
    /** 批 15：注入消息流的附加条目（Work 事件卡等） */
    extraEntries?: React.ReactNode;
}

export function ChatViewSurface(props: ChatViewSurfaceProps): React.JSX.Element {
    const { chatId, entries, onStopBot, locate, olderHint, emptyPrompt, rawItems, content, top, queued, status, composer, composerAbove, extraEntries } =
        props;
    const ports = useChatViewPorts();
    const LiveStatusLine = ports.LiveStatusLine;
    const liveEntry = [...entries].reverse().find((entry) => entry.kind === 'typing');

    const above = (
        <>
            {composerAbove}
            {liveEntry === undefined || LiveStatusLine === undefined ? null : (
                <div data-live-status>
                    <LiveStatusLine
                        entry={liveEntry}
                        chatId={chatId}
                        {...(liveEntry.author === undefined ? {} : { name: liveEntry.author.name })}
                        {...(onStopBot === undefined ? {} : { onStopBot })}
                    />
                </div>
            )}
        </>
    );

    const viewport =
        content !== undefined ? (
            <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
        ) : (
            <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                <MessageScroller className="relative min-h-0 flex-1">
                    {rawItems === undefined ? (
                        <ThreadViewport
                            entries={entries}
                            chatId={chatId}
                            {...(onStopBot === undefined ? {} : { onStopBot })}
                            locate={locate}
                            olderHint={olderHint}
                            emptyPrompt={emptyPrompt}
                            {...(extraEntries === undefined ? {} : { extra: extraEntries })}
                        />
                    ) : (
                        <RawItemsContext.Provider value={rawItems}>
                            <ThreadViewport
                                entries={entries}
                                chatId={chatId}
                                {...(onStopBot === undefined ? {} : { onStopBot })}
                                locate={locate}
                                olderHint={olderHint}
                                emptyPrompt={emptyPrompt}
                                {...(extraEntries === undefined ? {} : { extra: extraEntries })}
                            />
                        </RawItemsContext.Provider>
                    )}
                    {/* 上翻看历史时的「回到最新」：显隐与位移动画自己管（data-active） */}
                    <MessageScrollerButton className="rounded-full" />
                </MessageScroller>
            </MessageScrollerProvider>
        );

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            {top}
            {viewport}
            {/* 排队提示：只在真有投递排队时出现，一条细行，不折叠也不弹窗 */}
            {queued !== undefined && queued > 0 && (
                <div className="flex items-center gap-1.5 px-4 pb-1 text-xs text-muted-foreground">
                    <Hourglass className="size-3 shrink-0" />
                    <span>
                        <span className="tabular-nums">{queued}</span> 条消息排队中，等 bot 接收
                    </span>
                </div>
            )}
            {status !== undefined ? <div className="px-4">{status}</div> : null}
            <ChatViewComposer chatId={chatId} {...composer} above={above} />
        </div>
    );
}
