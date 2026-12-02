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

import {
    Hourglass,
    Loader2,
    Paperclip,
    Send,
    Square,
    Terminal as TerminalIcon,
    Workflow as WorkflowIcon,
    X as XIcon,
} from 'lucide-react';
import * as React from 'react';

import {
    buildTimeline,
    completeMention,
    filterMentionCandidates,
    jobOf,
    jobViewOfNotice,
    mentionQuery,
    moveActive,
    type MentionCandidate,
    type TimelineEntry,
    type TimelinePart,
    type ToolOutputRef,
} from '@diy-agent/chat-core';
import type { ErrorFacts } from '@diy-agent/chat-core';

import {
    Bubble,
    BubbleContent,
    Button,
    CodeBlock,
    CodeBlockContent,
    CodeBlockHeader,
    CodeBlockTitle,
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
    InputGroupTextarea,
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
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
} from '@diy-agent/ui-shadcn';

import { AskCard } from '../../components/AskCard';
import { AuthorName } from '../../components/AuthorName';
import { ScopeBadge } from '../../components/ScopeBadge';
import { OriginTag } from '../../components/OriginTag';
import { takeLocate } from '../../originLocate';
import { AttachmentsRow } from '../../components/AttachmentsRow';
import { MessageAttachments } from '../../components/MessageAttachments';
import { useComposerAttachments } from '../../components/useComposerAttachments';
import { acceptsImages } from '../../models';
import { CopyButton } from '../../components/CopyButton';
import { BotAvatar } from '../../components/BotAvatar';
import { flashAskCardWhenRendered, registerAskJumper } from '../../askJump';
import { openLinkInNewWindow } from '../../links';
import { formatAtAbsolute, formatClock } from '../../model';
import { ErrorBar } from '../../components/ErrorBar';
import { ErrorCard } from '../../components/ErrorCard';
import { CompactCutBar } from '../../components/CompactCutBar';
import { JobCard } from '../../components/JobCard';
import { Markdown } from '../../components/Markdown';
import { RoomStatusBar } from '../../components/RoomStatusBar';
import { RetryButton } from '../../components/RetryButton';
import { TurnFooter } from '../../components/TurnFooter';
import { useDraft } from '../../drafts';
import { useMentionCandidates } from '../../mentions';
import { actions, conversationOf, diy2, useBotProfiles, useProviders, useQueuedOf, useRooms, useStore } from '../../store';
import { displayOf, plainTextOf, runsOf, toolTargetOf, type Run } from '../shared';
import type { Item } from '../../model';

const TOOL_STATUS = { running: 'running', ok: 'ok', error: 'error' } as const;

// 时间显示与 astryx 面共用同一份口径（model.ts）：
// 看得见的是 `formatClock`（今天 HH:mm / 跨天带日期），悬停给 `formatAtAbsolute` 的完整版。
// 之前这里自己写了一个只吐 HH:mm 的 timeOf —— 跨天对话分不清是哪天，也没有悬停提示。
function Time({ at }: { at: number | undefined }) {
    if (at === undefined) return null;
    return (
        <span title={formatAtAbsolute(at)} className="tabular-nums">
            {formatClock(at)}
        </span>
    );
}

/**
 * 入参怎么显示：认出高频键就只显示值，认不出来才回退整段 JSON。
 *
 * `label` 是为了让读者知道「这一行是什么」——`command` 读作「命令」比读作「入参」直观。
 */
function inputOf(args: unknown): { label: string; text: string } | undefined {
    if (args === undefined || args === null) return undefined;
    if (typeof args === 'string') return args === '' ? undefined : { label: '入参', text: args };
    if (typeof args !== 'object') return { label: '入参', text: String(args) };
    const record = args as Record<string, unknown>;
    // 值的形状优先：命令 > 路径 > 查询。其余键不丢 —— 附在末尾，免得「还有别的参数」看不见
    const known: Array<[key: string, label: string]> = [
        ['command', '命令'],
        ['cmd', '命令'],
        ['script', '脚本'],
        ['file_path', '路径'],
        ['path', '路径'],
        ['query', '查询'],
        ['pattern', '模式'],
        ['url', '地址'],
        // write / edit 类工具的正文：不认它就会整段落到「附带参数」里被 JSON 包住 ——
        // 而那正是用户要读的东西（2026-11-27 报「显示的是纯 json」主要是这个）
        ['content', '内容'],
        ['new_string', '新内容'],
        ['old_string', '原内容'],
    ];
    for (const [key, label] of known) {
        const value = record[key];
        if (typeof value !== 'string' || value === '') continue;
        const rest = Object.entries(record).filter(([other, item]) => other !== key && item !== undefined);
        return {
            label,
            text:
                rest.length === 0
                    ? value
                    : `${value}\n\n（附带参数）\n${JSON.stringify(Object.fromEntries(rest), null, 2)}`,
        };
    }
    return { label: '入参', text: stringify(args) };
}

/**
 * 输出怎么显示：`stdout` / `stderr` / `error` 三个键拆开读，别整个对象 JSON 一遍。
 *
 * 这三样是工具结果的全部语义：跑出什么、报错什么、错在哪。剩下的键（exitCode / durationMs…）
 * 附在后面 —— 它们是旁注，不是正文。
 */
function outputOf(result: unknown): { label: string; text: string; failed: boolean } | undefined {
    if (result === undefined || result === null) return undefined;
    if (typeof result === 'string') return result === '' ? undefined : { label: '输出', text: result, failed: false };
    if (typeof result !== 'object') return { label: '输出', text: String(result), failed: false };
    const record = result as Record<string, unknown>;
    // ai-sdk 的 content 结果（`{type:'content', value:[text, file…]}`）：只把 text part 拼成
    // 可读正文。文件 part 已被 scrub 成一行说明、附件另由工具卡片画出来 —— 整段 JSON 没有
    // 信息量（用户 2026-11-27 报「tool 显示的是一坨 json」）。
    if (record.type === 'content' && Array.isArray(record.value)) {
        const text = (record.value as Array<{ type?: string; text?: unknown }>)
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => String(part.text))
            .join('\n')
            .trim();
        return text === '' ? undefined : { label: '输出', text, failed: false };
    }
    const stdout = typeof record.stdout === 'string' ? record.stdout : undefined;
    const stderr = typeof record.stderr === 'string' ? record.stderr : undefined;
    const error = typeof record.error === 'string' ? record.error : undefined;
    const rest = Object.entries(record).filter(
        ([key]) => !['stdout', 'stderr', 'error'].includes(key) && record[key] !== undefined,
    );
    const parts: string[] = [];
    if (stdout !== undefined && stdout !== '') parts.push(stdout);
    if (stderr !== undefined && stderr !== '') parts.push(`stderr:\n${stderr}`);
    if (error !== undefined && error !== '') parts.push(`错误:\n${error}`);
    if (parts.length === 0) return { label: '输出', text: stringify(result), failed: false };
    if (rest.length > 0) parts.push(`（其他）\n${JSON.stringify(Object.fromEntries(rest), null, 2)}`);
    return { label: error !== undefined ? '错误' : '输出', text: parts.join('\n\n'), failed: error !== undefined };
}

