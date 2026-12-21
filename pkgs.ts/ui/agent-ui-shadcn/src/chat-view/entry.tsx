// entry.tsx —— 一条时间线条目的渲染树（批 19 / u63-b：从 legacy Surface.tsx 原样提取）。
//
// ErrorBox / RunsView / RawItemsContext / SystemNotice / summaryOf / SystemLine / EntryView：
// 代码与 legacy 一致；域组件与文案（ErrorCard / AskCard / JobCard / UserMessageText / BotAvatar /
// ScopeBadge / Markdown / MessageAttachments / TurnFooter / originLabel / authorName / modelLabel）
// 经 `useChatViewPorts()` 注入。

import * as React from 'react';

import { Square, Terminal as TerminalIcon } from 'lucide-react';

import type { ErrorFacts, Item, TimelineEntry } from '@diy-agent/chat-core';
import { jobViewOfNotice, sourceLabelOf } from '@diy-agent/chat-core';
import { Button, Marker, MarkerContent, Message, MessageContent } from '@diy-agent/ui-shadcn';

import { Bubble, BubbleContent } from '@diy-agent/ui-shadcn';

import { CompactRequestCard, CompactResultCard } from '../compact-card';
import { CopyButton } from '../copy-button';
import { MessageSourceButton, MessageSourcePanel } from '../message-source-button';
import { ErrorCard as SharedErrorCard } from '../error-card';
import { Time } from './format';
import { useChatViewPorts } from './ports';
import { ProcessGroup } from './process';
import { displayOf, plainTextOf, runsOf, type Run } from './shared';
import { TurnFooter } from './turn-footer';

/** 流式光标（批 16 / u81）：流式中的文本末尾闪动块（CSS 在 agent-ui-shadcn/styles.css） */
function StreamingCursor(): React.JSX.Element {
    return (
        <span className="agent-streaming-cursor" data-cursor="true" aria-hidden="true">
            ▍
        </span>
    );
}

function ErrorBox({ text, facts }: { text: string; facts?: ErrorFacts }) {
    const ports = useChatViewPorts();
    const ErrorCard = ports.ErrorCard ?? SharedErrorCard;
    return <ErrorCard message={text} {...(facts === undefined ? {} : { facts })} />;
}

/** 一个 assistant 条目内部的块（正文 / 工具组 / 提问卡 / 失败） */
export function RunsView({
    runs,
    chatId,
    live,
    streaming,
}: {
    runs: Run[];
    chatId: string;
    live?: boolean;
    /** 这一条正在流式输出（最后一块文本末尾画光标） */
    streaming?: boolean;
    retryText?: string;
}) {
    const ports = useChatViewPorts();
    const sendFenceAction = ports.fenceAction;
    const Markdown = ports.Markdown;
    const AskCard = ports.AskCard;
    const blocks = displayOf(runs);
    return (
        <>
            {blocks.map((block, index) => {
                if (block.kind === 'error')
                    return <ErrorBox key={`e${index}`} text={block.message} facts={block.facts} />;
                if (block.kind === 'ask')
                    return AskCard === undefined ? null : (
                        <AskCard
                            key={`a${index}`}
                            chatId={chatId}
                            request={block.part.request}
                            {...(block.part.answer === undefined &&
                            block.part.cancelled !== true &&
                            block.part.expired !== true
                                ? {}
                                : {
                                      resolved: {
                                          ...(block.part.answer === undefined ? {} : { answer: block.part.answer }),
                                          ...(block.part.cancelled === true ? { cancelled: true } : {}),
                                          ...(block.part.expired === true ? { expired: true } : {}),
                                          ...(block.part.reason === undefined ? {} : { reason: block.part.reason }),
                                      },
                                  })}
                        />
                    );
                if (block.kind === 'text') {
                    const cursor = streaming === true && index === blocks.length - 1 ? <StreamingCursor /> : null;
                    return (
                        <React.Fragment key={`t${index}`}>
                            {Markdown === undefined ? (
                                <pre className="text-sm whitespace-pre-wrap">{block.text}</pre>
                            ) : (
                                <Markdown
                                    text={block.text}
                                    {...(sendFenceAction === undefined ? {} : { onFenceAction: sendFenceAction })}
                                />
                            )}
                            {cursor}
                        </React.Fragment>
                    );
                }
                return <ProcessGroup key={`p${index}`} runs={block.runs} live={live === true} />;
            })}
        </>
    );
}

/**
 * 原始条目（`state.items`，chat_entries 里的 Item 原文）按 id 索引 —— 系统卡的「源代码」要显示它。
 *
 * 为什么不显示 `TimelineEntry`：那是展示层派生视图（`parts` 合并/拼接后的文本、去掉了 `data.display/text/note`
 * 的区别），当「源代码」展示会骗人（用户 2026-12-17：「派生的貌似没啥用，还误导」）。
 */
export const RawItemsContext = React.createContext<ReadonlyMap<string, Item> | undefined>(undefined);

