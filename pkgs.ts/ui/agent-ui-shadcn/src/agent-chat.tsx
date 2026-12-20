// @diy-agent/agent-ui-shadcn —— agent-ui 的 shadcn 皮肤（可选包）。
//
// 用 `@diy-agent/ui-shadcn` 的组件铺 `AgentChat` 的槽位：
//   chat 气泡 / markdown / reasoning 折叠 / tool 卡 / ask 表单 / notice / composer。
// 别的 app 可以不用它（`AgentProvider + AgentChat` headless，自带样式）。

import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type {
    AgentAskAnswer,
    AgentAskRequest,
    AgentAttachmentRef,
    AgentItem,
    AgentSkillInfo,
    AgentStepInfo,
} from '@diy-agent/agent-protocol';
import type { ErrorFacts } from '@diy-agent/chat-core';
import {
    AgentChat,
    normalizeFences,
    textOfEntry,
    useAgentContext,
    type AgentChatProps,
    type AgentChatSlots,
    type AgentMentionCandidate,
    type AgentTimelineEntry,
} from '@diy-agent/agent-ui';
import { Badge, Bubble, BubbleContent, Button, Input, MediaZoom, Message, MessageContent, Textarea, cn } from '@diy-agent/ui-shadcn';

import { MessageAttachments } from './attachments';
import { BotAvatar, ChatTime } from './bot-avatar';
import { CompactCard } from './compact-card';
import { AgentComposerShadcn } from './composer';
import { CopyButton } from './copy-button';
import { ErrorCard } from './error-card';
import { SkillCitation } from './skills';
import { StepCard } from './trace';

export interface AgentChatShadcnProps extends Omit<AgentChatProps, 'slots'> {
    slots?: AgentChatSlots;
    className?: string;
    /** 输入框底栏 extras（上下文 chip / 模型 / 作业…） */
    composerExtras?: ReactNode;
    /** 输入框上方的块（运行状态行 / 工作流参数卡…） */
    composerAbove?: ReactNode;
    /** 可用技能（输入 `/` 弹出 slash 补全） */
    skills?: readonly AgentSkillInfo[];
    /** 可 @ 的候选（输入 `@` 弹出补全） */
    mentions?: readonly AgentMentionCandidate[];
    /** 当前输入里 @ 了谁（名字，去重） */
    onMentionsChange?: (names: readonly string[]) => void;
}

/** shadcn 皮肤版 AgentChat：直接挂（需要外层有 <AgentProvider>） */
export function AgentChatShadcn(props: AgentChatShadcnProps = {}): ReactNode {
    const context = useAgentContext();
    const client = context.client;
    const readAttachment = useMemo(
        () =>
            client.readAttachment === undefined
                ? undefined
                : (ref: AgentAttachmentRef): Promise<{ base64: string; mime: string }> =>
                      client.readAttachment!(ref),
        [client],
    );
    const uploadAttachment = useMemo(
        () =>
            client.putAttachment === undefined
                ? undefined
                : (input: Parameters<NonNullable<typeof client.putAttachment>>[0]): Promise<AgentAttachmentRef> =>
                      client.putAttachment!(input),
        [client],
    );
    const slots: AgentChatSlots = {
        chat: ({ item, children }) => (
            <ChatBubble item={item} {...(readAttachment === undefined ? {} : { readAttachment })}>
                {children}
            </ChatBubble>
        ),
        markdown: ({ text }) => <ShadcnMarkdown text={text} />,
        reasoning: ({ item }) => <ReasoningCard item={item} />,
        tool: ({ item }) => <ToolCard item={item} />,
        ask: ({ item, answer }) => <AskCard item={item} answer={answer} />,
        notice: ({ item }) => <NoticeLine item={item} />,
        error: ({ item }) => {
            const data = item.data ?? {};
            const message = item.text ?? (typeof data['message'] === 'string' ? data['message'] : '');
            const facts = data['facts'] as ErrorFacts | undefined;
            return <ErrorCard message={message} {...(facts === undefined ? {} : { facts })} />;
        },
        step: ({ item }) => {
            const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
            return info === undefined ? null : <StepCard info={info} />;
        },
        compact: ({ item }) => <CompactCard item={item} />,
        composer: ({ send, stop, running }) => (
            <AgentComposerShadcn
                onSend={(text, attachments) => send(text, attachments)}
                onStop={stop}
                running={running}
                attachmentsKey={context.threadId}
                {...(uploadAttachment === undefined ? {} : { uploadAttachment })}
                {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })}
                {...(props.composerExtras === undefined ? {} : { extras: props.composerExtras })}
                {...(props.composerAbove === undefined ? {} : { above: props.composerAbove })}
                {...(props.skills === undefined ? {} : { skills: props.skills })}
                {...(props.mentions === undefined ? {} : { mentions: props.mentions })}
                {...(props.onMentionsChange === undefined ? {} : { onMentionsChange: props.onMentionsChange })}
            />
        ),
        skillCitation: ({ skill, label }) => <SkillCitation skill={skill} label={label} />,
        turn: ({ entry, children }) => <ChatTurn entry={entry}>{children}</ChatTurn>,
        ...props.slots,
    };
    return (
        <div className={cn('agent-chat-shadcn flex min-h-0 flex-col gap-3', props.className)}>
            <AgentChat
                slots={slots}
                showAuthorPrefix={props.showAuthorPrefix ?? false}
                {...(props.grouping === undefined ? {} : { grouping: props.grouping })}
                {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })}
            />
        </div>
    );
}