/**
 * 正文落在库外的输出：用头尾预览画，标题写清「有多长」——
 * 不把 31MB 拉进浏览器，也不让用户以为「没输出」（2026-11-28）。
 *
 * 路径不进标题（人排障要的是**能看**，不是能复制一个相对路径）：
 * 点开 `GET /api/tool-output?call=<itemId>` 就是全文（2026-11-30）。
 */
function offloadedOf(output: ToolOutputRef | undefined): { label: string; text: string; failed: boolean } | undefined {
    if (output === undefined) return undefined;
    const size =
        output.bytes >= 1024 * 1024
            ? `${(output.bytes / 1048576).toFixed(1)}MB`
            : `${Math.max(1, Math.round(output.bytes / 1024))}KB`;
    const text =
        output.preview.tail === ''
            ? output.preview.head
            : `${output.preview.head}\n\n……（中间省略）……\n\n${output.preview.tail}`;
    return { label: `输出 · ${size} / ${output.lines.toLocaleString()} 行`, text, failed: false };
}

function stringify(value: unknown): string {
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
        return String(value);
    }
}

/**
 * 一轮回复的「过程」：中间叙述文本 + 全部工具调用，收进一个官方 Trace 折叠组。
 *
 * 这是对话碎片化的正解（2026-11-29，参照官方 shadcn v4
 * `apps/v4/examples/aria/chain-of-thought-demo.tsx`）：agent 边想边跑，「说一句 + 跑一个工具」
 * 反复，老渲染下每次工具各自成块、文本又独立成段 = 一片碎片。这里把整段过程收进一个可
 * 折叠的 Trace（摘要一行「执行了 N 步」），展开才看每步；末尾答复由外层单独露出。
 * 分组规则在 `shared.ts` 的 `displayOf`（纯函数 + 单测），这里只负责画。
 */