/** 系统消息卡片：图标 + 来源 + 时间 + 正文 + 「源代码」（原始条目 JSON） */
export function SystemNotice({ entry, text }: { entry: TimelineEntry; text: string }): React.JSX.Element {
    const ports = useChatViewPorts();
    const [source, setSource] = React.useState(false);
    const itemsById = React.useContext(RawItemsContext);
    const raw = React.useMemo(() => {
        const picked = (entry.itemIds ?? [])
            .map((id) => itemsById?.get(id))
            .filter((item): item is Item => item !== undefined);
        const value = picked.length === 0 ? entry : picked.length === 1 ? picked[0] : picked;
        return JSON.stringify(value, null, 2);
    }, [entry, itemsById]);
    const Markdown = ports.Markdown;
    const ScopeBadge = ports.ScopeBadge;
    return (
        <>
            <SystemLine summary={text} {...(entry.source === undefined ? {} : { source: entry.source })} />
            <div className="my-1 rounded-lg border border-border bg-card px-2.5 py-2">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <TerminalIcon className="size-3 shrink-0" />
                    <Time at={entry.at} />
                    {ScopeBadge !== undefined && entry.visibility !== undefined && (
                        <ScopeBadge visibility={entry.visibility} />
                    )}
                    <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-5 shrink-0 px-1 text-xs text-muted-foreground"
                        onClick={() => setSource((value) => !value)}
                    >
                        {source ? '收起' : '源代码'}
                    </Button>
                </div>
                <div className="mt-1 min-w-0 overflow-x-auto text-foreground/90">
                    {Markdown !== undefined ? (
                        <Markdown text={text} />
                    ) : (
                        <pre className="text-xs whitespace-pre-wrap">{text}</pre>
                    )}
                </div>
                {source && (
                    <pre className="mt-1.5 max-h-64 overflow-auto rounded-md bg-background/60 p-2 font-mono text-xs text-muted-foreground">
                        {raw}
                    </pre>
                )}
            </div>
        </>
    );
}