/** 「按轮分组」模式的整条轮次外壳：助手消息 = 头像 + 名字 + 时间 + 复制 + 内容；其他只是包一层 */
function ChatTurn({ entry, children }: { entry: AgentTimelineEntry; children: ReactNode }): ReactNode {
    const author = entry.author;
    if (entry.role !== 'assistant') {
        return (
            <div className="group" data-role={entry.role}>
                {children}
            </div>
        );
    }
    const text = textOfEntry(entry);
    return (
        <div className="group" data-role={author?.role ?? 'bot'} data-turn-id={entry.turnId}>
            <div className="mb-1 flex items-center gap-1.5 text-xs">
                <BotAvatar author={author} size={20} />
                <span
                    className="font-medium"
                    style={author?.color === undefined ? undefined : { color: author.color }}
                >
                    {author?.name ?? 'bot'}
                </span>
                <span className="text-xs text-muted-foreground">
                    <ChatTime at={entry.at} />
                </span>
                {text !== '' ? <CopyButton text={text} /> : null}
            </div>
            <div className="min-w-0 text-sm">{children}</div>
        </div>
    );
}

function ChatBubble({
    item,
    children,
    readAttachment,
}: {
    item: AgentItem;
    children: ReactNode;
    readAttachment?: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>;
}): ReactNode {
    const isHuman = item.author?.role === 'human';
    const rawAttachments = item.data?.['attachments'];
    const attachments = Array.isArray(rawAttachments)
        ? (rawAttachments as readonly AgentAttachmentRef[])
        : undefined;
    const attachmentsNode = (
        <MessageAttachments
            {...(attachments === undefined ? {} : { refs: attachments })}
            {...(readAttachment === undefined ? {} : { read: readAttachment })}
        />
    );
    if (isHuman) {
        return (
            <div className="group" data-role="human">
                <Message align="end">
                    <MessageContent>
                        {attachmentsNode}
                        <Bubble align="end" variant="muted">
                            <BubbleContent className="whitespace-pre-wrap break-words">{children}</BubbleContent>
                        </Bubble>
                        <div className="flex items-center gap-2 self-end pr-1 text-xs text-muted-foreground">
                            <ChatTime at={item.at} />
                            {(item.text ?? '') !== '' ? (
                                <CopyButton text={item.text ?? ''} title="复制这条消息" />
                            ) : null}
                        </div>
                    </MessageContent>
                </Message>
            </div>
        );
    }
    const author = item.author;
    return (
        <div className="group" data-role={author?.role ?? 'bot'}>
            <div className="mb-1 flex items-center gap-1.5 text-xs">
                <BotAvatar author={author} size={20} />
                <span
                    className="font-medium"
                    style={author?.color === undefined ? undefined : { color: author.color }}
                >
                    {author?.name ?? 'bot'}
                </span>
                <span className="text-xs text-muted-foreground">
                    <ChatTime at={item.at} />
                </span>
                {(item.text ?? '') !== '' ? <CopyButton text={item.text ?? ''} /> : null}
            </div>
            <div className="min-w-0 text-sm">
                {attachmentsNode}
                {children}
            </div>
        </div>
    );
}