function ProcessGroup({ runs, live, roomId }: { runs: Run[]; live?: boolean; roomId?: string }) {
    // 跑的时候默认展开（让人看到正在做什么），答完自动收起；用户一旦手动点过就以手动为准。
    const [userOpen, setUserOpen] = React.useState<boolean | undefined>(undefined);
    const open = userOpen ?? live === true;
    const tools = runs.flatMap((run) => (run.kind === 'tool' ? run.tools : []));
    const running = live ? tools.filter((tool) => TOOL_STATUS[tool.state] === 'running').length : 0;
    const failed = tools.filter((tool) => TOOL_STATUS[tool.state] === 'error').length;
    // 摘要说清发生了多少、「几步」按工具调用数算（中间文本不算一步，它就是过程本身）。
    const steps = tools.length;
    const summary =
        running > 0
            ? `正在执行 ${steps} 步…`
            : failed > 0
              ? `执行了 ${steps} 步（${failed} 步失败）`
              : `执行了 ${steps} 步`;
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={setUserOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine status={running > 0 ? 'running' : failed > 0 ? 'error' : undefined}>
                        <TraceTitle>{summary}</TraceTitle>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="mt-1 flex flex-col gap-1 border-l border-border pl-3">
                        {runs.map((run, index) =>
                            run.kind === 'text' ? (
                                <Markdown key={`t${index}`} text={run.text} onLinkClick={openLinkInNewWindow} />
                            ) : run.kind === 'tool' ? (
                                run.tools.map((tool) => (
                                    <ToolRow key={tool.id} tool={tool} live={live === true} roomId={roomId} />
                                ))
                            ) : null,
                        )}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

function ToolRow({ tool, live, roomId }: { tool: TimelinePart & { kind: 'tool' }; live: boolean; roomId?: string }) {
    // 后台作业（job / bash background）单独成卡：普通工具行只剩 name + target，而用户要看的
    // 是 run id / 状态 / 退出码 / 输出（判据在 chat-core 的 `jobOf`）
    const job = jobOf(tool);
    if (job !== undefined) return <JobCard view={job} live={live} />;

    const target = toolTargetOf(tool);
    const status = TOOL_STATUS[tool.state];
    const failed = status === 'error';
    // 工具产出的图（view_image 看过的）：像人贴的图那样画出来，让人看得见 bot 看的是什么。
    // 有图时默认展开，否则藏在折叠里跟没显示一样。
    const refs = tool.attachments;
    const hasAttachments = refs !== undefined && refs.length > 0;
    const readAttachment = roomId === undefined ? undefined : conversationOf(roomId).readAttachment;
    // 入参 / 输出按**工具的已知形状**渲染，而不是一律 `JSON.stringify`：
    // 用户 2026-11-27：「tool 显示的是纯 json，有更好的显示组件吗」。`{"command":"pwd"}`
    // 这层括号是数据结构的痕迹，不是他关心的东西 —— 他要看的是「跑了什么、输出了什么」。
    // 所以先认几个高频键（命令 / 路径 / 查询），认得出来就只显示那个值；认不出来才回退 JSON。
    const input = inputOf(tool.args);
    // 失败原因排在输出前面：坏入参的工具**根本没有 result**，这时「为什么失败」就是全部正文
    const failure = tool.error === undefined ? undefined : { label: '错误', text: tool.error.message, failed: true };
    // 两条判据：`output` = 正文在库外（超 64KB）；否则用 `result`（小输出 / 老数据）
    const output = failure ?? offloadedOf(tool.output) ?? outputOf(tool.result);
    // 官方 ai-elements 的 Tool 就是「Trace 里一行 + 有输出时套一层 Collapsible」：
    // 标题说清发生了什么（Running / Ran / Failed），展开体分 Input / Output 两块。
    const title =
        status === 'running'
            ? written('正在运行', tool.name, target)
            : failed
              ? written('失败', tool.name, target)
              : written('已运行', tool.name, target);

    const head = (
        <TraceLine>
            <TraceIcon>{failed ? <XIcon /> : <TerminalIcon />}</TraceIcon>
            <TraceTitle className="truncate">{title}</TraceTitle>
            {live && status === 'running' && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
        </TraceLine>
    );

    // 没有 args / result 就没什么可展开的 —— 保持纯一行（官方也是这个规则：
    // 「a plain TraceLine while it runs, a TraceCollapsible once its output arrives」）
    if (input === undefined && output === undefined && !hasAttachments) {
        return <Trace className={`my-1 ${failed ? 'text-destructive' : ''}`}>{head}</Trace>;
    }

    return (
        <Trace className={`my-1 ${failed ? 'text-destructive' : ''}`}>
            <TraceCollapsible defaultOpen={failed || hasAttachments}>
                <TraceCollapsibleTrigger>{head}</TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    {hasAttachments && (
                        <MessageAttachments
                            refs={refs}
                            {...(readAttachment === undefined ? {} : { read: readAttachment })}
                        />
                    )}
                    {input !== undefined && (
                        <CodeBlock size="sm" className="mb-1.5">
                            <CodeBlockHeader>
                                <CodeBlockTitle>{input.label}</CodeBlockTitle>
                            </CodeBlockHeader>
                            <CodeBlockContent wrap className="max-h-48">
                                {input.text}
                            </CodeBlockContent>
                        </CodeBlock>
                    )}
                    {output !== undefined && (
                        <CodeBlock size="sm" variant={failed || output.failed ? 'destructive' : 'default'}>
                            <CodeBlockHeader>
                                <CodeBlockTitle>{output.label}</CodeBlockTitle>
                                {/* 正文在库外 / 被裁过时给一个直取原文的入口：31MB 不往 React state 里拉，
                                    交给浏览器原生处理（端点支持 Range）。用 <a target=_blank> 而不是
                                    fetch + 弹窗：不占内存、可复制、可下载（2026-11-28）。

                                    条件不能只看 `tool.output`（= 正文在库外）：120 字 ~ 64KB 的中等输出
                                    既没外置、又被 history 裁掉，以前就**没有入口**能看全文 ——
                                    人核对不了 bot 当时看到了什么（账本 tool-fulltext，2026-11-30）。
                                    只要条目里还有正文（库内 result 也算），端点就取得回来。 */}
                                {(tool.output !== undefined || tool.result !== undefined) && (
                                    <a
                                        className="ml-auto shrink-0 text-xs text-muted-foreground underline-offset-2 hover:underline"
                                        href={`/api/tool-output?call=${encodeURIComponent(tool.id)}`}
                                        target="_blank"
                                        rel="noreferrer"
                                        {...(tool.output === undefined ? {} : { title: tool.output.ref })}
                                    >
                                        查看全文
                                    </a>
                                )}
                            </CodeBlockHeader>
                            <CodeBlockContent wrap className="max-h-64">
                                {output.text}
                            </CodeBlockContent>
                        </CodeBlock>
                    )}
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** 「动词 + 工具名 + 目标」拼成一行标题：目标太长时由外层 truncate 收尾 */
function written(verb: string, name: string, target: string | undefined): string {
    return target === undefined ? `${verb} ${name}` : `${verb} ${name} ${target}`;
}

/** 轮级 / 兜底用的薄壳：有 facts 就渲染卡片，没有就是一句话（老数据照旧） */
function ErrorBox({ text, facts, retry }: { text: string; facts?: ErrorFacts; retry?: RetrySpec }) {
    return <ErrorCard message={text} facts={facts} {...(retry === undefined ? {} : { action: <RetryButton {...retry} /> })} />;
}

/** 「重发这一轮」需要的东西：房间 + 人说的那句话（`retryTextOf` 给的） */
type RetrySpec = { roomId: string; text: string };

/** 一个 assistant 条目内部的块（正文 / 工具组 / 提问卡 / 失败） */
function RunsView({
    runs,
    roomId,
    live,
    retryText,
}: {
    runs: Run[];
    roomId: string;
    live?: boolean;
    retryText?: string;
}) {
    // 一轮回复按 displayOf 切成「过程折叠组 / 答复正文 / 提问 / 失败」：
    // 过程（中间叙述 + 全部工具）收进一个 Trace 折叠组，避免「说一句 + 跑一个工具」碎成一片。
    return (
        <>
            {displayOf(runs).map((block, index) => {
                if (block.kind === 'error')
                    return (
                        <ErrorBox
                            key={`e${index}`}
                            text={block.message}
                            facts={block.facts}
                            // 只有「值得重试」的失败给按钮（401 / 上下文超限重试也是同样的错）
                            {...(block.facts?.retryable === true && retryText !== undefined
                                ? { retry: { roomId, text: retryText } }
                                : {})}
                        />
                    );
                if (block.kind === 'ask')
                    return (
                        <AskCard
                            key={`a${index}`}
                            roomId={roomId}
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
                if (block.kind === 'text')
                    return <Markdown key={`t${index}`} text={block.text} onLinkClick={openLinkInNewWindow} />;
                return <ProcessGroup key={`p${index}`} runs={block.runs} live={live === true} roomId={roomId} />;
            })}
        </>
    );
}

function EntryView({
    entry,
    roomId,
    onStopBot,
    retryText,
}: {
    entry: TimelineEntry;
    roomId: string;
    onStopBot?: (botId: string) => void;
    /** 这一轮人说的话（重发用）；没有就不给重试按钮 */
    retryText?: string;
}) {
    if (entry.kind === 'notice') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        // 后台作业收口：带结构化事实的画卡片（run id / 状态 / 退出码 / 输出尾部）
        if (entry.job !== undefined) return <JobCard view={jobViewOfNotice(entry.job, text)} />;
        return (
            <div className="my-1 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                <ScopeBadge visibility={entry.visibility} />
                <span>{text}</span>
                <span className="h-px flex-1 bg-border" />
            </div>
        );
    }

    if (entry.kind === 'error') {
        // 失败是"某个 bot 的回复失败"：沿用助手消息外壳（头像 + 名字），正文换成错误框
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        return (
            <div className="my-3 flex items-start gap-2">
                <BotAvatar author={entry.author} roomId={roomId} size={22} style={{ marginTop: 2 }} />
                <div className="min-w-0 flex-1">
                    {entry.author !== undefined && (
                        <div className="mb-1 flex items-center gap-2 text-xs">
                            <AuthorName author={entry.author} />
                            <span className="text-muted-foreground">{entry.author.role}</span>
                            <ScopeBadge visibility={entry.visibility} />
                        </div>
                    )}
                    <ErrorBox text={text} {...(retryText === undefined ? {} : { retry: { roomId, text: retryText } })} />
                </div>
            </div>
        );
    }

    if (entry.kind === 'typing') {
        // 和正式回复同一套外壳（头像 + 名字），第一段内容到达时原地替换
        return (
            <div className="my-4 flex gap-2.5">
                <div className="pt-0.5">
                    <BotAvatar author={entry.author} roomId={roomId} size={26} />
                </div>
                <div className="min-w-0 flex-1">
                    <div className="mb-0.5 flex items-center gap-2 text-xs">
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {entry.author?.name ?? 'bot'}
                        </span>
                        <span className="text-xs text-muted-foreground">
                            <Time at={entry.turn?.startedAt ?? entry.at} />
                        </span>
                    </div>
                    <TurnFooter entry={entry} roomId={roomId} {...(onStopBot === undefined ? {} : { onStopBot })} />
                </div>
            </div>
        );
    }

    if (entry.kind === 'user') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        const failed = entry.deliveries.filter((delivery) => delivery.state === 'failed');
        return (
            <Message align="end" className="my-3">
                <MessageContent>
                    {/* 附件在气泡**上方**（图比文字更该先看到）；
                        只有附件没有正文时不出空气泡 —— 空 Bubble 会留一道边 */}
                    <MessageAttachments
                        {...(entry.attachments === undefined ? {} : { refs: entry.attachments })}
                        read={(attachment) =>
                            conversationOf(roomId).readAttachment?.(attachment) ??
                            Promise.reject(new Error('当前后端不支持附件'))
                        }
                    />
                    {/*
                      * 人说的话走 `default`（`bg-primary` 实心）：
                            2026-11-27 用户报「翻历史很难一眼看出哪些是我说的」。
                            实测语义变量的亮度台阶 —— background 1.0 / muted·secondary·accent 0.967 /
                            border 0.92 / tinted 0.93，彼此只差 0.03~0.07，白底上几乎同色，
                            怎么调都「看不出」；只有 primary（0.21，暗色主题下 0.92）是真正的反差档。
                            所以这里不再走浅色低档，直接实心（与 iMessage / WhatsApp 的用户气泡同理）。
                      * 发送失败仍走 destructive（failed 才算；queued/delivering 不算：
                      * 那时 bot 正在执行，界面上已经有执行中指示器，再标一次会重复）。
                      * 全程语义 token，无 hex / 任意值。
                      */}
                    {text !== '' && (
                        <Bubble align="end" variant={failed.length > 0 ? 'destructive' : 'default'}>
                            <BubbleContent className="whitespace-pre-wrap break-words">{text}</BubbleContent>
                        </Bubble>
                    )}
                    <div className="flex items-center gap-2 self-end pr-1 text-xs text-muted-foreground">
                        {failed.length > 0 && (
                            <span className="text-destructive">{failed.map((d) => `${d.name} 未送达`).join('、')}</span>
                        )}
                        <Time at={entry.at} />
                    </div>
                </MessageContent>
            </Message>
        );
    }

    // assistant：头像 + 名字一行，内容按「连续同类块」渲染（与 astryx 面同一份 runsOf）
    const runs = runsOf(entry.parts);
    const copyable = plainTextOf(entry.parts);
    // 续段（segment > 0）：同一条回复被人插话打断后接着写的后半段。不重复头像 / 名字 / 时间
    // （否则看起来像 bot 说了两遍），只留小一号头像 + 一条淡的「继续」标记 —— 观感上就是
    // 「说话被打断、接着往下说」。
    const continuation = entry.segment !== undefined && entry.segment > 0;
    return (
        <Message className="group my-4">
            <MessageAvatar className="size-[26px]">
                <BotAvatar author={entry.author} roomId={roomId} size={continuation ? 20 : 26} />
            </MessageAvatar>
            <MessageContent>
                {continuation ? (
                    <div className="mb-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {entry.author?.name ?? 'bot'}
                        </span>
                        <span className="opacity-70">↳ 接着上一条继续</span>
                    </div>
                ) : (
                    <MessageHeader className="mb-0.5">
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {entry.author?.name ?? 'bot'}
                        </span>
                        <span className="text-xs text-muted-foreground">
                            <Time at={entry.turn?.startedAt ?? entry.at} />
                        </span>
                        {copyable !== '' && (
                            // 悬停才浮现：常驻的复制按钮会让每条回复都多一行视觉噪音
                            <CopyButton
                                text={copyable}
                                className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
                            />
                        )}
                    </MessageHeader>
                )}
                <RunsView runs={runs} roomId={roomId} live={entry.waiting === true} {...(retryText === undefined ? {} : { retryText })} />
                {entry.stopNote !== undefined && (
                    // 「被停止」是**提示不是错误**：不用 destructive、不单独成条，
                    // 就贴在发言下面一行（微信「发送失败」那种位置感）。详情（对上游的影响）放 title。
                    <div
                        className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
                        title={entry.stopNote.text}
                    >
                        <Square className="size-3 shrink-0" />
                        <span>已按你的停止中止</span>
                        <Time at={entry.stopNote.at} />
                    </div>
                )}
                {/* 轮次最下面一行：运行中「正在调用 bash… 44s / 已用 2m44s」，结束换成结算
                    （`EndFooterLine` 的「这一轮是怎么停的」已并进 TurnFooter 的 settle 标签，
                    见 `chat-core/end-footer` 的 `endFooterOf`） */}
                <TurnFooter
                    entry={entry}
                    roomId={roomId}
                    {...(onStopBot === undefined ? {} : { onStopBot })}
                    {...(retryText === undefined ? {} : { retryText })}
                    {...(entry.parts.some((part) => part.kind === 'error') ? { failureCard: false } : {})}
                />
            </MessageContent>
        </Message>
    );
}

/**
 * 消息列表单独 memo：输入框每敲一个字都会让 Surface 重渲染，
 * 但整棵消息树（含 Markdown 解析）不该跟着重算 —— 不 memo 的话长会话里输入会明显卡。
 */
const MessageList = React.memo(function MessageList({
    entries,
    roomId,
    onStopBot,
}: {
    entries: readonly TimelineEntry[];
    roomId: string;
    onStopBot?: (botId: string) => void;
}) {
    // **只有最后一条用户消息**是锚点。之前写的是「每条 user 都是」，126 条消息的会话里就有
    // 37 个锚点 —— 组件的锚点解析（取可见区内最后一个）在这种密度下会把初始位置定到最上面，
    // 于是进房间 / 发完消息就停在历史顶部（用户报的「自动滚到最上面」）。
    // 语义上锚点本来也该是「当前这一轮的起点」，历史回合没有资格当参考系。
    // 每条 bot 条目「重发这一轮」要发的那句话（往前最近一条人话）。
    // 一次算全表：retryTextOf 是 O(n)，逐条算就是 O(n²)，长会话里会卡输入。
    // 跨房间跳转：到这边之后滚到来源那条（一次性；找不到就等渲染几帧再试）
    React.useEffect(() => {
        const itemId = takeLocate(roomId);
        if (itemId === undefined) return;
        const attempt = (tryCount: number): void => {
            const key = entries.find((entry) => entry.itemIds?.includes(itemId))?.key;
            const element =
                key === undefined
                    ? undefined
                    : [...document.querySelectorAll<HTMLElement>(`[data-message-id="${key}"]`)].find(
                          (candidate) => candidate.getClientRects().length > 0,
                      );
            if (element === undefined) {
                if (tryCount < 6) window.setTimeout(() => attempt(tryCount + 1), 120);
                return;
            }
            element.scrollIntoView({ block: 'center', behavior: 'smooth' });
            element.classList.add('ring-2', 'ring-sky-400');
            window.setTimeout(() => {
                element.classList.remove('ring-2', 'ring-sky-400');
            }, 1600);
        };
        attempt(0);
    }, [roomId, entries]);

    const retryTexts = React.useMemo(() => {
        const map = new Map<string, string>();
        let lastUser: string | undefined;
        for (const entry of entries) {
            if (entry.kind === 'user') {
                const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('').trim();
                lastUser = text === '' ? undefined : text;
                continue;
            }
            if (lastUser !== undefined) map.set(entry.key, lastUser);
        }
        return map;
    }, [entries]);

    const lastUserKey = React.useMemo(() => {
        for (let index = entries.length - 1; index >= 0; index -= 1) {
            if (entries[index]!.kind === 'user') return entries[index]!.key;
        }
        return undefined;
    }, [entries]);

    return (
        <>
            {entries.map((entry) => (
                // 最后一条用户消息当锚点：新问题落在顶部、回复在它下面流式长出
                <MessageScrollerItem key={entry.key} messageId={entry.key} scrollAnchor={entry.key === lastUserKey}>
                    {/* data-message-id：账本条目上的「来自哪句话」靠它滚过来（见 askJump.ts::jumpToMessage） */}
                    <div data-message-id={entry.key}>
                        {/* 跨房间消息：标明来源房间并可跳过去（`post_room`） */}
                        {entry.origin !== undefined && <OriginTag origin={entry.origin} />}
                        <EntryView
                            entry={entry}
                            roomId={roomId}
                            {...(onStopBot === undefined ? {} : { onStopBot })}
                            {...(retryTexts.get(entry.key) === undefined ? {} : { retryText: retryTexts.get(entry.key)! })}
                        />
                    </div>
                </MessageScrollerItem>
            ))}
        </>
    );
});

/**
 * 视口 + 内容。必须在 MessageScrollerProvider 内部才拿得到 useMessageScroller。
 *
 * 「跳到某条待答卡」以前靠窗口化的 reveal（先把那条纳入窗口再闪一下）；
 * 现在直接 scrollToMessage —— 消息全在 DOM 里，不需要先让它存在。
 */
function ThreadViewport({
    entries,
    roomId,
    onStopBot,
}: {
    entries: readonly TimelineEntry[];
    roomId: string;
    onStopBot?: (botId: string) => void;
}) {
    const scroller = useMessageScroller();

    React.useEffect(() => {
        registerAskJumper('shadcn', (askId) => {
            const hit = entries.find((entry) =>
                entry.parts.some((part) => part.kind === 'ask' && part.request.askId === askId),
            );
            if (hit !== undefined) scroller.scrollToMessage(hit.key, { align: 'center' });
            flashAskCardWhenRendered(askId);
        });
        return () => registerAskJumper('shadcn', undefined);
    }, [entries, scroller]);

    return (
        <MessageScrollerViewport
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            preserveScrollOnPrepend
            className="px-6 py-4"
        >
            <MessageScrollerContent>
                {entries.length === 0 ? (
                    <div className="mt-16 text-center text-sm text-muted-foreground">
                        还没有消息。发一句，或 @ 一个 bot。
                    </div>
                ) : (
                    <MessageList entries={entries} roomId={roomId} onStopBot={onStopBot} />
                )}
            </MessageScrollerContent>
        </MessageScrollerViewport>
    );
}

/** @ 候选浮层：键盘可达（上下选、Enter/Tab 确认、Esc 关），鼠标也能点 */
function MentionMenu({
    candidates,
    activeIndex,
    onPick,
    onHover,
}: {
    candidates: readonly MentionCandidate[];
    activeIndex: number;
    onPick: (name: string) => void;
    onHover: (index: number) => void;
}) {
    if (candidates.length === 0) {
        return (
            <div className="absolute bottom-full left-0 mb-1 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-muted-foreground shadow-md">
                没有匹配的成员
            </div>
        );
    }
    return (
        <ul
            role="listbox"
            className="absolute bottom-full left-0 mb-1 max-h-56 w-56 overflow-y-auto rounded-md border bg-popover py-1 shadow-md"
        >
            {candidates.map((candidate, index) => (
                <li key={candidate.id}>
                    <button
                        role="option"
                        aria-selected={index === activeIndex}
                        onMouseEnter={() => onHover(index)}
                        // mousedown 而不是 click：click 之前 textarea 会先失焦，光标位置就丢了
                        onMouseDown={(event) => {
                            event.preventDefault();
                            onPick(candidate.name);
                        }}
                        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs ${
                            index === activeIndex ? 'bg-accent text-foreground' : 'hover:bg-muted/60'
                        }`}
                    >
                        <span className="size-1.5 rounded-full" style={{ background: candidate.color }} />
                        <span className="truncate">{candidate.name}</span>
                        {candidate.isOwner && <span className="ml-auto text-xs text-muted-foreground">owner</span>}
                    </button>
                </li>
            ))}
        </ul>
    );
}

function Composer({
    conversation,
    roomId,
    running,
    extras,
}: {
    conversation: ReturnType<typeof conversationOf>;
    roomId: string;
    running: boolean;
    /** 输入框底栏那一行（上下文 / 模型 / 作业）—— 壳层给，surface 只负责摆位置 */
    extras?: React.ReactNode;
}) {
    const draft = useDraft(roomId, 'composer');
    const [submitting, setSubmitting] = React.useState(false);
    const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    const candidates = useMentionCandidates(roomId);
    // 粘贴 / 拖拽 / 选图：上传在**发送之前**（失败的图还能重试，不会变成气泡里的裂图）
    const attachments = useComposerAttachments(conversation, roomId);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    // 贴了图、但当前模型不收图 —— 发之前就说清楚，别等上游 400（服务端也会兜一层）
    const rooms = useRooms();
    const providers = useProviders();
    // 模型键在**角色**上（房间级 modelKey 已于 2026-11-27 退役）：
    // 取这个房间主成员对应的机器人配置，没有就空串（= 跟随默认模型）
    const botProfiles = useBotProfiles();
    const room = rooms.find((item) => item.id === roomId);
    const modelKeyOfRoom =
        // 成员可能是实例 id（`bot-<领域>`）：优先用它带的 profileId，老库没有就退回 botId
        botProfiles.find((profile) => profile.id === (room?.members[0]?.profileId ?? room?.members[0]?.botId))
            ?.modelKey ?? '';
    const noVision = attachments.items.length > 0 && !acceptsImages(providers, modelKeyOfRoom);

    /**
     * @ 补全的规则全在 chat-core（`mentionQuery` / `filterMentionCandidates` / `completeMention` /
     * `moveActive`）—— 那里是**单一真源**，因为两面必须给出同样的候选与同样的补全结果。
     * 这里只留两件 UI 自己的事：高亮第几个、以及「用户按过 Esc 就先别弹了」。
     */
    const query = mentionQuery(draft.text);
    const matches = React.useMemo(
        () => (query === null ? [] : filterMentionCandidates(candidates, query)),
        [candidates, query],
    );
    const [active, setActive] = React.useState(0);
    const [dismissed, setDismissed] = React.useState(false);
    const menuOpen = query !== null && !dismissed;

    // query 一变（继续打字 / 重打一个 @）高亮回到第一个
    React.useEffect(() => {
        setActive(0);
    }, [query]);

    const pick = (name: string) => {
        const next = completeMention(draft.text, name);
        draft.setText(next);
        setDismissed(false);
        setActive(0);
        // 补全插在末尾，光标跟过去；命令式的选区要等受控 value 落到 DOM 之后再设
        requestAnimationFrame(() => {
            const element = textareaRef.current;
            if (element === null) return;
            element.focus();
            element.setSelectionRange(next.length, next.length);
        });
    };

    const send = () => {
        const text = draft.text.trim();
        if (submitting) return;
        // 图还在上传（refs 仍是 undefined）：这时候发出去 = **静默丢图**。
        // 用户实测报过「第一次发出去 bot 没收到图，重发才收到」—— 就是这一瞬间按了发送。
        // 不直接拦住不吭声，也不假装发成功：说清楚，让他等缩略图出来。
        if (attachments.busy) {
            attachments.warn('图还在上传，等缩略图出来再发（就一下）');
            return;
        }
        // 空正文 + 有附件是合法的（贴一张图什么都不打）
        if (text === '' && attachments.refs === undefined) return;
        setSubmitting(true);
        // 发送成功才清草稿与附件；失败两者都留着（用户能重发，不用重新贴一遍）
        void conversation
            .send(text, attachments.refs)
            .then(() => {
                draft.clearIfMatches(text);
                attachments.clear();
            })
            .catch(() => undefined)
            .finally(() => {
                setSubmitting(false);
                // 发完把焦点还给输入框。点发送键会让它变成 disabled，焦点掉到 <body>；
                // 之后按方向键/空格/PageDown 就不再滚消息区，而是滚整个页面 ——
                // 用户报的「发言后焦点跳到历史最上面」就是这一步丢的。
                textareaRef.current?.focus();
            });
    };

    return (
        <div className="border-t bg-background px-4 py-3">
            {draft.status === 'error' && (
                <div className="pb-1 text-xs text-destructive">
                    草稿未保存：{draft.error ?? '网络错误'}（重试中，内容还在）
                </div>
            )}
            {/*
             * 官方 prompt-input 的形状（2026-11-26 对齐 docs/ai-elements/base/prompt-input）：
             * 一个 InputGroup 就是整个输入区 —— 文本域 + 底栏（工具与发送都在框内）。
             * 之前是「手写圆角大框 + 里面再套一个 InputGroup + 外面再接一条 ComposerBar」，
             * 于是有两层边框，而工具条其实落在框外，看起来就还是个单行输入框。
             */}
            {/* 待发附件与提示：放在输入框**上方** —— 与「刚贴进来」的动作最近 */}
            <AttachmentsRow items={attachments.items} onRemove={attachments.remove} busy={attachments.busy} />
            {noVision && (
                <div className="pb-1 text-xs text-destructive">
                    当前模型不收图：这张图不会送进模型（想让它看，到底栏切一个带 🖼 的模型）
                </div>
            )}
            {attachments.error !== undefined && (
                <div className="pb-1 text-xs text-destructive">{attachments.error}</div>
            )}
            <div
                className="relative"
                onDragOver={(event) => {
                    // 只有真的拖了文件才拦：否则「拖选文字」也会变成 drop 目标
                    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
                }}
                onDrop={(event) => {
                    const files = Array.from(event.dataTransfer.files);
                    if (files.length === 0) return;
                    event.preventDefault();
                    attachments.addFiles(files);
                }}
            >
                {menuOpen && (
                    <MentionMenu candidates={matches} activeIndex={active} onPick={pick} onHover={setActive} />
                )}
                <InputGroup>
                    <InputGroupTextarea
                        ref={textareaRef}
                        value={draft.text}
                        onChange={(event) => {
                            draft.setText(event.target.value);
                            setDismissed(false);
                        }}
                        onPaste={(event) => {
                            // 剪贴板里既有文字又有图时只拦「有文件」那一种：
                            // 拦掉纯文字粘贴会让人没法在输入框里粘链接。
                            //
                            // **二选一，不合并**：`items` 更准（带 kind），有文件就只用它；
                            // 它为空才回退 `files`。曾经把两者合并再按 `name|size|lastModified`
                            // 去重，结果从网页复制的一张图变成了两张 —— `items` 那条是派生出来的
                            // File，时间戳与 `files` 那份不一样，去重键对不上（用户实测报的）。
                            const transfer = event.clipboardData;
                            const fromItems = Array.from(transfer.items)
                                .filter((item) => item.kind === 'file')
                                .map((item) => item.getAsFile())
                                .filter((file): file is File => file !== null);
                            const files = fromItems.length > 0 ? fromItems : Array.from(transfer.files);
                            if (files.length > 0) {
                                event.preventDefault();
                                attachments.addFiles(files);
                                return;
                            }
                            // 有「文件」类型却读不到内容（少数浏览器/终端只给文件引用不给字节）：
                            // 说清楚该怎么绕，别静默什么都不做
                            if (transfer.types.includes('Files')) {
                                event.preventDefault();
                                attachments.warn('这条粘贴没带文件内容，拿不到图片字节 —— 把文件拖进来，或点回形针选');
                            }
                        }}
                        onKeyDown={(event) => {
                            // IME 组合态：这里的回车 / Tab / 方向键都是输入法自己的，先让它上屏 / 选词
                            if (event.nativeEvent.isComposing) return;
                            // 浮层开着时：上下选、Enter/Tab 确认、Esc 关。这几键不能落到「发送」上。
                            if (menuOpen) {
                                if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setDismissed(true);
                                    return;
                                }
                                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                    if (matches.length === 0) return;
                                    event.preventDefault();
                                    setActive((current) =>
                                        moveActive(current, event.key === 'ArrowDown' ? 1 : -1, matches.length),
                                    );
                                    return;
                                }
                                if (event.key === 'Enter' || event.key === 'Tab') {
                                    const picked = matches[active];
                                    if (picked !== undefined) {
                                        event.preventDefault();
                                        pick(picked.name);
                                        return;
                                    }
                                }
                            }
                            // IME 组字中的 Enter 是上屏，不是发送
                            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                                event.preventDefault();
                                send();
                            }
                        }}
                        rows={1}
                        placeholder="和这个实体对话…（@ 选 bot、粘贴/拖入图片）"
                        className="max-h-40 flex-none p-3 text-sm"
                    />
                    {/* 底栏：工具在左、发送在右（官方 prompt-input 的摆法）。
                    工具条原先在框外单独一行，现在回到框内 —— 这也是用户 2026-11-24 的原话。 */}
                    <InputGroupAddon align="block-end" className="gap-1 pr-1.5 pb-1">
                        {extras}
                        <WorkflowStartMenu roomId={roomId} />
                        {/* 选图 / 选文件：粘贴与拖拽之外的第三条入口 ——
                            它也是唯一能被自动化测到的入口（拖拽要构造 DataTransfer） */}
                        <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            className="hidden"
                            onChange={(event) => {
                                const files = Array.from(event.target.files ?? []);
                                if (files.length > 0) attachments.addFiles(files);
                                // 清空 value：同一个文件连选两次也要能再触发一次 change
                                event.target.value = '';
                            }}
                        />
                        <InputGroupButton
                            size="icon-sm"
                            className={running ? undefined : 'ml-auto'}
                            disabled={!attachments.supported || submitting}
                            title={attachments.supported ? '添加附件（也可以直接粘贴 / 拖进来）' : '当前后端不支持附件'}
                            onClick={() => fileInputRef.current?.click()}
                        >
                            <Paperclip className="size-4" />
                        </InputGroupButton>
                        {running ? (
                            <InputGroupButton
                                size="icon-sm"
                                className="ml-auto"
                                title="停止生成"
                                onClick={() => conversation.cancel()}
                            >
                                <Square className="size-4" />
                            </InputGroupButton>
                        ) : (
                            <InputGroupButton
                                size="icon-sm"
                                className="ml-auto"
                                title="发送"
                                disabled={(draft.text.trim() === '' && attachments.refs === undefined) || submitting}
                                onClick={send}
                            >
                                <Send className="size-4" />
                            </InputGroupButton>
                        )}
                    </InputGroupAddon>
                </InputGroup>
            </div>
        </div>
    );
}

/**
 * 输入框里的「启动工作流」（2026-12-02）。
 *
 * 用户定的入口位置：**就在输入窗口**，不再在房间顶部挂一条横幅。
 * 按钮 → 弹出模板选择器（`workflow.templates`）→ 选中即启动（绑定任务账本的第一个顶层目标），
 * 然后跳到 `/workflow/<runId>` 看盒流进度。
 *
 * 只在任务房出现：工作流绑的是 goal，项目房 / 工作流房没有这个锚点。
 */
function WorkflowStartMenu({ roomId }: { roomId: string }): React.JSX.Element | null {
    const rooms = useRooms();
    const room = rooms.find((item) => item.id === roomId);
    const [open, setOpen] = React.useState(false);
    const [templates, setTemplates] = React.useState<{ id: string; name: string }[]>([]);
    const [goal, setGoal] = React.useState<{ id: string; title: string } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState('');
    const [error, setError] = React.useState('');

    const isTask = room?.type === 'task';

    React.useEffect(() => {
        if (!open || !isTask) return;
        let alive = true;
        setError('');
        void Promise.all([diy2.workflow.templates(), diy2.units.list(roomId)])
            .then(([templateResult, board]) => {
                if (!alive) return;
                const rows = (templateResult as { rows?: unknown[] }).rows ?? [];
                setTemplates(rows as { id: string; name: string }[]);
                const first = board.rows.find((row) => row.parent === null);
                setGoal(first === undefined ? null : { id: first.id, title: first.title });
            })
            .catch((reason: unknown) => {
                if (alive) setError(reason instanceof Error ? reason.message : String(reason));
            });
        return () => {
            alive = false;
        };
    }, [open, isTask, roomId]);

    if (!isTask) return null;

    const start = (templateId: string): void => {
        if (goal === null || busy) return;
        setBusy(true);
        setNote('');
        void diy2.workflow
            .start({ taskId: roomId, goalId: goal.id, templateId })
            .then((result) => {
                const id = (result as { roomId?: string }).roomId ?? '';
                setNote(`已启动 → ${id}`);
                setOpen(false);
                setTimeout(() => {
                    window.location.assign(`/workflow/${id}`);
                }, 400);
            })
            .catch((reason: unknown) => setNote(reason instanceof Error ? reason.message : String(reason)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="relative">
            <InputGroupButton
                size="xs"
                title="启动工作流"
                onClick={() => setOpen((value) => !value)}
                className={open ? 'bg-accent' : undefined}
            >
                <WorkflowIcon className="size-3.5" />
                工作流
            </InputGroupButton>
            {open && (
                <div className="absolute bottom-full left-0 z-30 mb-2 w-64 rounded-lg border border-border bg-popover p-2 shadow-md">
                    <div className="px-1 pb-1 text-xs text-muted-foreground">启动工作流</div>
                    {error !== '' && <div className="px-1 pb-1 text-xs text-destructive">{error}</div>}
                    {goal === null ? (
                        <div className="px-1 text-xs text-muted-foreground">这个任务的账本里还没有目标</div>
                    ) : (
                        <>
                            <div className="truncate px-1 pb-1 text-xs text-muted-foreground">目标：{goal.title}</div>
                            {templates.length === 0 ? (
                                <div className="px-1 text-xs text-muted-foreground">没有可用模板</div>
                            ) : (
                                templates.map((template) => (
                                    <button
                                        key={template.id}
                                        type="button"
                                        disabled={busy}
                                        onClick={() => start(template.id)}
                                        className="w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50"
                                    >
                                        {template.name}
                                        <span className="ml-2 font-mono text-muted-foreground">{template.id}</span>
                                    </button>
                                ))
                            )}
                            {note !== '' && <div className="px-1 pt-1 text-xs text-muted-foreground">{note}</div>}
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

/**
 * 「▶ 跑工作流」入口（2026-12-01，**已被输入框的 WorkflowStartMenu 取代**，保留作参考）。
 *
 * v1 直接取第一个顶层目标（用户口径：只关注当前目标、不做排队与并行）——
 * 需要选哪个目标时再改成选择器，现在多一个弹窗只是多一步。
 */
function StartWorkflowBar({ roomId }: { roomId: string }): React.JSX.Element | null {
    const rooms = useRooms();
    const room = rooms.find((item) => item.id === roomId);
    const [goal, setGoal] = React.useState<{ id: string; title: string } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState('');
    const [loadError, setLoadError] = React.useState('');

    // 只在任务房显示：工作流房已经有控制 view，再挂一个「跑工作流」既重复又误导。
    React.useEffect(() => {
        let alive = true;
        void diy2.units
            .list(roomId)
            .then((board) => {
                if (!alive) return;
                const first = board.rows.find((row) => row.parent === null);
                setGoal(first === undefined ? null : { id: first.id, title: first.title });
            })
            .catch((error: unknown) => {
                if (alive) setLoadError(error instanceof Error ? error.message : String(error));
            });
        return () => {
            alive = false;
        };
    }, [roomId, room?.type]);

    if (room !== undefined && room.type !== 'task') return null;
    if (loadError !== '') {
        return (
            <div className="px-6 pt-2 text-xs text-destructive">工作流入口读失败：{loadError}</div>
        );
    }
    if (goal === null) {
        // 读到了但账本里没有目标：显式说一句（否则「按钮不出现」看起来像坏了）
        return <div className="px-6 pt-2 text-xs text-muted-foreground">工作流：这个任务的账本里还没有目标</div>;
    }
    return (
        <div className="flex items-center gap-2 px-6 pt-2 text-xs">
            <button
                type="button"
                disabled={busy}
                onClick={() => {
                    setBusy(true);
                    void diy2.workflow
                        .start({ taskId: roomId, goalId: goal.id })
                        .then((res) => {
                            setNote(`已启动 → 工作流 room ${res.roomId}（刷新侧栏可见）`);
                            setTimeout(() => window.location.reload(), 900);
                        })
                        .catch((error: unknown) => {
                            setNote(error instanceof Error ? error.message : String(error));
                        })
                        .finally(() => setBusy(false));
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 hover:bg-accent disabled:opacity-50"
            >
                ▶ 跑工作流：{goal.title}
            </button>
            {note !== '' && <span className="text-muted-foreground">{note}</span>}
        </div>
    );
}

/**
 * 工作流控制 view（2026-12-01）：顺序条 + 时间序列 + 继续/停止。
 *
 * 数据两源、都不新开 RPC：
 *   · `room.data`（server 每次推进都写回）：steps / stepBots / cursor / round / status；
 *   · `items`（本房间的消息流）：步骤 bot 说的话 = 节点事件（提示词由宿主以 bot 身份发，
 *     用开头那句「你在跑一个工作流的第 N/M 步」认出来并排除）。
 */
/**
 * 工作流左栏（B 方案：流程与输出分离，2026-12-01）。
 *
 * 左边只管「流程走到哪」：步骤竖排、当前步高亮、每步最新结论、底部继续/停止；
 * 右边仍是原来的聊天流 —— 看细节去右边，看进度看左边，不再挤在一条顶部横条里。
 */
function WorkflowSidebar({ roomId, items }: { roomId: string; items: Item[] }): React.JSX.Element | null {
    const rooms = useRooms();
    const room = rooms.find((item) => item.id === roomId);
    const [busy, setBusy] = React.useState(false);
    if (room?.type !== 'workflow') return null;

    const rawSteps = room.data['steps'];
    const steps = Array.isArray(rawSteps) ? rawSteps.filter((step): step is string => typeof step === 'string') : [];
    if (steps.length === 0) return null;
    const stepBots = (room.data['stepBots'] ?? {}) as Record<string, string>;
    const botToStep = new Map(Object.entries(stepBots).map(([step, bot]) => [bot, step]));
    const cursor = typeof room.data['cursor'] === 'string' ? room.data['cursor'] : '';
    const round = typeof room.data['round'] === 'number' ? room.data['round'] : 0;
    const status = typeof room.data['status'] === 'string' ? room.data['status'] : 'running';
    const runId = typeof room.data['runId'] === 'string' ? room.data['runId'] : '';
    const label =
        status === 'done' ? '已完成' : status === 'paused' ? '已暂停' : status === 'aborted' ? '已中止' : '运行中';

    // 每步最新一条结论（步骤 bot 说的、不是宿主发的提示词）
    const latest = new Map<string, { conclusion: string; at: number }>();
    for (const item of items) {
        if (item.type !== 'chat') continue;
        const author = item.author;
        if (author === undefined || !botToStep.has(author.id)) continue;
        const text = item.data.text;
        if (text.startsWith('你在跑一个工作流的第')) continue;
        const lines = text.split('\n').filter((line: string) => line.trim() !== '');
        latest.set(botToStep.get(author.id) ?? '', { conclusion: lines.at(-1) ?? '', at: item.at });
    }

    const act = (kind: 'pause' | 'continue' | 'stop'): void => {
        if (runId === '' || busy) return;
        setBusy(true);
        void diy2.workflow[kind](runId)
            .then(() => window.location.reload())
            .catch((error: unknown) => {
                setBusy(false);
                window.alert(error instanceof Error ? error.message : String(error));
            });
    };

    return (
        <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-muted/10">
            <div className="border-b border-border px-3 py-2">
                <div className="text-xs font-medium">工作流</div>
                <div className="text-xs text-muted-foreground">
                    {label}
                    {round > 0 ? ` · 第 ${String(round)} 轮` : ''}
                </div>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-auto p-2">
                {steps.map((step) => {
                    const current = step === cursor;
                    const info = latest.get(step);
                    const bad = info !== undefined && info.conclusion.includes('打回');
                    return (
                        <div
                            key={step}
                            className={
                                current
                                    ? 'rounded-md border border-sky-500/40 bg-sky-500/5 px-2 py-1.5'
                                    : 'rounded-md px-2 py-1.5'
                            }
                        >
                            <div className="flex items-center gap-1.5 text-xs">
                                <span
                                    className={`size-1.5 rounded-full ${
                                        current ? 'bg-sky-500' : info === undefined ? 'bg-muted-foreground/40' : bad ? 'bg-destructive' : 'bg-emerald-500'
                                    }`}
                                />
                                <span className="font-mono">{step}</span>
                                {current && <span className="ml-auto text-sky-500">当前</span>}
                            </div>
                            {info !== undefined && (
                                <div className={`mt-1 line-clamp-2 text-xs ${bad ? 'text-destructive' : 'text-muted-foreground'}`}>
                                    {info.conclusion}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
            <div className="flex gap-1.5 border-t border-border p-2">
                {status === 'running' && (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => act('pause')}
                        className="h-7 flex-1 rounded-md border border-border text-xs hover:bg-accent disabled:opacity-50"
                    >
                        暂停
                    </button>
                )}
                {status === 'paused' && (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => act('continue')}
                        className="h-7 flex-1 rounded-md border border-border text-xs hover:bg-accent disabled:opacity-50"
                    >
                        继续
                    </button>
                )}
                {(status === 'running' || status === 'paused') && (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => act('stop')}
                        className="h-7 flex-1 rounded-md border border-border text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
                    >
                        停止
                    </button>
                )}
            </div>
        </aside>
    );
}

export function ShadcnSurface({ targetId, composerExtras }: { targetId: string; composerExtras?: React.ReactNode }) {
    const shell = useStore();
    // 这个房间自己的排队数（`queued` / `delivering`）。聊天窗口是**事实的来源**：
    // 侧栏那颗沙漏、标题栏那颗 queued 胶囊都是它的投影 —— 所以这里也得有，
    // 否则用户看得见「别处在排队」却在自己正在看的窗口里找不到原因（用户 2026-11-27）。
    const queued = useQueuedOf(targetId);
    const conversation = conversationOf(targetId);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);

    // 停某个成员：入口在「那一轮的底行」（房间状态条不再重复谁在跑）
    const stopBot = React.useCallback((botId: string) => conversation.stop(botId), [conversation]);

    const entries = React.useMemo(
        () =>
            buildTimeline(state.items, state.deliveries, shell.bots, {
                speaking: state.speaking,
                asks: state.asks,
                answered: state.answered,
                turns: state.turns,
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

    // 上下文概况：时间线顶部那条「已压缩」框要的折叠数 / 摘要正文。
    // 只在一轮跑完时拉一次（自动压缩发生在那一步），不开轮询。
    const sessions = shell.sessions[targetId] ?? [];
    const running = state.running;
    React.useEffect(() => {
        actions.refreshSessions(targetId);
    }, [targetId, running]);

    const inner = (
        <div className="flex min-h-0 flex-1 flex-col">
            {state.error !== undefined && state.error !== '' && (
                <ErrorBar error={state.error} onRetry={conversation.reload} />
            )}
            {/* 顶部常驻：描述的是「更早」，不跟消息一起滚走 —— 也免得干扰“滑到顶补一窗”的边界 */}
            <div className="px-6 pt-2">
                {/*
                 * 历史分页（2026-11-26）：服务端默认只发最近 400 条 —— 6000+ 条的房间里
                 * 全量回包 5.7 MB，JSON.parse + 渲染就是 2~5 秒的长任务（切任务/点输入框卡）。
                 *
                 * 点它**不要再一次全量**（那是给“几百兆的会话”留的最大一个坑）：`loadMore`
                 * 每次把窗口翻一倍，回包永远可控；真要看到头就多点几下。
                 */}
                {state.truncated === true && (
                    <button
                        onClick={() => conversation.loadMore()}
                        title="每次加载当前的再一倍（不是一次全量）"
                        className="my-1 w-full rounded border border-border/60 px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
                    >
                        上面还有 {Math.max(0, (state.totalItems ?? 0) - state.items.length)} 条更早的消息未加载 ·
                        点此再加载一倍
                    </button>
                )}
                <CompactCutBar sessions={sessions} />
            </div>
            {/*
             * 滚动的「谁说了算」交给 MessageScroller：
             *   · autoScroll —— 人在底部时跟随新内容，上翻就不打扰；
             *   · defaultScrollPosition="last-anchor" —— 进来先定位到最后一条用户消息；
             *   · scrollAnchor 挂在用户回合上（见 MessageList）—— 新问题落顶部、回复在它下面长。
             * 以前这套（贴底跟随 + 回底按钮 + 补窗）是手写的 40 行 state + ref。
             */}
            <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                <MessageScroller className="relative min-h-0 flex-1">
                    <ThreadViewport entries={entries} roomId={targetId} onStopBot={stopBot} />
                    {/* 上翻看历史时的「回到最新」：显隐与位移动画自己管（data-active） */}
                    <MessageScrollerButton className="rounded-full" />
                </MessageScroller>
            </MessageScrollerProvider>
            {/* 排队提示：只在真有投递排队时出现，一条细行，不折叠也不弹窗 ——
                它不是「要你动手」，是个「稍等」的说明（判据与侧栏那颗沙漏同源）。 */}
            {queued > 0 && (
                <div className="flex items-center gap-1.5 px-6 pb-1 text-xs text-muted-foreground">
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
            <div className="px-6">
                <RoomStatusBar roomId={targetId} surfaceId="shadcn" />
            </div>
            <Composer conversation={conversation} roomId={targetId} running={state.running} extras={composerExtras} />
        </div>
    );

    if (shell.rooms.find((item) => item.id === targetId)?.type !== 'workflow') return inner;
    return (
        <div className="flex min-h-0 flex-1">
            <WorkflowSidebar roomId={targetId} items={state.items} />
            <div className="flex min-h-0 flex-1 flex-col">{inner}</div>
        </div>
    );
}