/** 摘要：第一条有内容的非围栏行、去 markdown 记号、截断到 48 字 */
export function summaryOf(text: string): string {
    const first =
        text
            .split('\n')
            .map((line) => line.trim())
            .find((line) => line !== '' && !/^(`{3,}|~{3,})/.test(line)) ?? '';
    const plain = first
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[>*\-\s]+/, '')
        .replace(/\*\*|__|`/g, '');
    return plain.length > 48 ? `${plain.slice(0, 48)}…` : plain;
}

/** `--- 系统: xxxxx ---`：checkpoint 式横线 + 一句摘要 */
export function SystemLine({
    source,
    origin,
    summary,
}: {
    source?: TimelineEntry['source'];
    origin?: string;
    summary: string;
}): React.JSX.Element {
    const ports = useChatViewPorts();
    const label = origin ?? ports.sourceLabelOf?.(source) ?? sourceLabelOf(source);
    return (
        <Marker variant="separator" className="mt-1">
            <MarkerContent // ui-token-ok: legacy 系统横线宽度原样提取
                        className="max-w-[85%] text-center text-xs text-muted-foreground">
                系统: {label ?? summaryOf(summary)}
            </MarkerContent>
        </Marker>
    );
}

export function EntryView({
    entry,
    chatId,
    onStopBot,
    retryText,
}: {
    entry: TimelineEntry;
    chatId: string;
    onStopBot?: (botId: string) => void;
    /** 这一轮人说的话（重发用）；没有就不给重试按钮 */
    retryText?: string;
}) {
    void onStopBot;
    const ports = useChatViewPorts();
    // 「看源码」内联展开态（u43：不再弹层，文本块挂在消息下方）
    const [sourceOpen, setSourceOpen] = React.useState(false);
    // 用户消息 + 跨 bot 消息（u44，源房间 origin 的条目）都有源码
    const messageSource = ports.userMessageSource?.(entry);
    const JobCard = ports.JobCard;
    const ErrorCard = ports.ErrorCard ?? SharedErrorCard;
    const MessageAttachments = ports.MessageAttachments;
    const UserMessageText = ports.UserMessageText;
    const BotAvatar = ports.BotAvatar;
    const TurnFooterView = ports.TurnFooter;

    if (entry.kind === 'notice') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        if (entry.job !== undefined && JobCard !== undefined) {
            return <JobCard view={jobViewOfNotice(entry.job, text)} />;
        }
        if (entry.compact?.kind === 'request') return <CompactRequestCard notice={entry.compact} text={text} />;
        if (entry.compact?.kind === 'result') return <CompactResultCard notice={entry.compact} />;
        return <SystemNotice entry={entry} text={text} />;
    }

    if (entry.author?.role === 'system') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        return <SystemNotice entry={entry} text={text} />;
    }

    if (entry.kind === 'error') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        const errorPart = entry.parts.find((part) => part.kind === 'error');
        const origin =
            errorPart?.kind === 'error' && errorPart.facts !== undefined
                ? ports.originLabel?.(errorPart.facts.origin)
                : undefined;
        const facts = errorPart?.kind === 'error' ? errorPart.facts : undefined;
        return (
            <>
                <SystemLine
                    summary={text}
                    {...(entry.source === undefined ? {} : { source: entry.source })}
                    {...(origin === undefined ? {} : { origin })}
                />
                <ErrorCard message={text} {...(facts === undefined ? {} : { facts })} />
            </>
        );
    }

    if (entry.kind === 'typing') return null;

    if (entry.kind === 'user') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        const failed = entry.deliveries.filter((delivery) => delivery.state === 'failed');
        const readAttachment = ports.readAttachment;
        return (
            <Message align="end">
                <MessageContent>
                    {MessageAttachments !== undefined && (
                        <MessageAttachments
                            {...(entry.attachments === undefined ? {} : { refs: entry.attachments })}
                            {...(readAttachment === undefined
                                ? {}
                                : {
                                      read: (ref: Parameters<typeof readAttachment>[0]) =>
                                          readAttachment(ref).catch((error: unknown) =>
                                              Promise.reject(error),
                                          ),
                                  })}
                        />
                    )}
                    {text !== '' && (
                        <Bubble align="end" variant={failed.length > 0 ? 'destructive' : 'muted'}>
                            <BubbleContent className="whitespace-pre-wrap break-words">
                                {UserMessageText !== undefined ? (
                                    <UserMessageText
                                        text={text}
                                        skills={entry.skills}
                                        mentions={entry.mentions}
                                    />
                                ) : (
                                    text
                                )}
                            </BubbleContent>
                        </Bubble>
                    )}
                    <div className="flex items-center gap-2 self-end pr-1 text-xs text-muted-foreground">
                        {entry.receipt !== undefined && (
                            <span title={entry.receipt.reason}>
                                {entry.receipt.names.length > 0
                                    ? `发给：${entry.receipt.names.join('、')}`
                                    : (entry.receipt.reason ?? '没有接收人')}
                            </span>
                        )}
                        {failed.length > 0 && (
                            <span className="text-destructive">
                                {failed.map((d) => `${d.name} 未送达`).join('、')}
                            </span>
                        )}
                        <Time at={entry.at} />
                        {messageSource !== undefined && (
                            <MessageSourceButton open={sourceOpen} onToggle={() => setSourceOpen((open) => !open)} />
                        )}
                        {text !== '' && <CopyButton text={text} title="复制这条消息" />}
                    </div>
                    {sourceOpen && messageSource !== undefined && <MessageSourcePanel source={messageSource} />}
                </MessageContent>
            </Message>
        );
    }

    // assistant：头像 + 名字一行，内容按「连续同类块」渲染
    const runs = runsOf(entry.parts);
    const copyable = plainTextOf(entry.parts);
    const continuation = entry.segment !== undefined && entry.segment > 0;
    const authorName = ports.authorName?.(entry.author, entry) ?? entry.author?.name ?? 'bot';
    return (
        <div className="group">
            <div className="mb-1 flex items-center gap-1.5 text-xs">
                {BotAvatar !== undefined && (
                    <BotAvatar author={entry.author} chatId={chatId} size={continuation ? 16 : 20} />
                )}
                {continuation ? (
                    <>
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {authorName}
                        </span>
                        <span className="text-muted-foreground opacity-70">↳ 接着上一条继续</span>
                    </>
                ) : (
                    <>
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {authorName}
                        </span>
                        <span className="text-xs text-muted-foreground">
                            <Time at={entry.turn?.startedAt ?? entry.at} />
                        </span>
                        {entry.turn?.modelKey !== undefined && entry.turn.modelKey !== '' && (
                            <span
                                // ui-token-ok: 模型 chip 字号与 legacy 原样一致
                                className="shrink-0 rounded border border-border px-1 font-mono text-[10px] text-muted-foreground"
                                title={`这一轮实际用的模型：${entry.turn.modelKey}`}
                            >
                                {ports.modelLabel?.(entry.turn.modelKey) ?? entry.turn.modelKey}
                            </span>
                        )}
                        {copyable !== '' && (
                            <CopyButton
                                text={copyable}
                                className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
                            />
                        )}
                        {messageSource !== undefined && (
                            <MessageSourceButton
                                open={sourceOpen}
                                onToggle={() => setSourceOpen((open) => !open)}
                            />
                        )}
                    </>
                )}
            </div>
            <div className="min-w-0">
                <RunsView
                    runs={runs}
                    chatId={chatId}
                    live={entry.waiting === true}
                    streaming={entry.streaming === true}
                    {...(retryText === undefined ? {} : { retryText })}
                />
                {sourceOpen && messageSource !== undefined && <MessageSourcePanel source={messageSource} />}
                {entry.stopNote !== undefined && (
                    <div
                        className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
                        title={entry.stopNote.text}
                    >
                        <Square className="size-3 shrink-0" />
                        <span>已按你的停止中止</span>
                        <Time at={entry.stopNote.at} />
                    </div>
                )}
                {TurnFooterView !== undefined ? (
                    <TurnFooterView
                        entry={entry}
                        chatId={chatId}
                        {...(retryText === undefined ? {} : { retryText })}
                    />
                ) : (
                    <TurnFooter entry={entry} chatId={chatId} {...(retryText === undefined ? {} : { retryText })} />
                )}
            </div>
        </div>
    );
}