/** markdown 渲染（react-markdown + gfm）：标题/列表/表格/链接/行内代码；``` 围栏已由 AgentChat 拆走 */
export function ShadcnMarkdown({ text }: { text: string }): ReactNode {
    return (
        <div className="text-sm leading-relaxed break-words">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    p: ({ children }) => <p className="my-1">{children}</p>,
                    h1: ({ children }) => <h1 className="mt-2 mb-1 text-base font-semibold">{children}</h1>,
                    h2: ({ children }) => <h2 className="mt-2 mb-1 text-sm font-semibold">{children}</h2>,
                    h3: ({ children }) => <h3 className="mt-1.5 mb-0.5 text-sm font-medium">{children}</h3>,
                    ul: ({ children }) => <ul className="my-1 list-disc pl-5">{children}</ul>,
                    ol: ({ children }) => <ol className="my-1 list-decimal pl-5">{children}</ol>,
                    li: ({ children }) => <li className="my-0.5">{children}</li>,
                    a: ({ children, href }) => (
                        <a href={href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">
                            {children}
                        </a>
                    ),
                    code: ({ className, children }) => (
                        <code className={cn('rounded bg-muted px-1 py-0.5 font-mono text-xs', className)}>{children}</code>
                    ),
                    pre: ({ children }) => (
                        <pre className="my-1 overflow-auto rounded-lg bg-muted p-2 font-mono text-xs">{children}</pre>
                    ),
                    blockquote: ({ children }) => (
                        <blockquote className="my-1 border-l-2 border-border pl-2 text-muted-foreground">{children}</blockquote>
                    ),
                    table: ({ children }) => <table className="my-1 w-full border-collapse text-xs">{children}</table>,
                    th: ({ children }) => (
                        <th className="border border-border px-1.5 py-1 text-left font-medium">{children}</th>
                    ),
                    td: ({ children }) => <td className="border border-border px-1.5 py-1">{children}</td>,
                    // 嵌入图片：双击打开放大浮层（与 diy2 的 Markdown img 同一套）
                    img: ({ src, alt, title }) => {
                        if (src === undefined) return null;
                        return (
                            <MediaZoom
                                title={title ?? alt ?? '图片'}
                                content={
                                    <img
                                        src={src}
                                        alt={alt ?? ''}
                                        className="rounded-md object-contain"
                                        draggable={false}
                                    />
                                }
                            >
                                <img
                                    src={src}
                                    alt={alt ?? ''}
                                    title={title}
                                    className="my-1 max-w-full rounded-md border border-border"
                                />
                            </MediaZoom>
                        );
                    },
                }}
            >
                {normalizeFences(text)}
            </ReactMarkdown>
        </div>
    );
}

function ReasoningCard({ item }: { item: AgentItem }): ReactNode {
    const text = item.text ?? '';
    return (
        <details className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm" data-status={item.status ?? 'done'}>
            <summary className="cursor-pointer text-xs text-muted-foreground">思考（{text.length} 字）</summary>
            <pre className="mt-1 font-sans text-xs whitespace-pre-wrap text-muted-foreground">{text}</pre>
        </details>
    );
}

function safeJson(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === undefined) return '';
    try {
        return JSON.stringify(value, null, 2) ?? '';
    } catch {
        return String(value);
    }
}

const TOOL_STATUS_LABEL: Record<string, string> = { streaming: '运行中', done: '完成', failed: '失败' };
const TOOL_STATUS_VARIANT: Record<string, 'secondary' | 'destructive'> = { streaming: 'secondary', done: 'secondary', failed: 'destructive' };

function ToolCard({ item }: { item: AgentItem }): ReactNode {
    const data = item.data ?? {};
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
    const status = item.status ?? 'done';
    const hasOutput = status === 'done' || status === 'failed';
    return (
        <details className="rounded-lg border border-border text-sm" data-tool-status={status}>
            <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
                <span className="font-mono text-xs">{name}</span>
                <Badge variant={TOOL_STATUS_VARIANT[status] ?? 'secondary'}>{TOOL_STATUS_LABEL[status] ?? status}</Badge>
            </summary>
            <div className="space-y-1 px-3 pb-2">
                {data['input'] !== undefined ? (
                    <pre className="overflow-auto rounded bg-muted p-2 font-mono text-xs">{safeJson(data['input'])}</pre>
                ) : null}
                {hasOutput && data['output'] !== undefined ? (
                    <pre className="overflow-auto rounded bg-muted p-2 font-mono text-xs">{safeJson(data['output'])}</pre>
                ) : null}
            </div>
        </details>
    );
}

function NoticeLine({ item }: { item: AgentItem }): ReactNode {
    const kind = typeof item.data?.['kind'] === 'string' ? item.data['kind'] : undefined;
    // 压缩结论由 compact 条目卡（CompactCard）画；这里跳过避免重复
    if (kind === 'compacted') return null;
    return (
        <div
            className="my-1 rounded-lg border border-border bg-card px-2.5 py-2 text-xs text-muted-foreground"
            data-notice-kind={kind ?? ''}
        >
            <div className="flex items-center gap-1.5">
                <ChatTime at={item.at} />
            </div>
            <div className="mt-1 text-foreground/90">{item.text ?? ''}</div>
        </div>
    );
}

/** shadcn 版提问卡：选项用 Button（选中高亮）/ 文本用 Input·Textarea / 提交走 answer */
function AskCard({ item, answer }: { item: AgentItem; answer(value: AgentAskAnswer): Promise<void> }): ReactNode {
    const ask = item.data?.['ask'] as AgentAskRequest | undefined;
    const answered = item.data?.['answer'] as AgentAskAnswer | undefined;
    const [values, setValues] = useState<Record<string, string | string[]>>({});
    if (ask === undefined) return <div className="text-sm text-muted-foreground">提问数据缺失</div>;
    const disabled = item.status !== 'pending';
    const setValue = (key: string, value: string | string[]): void => {
        setValues((prev) => ({ ...prev, [key]: value }));
    };
    const submit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        if (disabled) return;
        const result: AgentAskAnswer = {};
        for (const question of ask.questions) {
            if (question.kind === 'form') {
                const fields: Record<string, string | number> = {};
                for (const field of question.fields ?? []) {
                    const raw = values[`${question.id}.${field.name}`];
                    const value = typeof raw === 'string' ? raw : '';
                    fields[field.name] = field.type === 'number' && value !== '' ? Number(value) : value;
                }
                result[question.id] = fields;
            } else if (question.kind === 'choice') {
                const raw = values[question.id];
                result[question.id] =
                    question.multiple === true
                        ? Array.isArray(raw)
                            ? raw
                            : raw === undefined
                              ? []
                              : [raw]
                        : typeof raw === 'string'
                          ? raw
                          : '';
            } else {
                const raw = values[question.id];
                result[question.id] = typeof raw === 'string' ? raw : '';
            }
        }
        void answer(result);
    };
    return (
        <form
            className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm"
            data-ask-id={ask.id}
            onSubmit={submit}
        >
            {ask.questions.map((question) => {
                const raw = values[question.id];
                const chosen = (value: string): boolean =>
                    question.multiple === true ? Array.isArray(raw) && raw.includes(value) : raw === value;
                return (
                    <fieldset key={question.id} className="space-y-1.5">
                        <legend className="text-sm font-medium">{question.question}</legend>
                        {question.kind === 'choice' ? (
                            <div className="flex flex-wrap gap-1.5">
                                {(question.options ?? []).map((option) => (
                                    <Button
                                        key={option.value}
                                        type="button"
                                        variant={chosen(option.value) ? 'default' : 'outline'}
                                        size="sm"
                                        aria-pressed={chosen(option.value)}
                                        disabled={disabled}
                                        onClick={() => {
                                            if (question.multiple === true) {
                                                const list = Array.isArray(raw) ? [...raw] : [];
                                                setValue(
                                                    question.id,
                                                    list.includes(option.value)
                                                        ? list.filter((value) => value !== option.value)
                                                        : [...list, option.value],
                                                );
                                            } else {
                                                setValue(question.id, option.value);
                                            }
                                        }}
                                    >
                                        {option.label}
                                    </Button>
                                ))}
                            </div>
                        ) : null}
                        {question.kind === 'text' ? (
                            <Input
                                aria-label={question.question}
                                disabled={disabled}
                                value={typeof raw === 'string' ? raw : ''}
                                onChange={(event) => setValue(question.id, event.target.value)}
                            />
                        ) : null}
                        {question.kind === 'form'
                            ? (question.fields ?? []).map((field) => {
                                  const key = `${question.id}.${field.name}`;
                                  const fieldValue = values[key];
                                  const text = typeof fieldValue === 'string' ? fieldValue : '';
                                  return (
                                      <div key={field.name} className="space-y-1">
                                          <div className="text-xs text-muted-foreground">{field.label}</div>
                                          {field.type === 'textarea' ? (
                                              <Textarea
                                                  aria-label={field.label}
                                                  disabled={disabled}
                                                  placeholder={field.placeholder ?? ''}
                                                  value={text}
                                                  onChange={(event) => setValue(key, event.target.value)}
                                              />
                                          ) : (
                                              <Input
                                                  aria-label={field.label}
                                                  type={field.type === 'number' ? 'number' : 'text'}
                                                  disabled={disabled}
                                                  placeholder={field.placeholder ?? ''}
                                                  value={text}
                                                  onChange={(event) => setValue(key, event.target.value)}
                                              />
                                          )}
                                      </div>
                                  );
                              })
                            : null}
                    </fieldset>
                );
            })}
            {disabled ? (
                <div className="text-xs text-muted-foreground">
                    已回答{answered !== undefined ? `：${safeJson(answered)}` : ''}
                </div>
            ) : (
                <Button type="submit" size="sm">
                    提交
                </Button>
            )}
        </form>
    );
}
