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
    Brain as BrainIcon,
    ChevronDown as ChevronDownIcon,
    Paperclip,
    Sparkles,
    Plus,
    Send,
    Square,
    Terminal as TerminalIcon,
    Workflow as WorkflowIcon,
    X as XIcon,
} from 'lucide-react';
import * as React from 'react';

import { skillCommand, useSkills, type SkillRow } from '../../skills';
import { ComposerEditor, type ComposerEditorHandle } from '../../composer/composerEditor';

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
import {
    botDisplayName,
    canManualRetry,
    factOf,
    fmtDuration,
    humanizeToolError,
    parseBashHead,
    sourceLabelOf,
    type ErrorFacts,
    type EventSource,
} from '@diy-agent/chat-core';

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
    Marker,
    MarkerContent,
} from '@diy-agent/ui-shadcn';

import { toYamlDisplay } from '../../lib/yaml';

import { AskCard } from '../../components/AskCard';
import { TraceLedger } from '../../components/TraceLedger';
import { DEFAULT_CONVERSATION_VIEW, type ConversationView } from '../../view';
import { AuthorName } from '../../components/AuthorName';
import { ScopeBadge } from '../../components/ScopeBadge';
import { OriginTag } from '../../components/OriginTag';
import { takeLocate } from '../../originLocate';
import { AttachmentsRow } from '../../components/AttachmentsRow';
import { MessageAttachments } from '../../components/MessageAttachments';
import { useComposerAttachments } from '../../components/useComposerAttachments';
import { acceptsImages, modelLabel } from '../../models';
import { CopyButton } from '../../components/CopyButton';
import { BotAvatar } from '../../components/BotAvatar';
import { flashAskCardWhenRendered, registerAskJumper } from '../../askJump';
import { openLinkInNewWindow } from '../../links';
import { formatAtAbsolute, formatClock } from '../../model';
import { ErrorBar } from '../../components/ErrorBar';
import { ErrorCard, ORIGIN_LABEL } from '../../components/ErrorCard';
import { JobCard } from '../../components/JobCard';
import { CompactRequestCard, CompactResultCard } from '../../components/CompactCard';
import { Markdown } from '../../components/Markdown';
import { ChatStatusBar } from '../../components/ChatStatusBar';
import { RetryButton } from '../../components/RetryButton';
import { LiveStatusLine } from '../../components/LiveStatusLine';
import { TurnFooter } from '../../components/TurnFooter';
import { useDraft } from '../../drafts';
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
        const rest = Object.entries(record).filter(
            ([other, item]) => other !== key && other !== 'description' && item !== undefined,
        );
        return {
            label,
            text:
                rest.length === 0
                    ? value
                    : `${value}\n\n（附带参数）\n${toYamlDisplay(Object.fromEntries(rest))}`,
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
    if (rest.length > 0) parts.push(`（其他）\n${toYamlDisplay(Object.fromEntries(rest))}`);
    return { label: error !== undefined ? '错误' : '输出', text: parts.join('\n\n'), failed: error !== undefined };
}

/**
 * 工具自报的「在干什么」一句话（bash / pwsh / run_code 的 `description` 参数，
 * 2026-12-12 对齐 dsh）：卡片拿它当标题 —— 命令 / 代码本体收在展开体里。
 */
function intentOf(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object') return undefined;
    const v = (args as Record<string, unknown>).description;
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/**
 * 绝对路径缩成 `~/…`（只认 `/Users/<名>` / `/home/<名>` 这种一眼能认出来的 home 前缀）。
 *
 * 为什么在前端做：卡上那行要的是「哪块地方」，完整绝对路径除了把行推长没别的用处；
 * 而服务端送的 `cwd` 是原样的绝对路径（那是要真去跑的，不能改）。
 */
function shortPath(path: string): string {
    return path.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

/**
 * 正文落在库外的输出：用头尾预览画，标题写清「有多长」——
 * 不把 31MB 拉进浏览器，也不让用户以为「没输出」（2026-11-28）。
 *
 * 路径不进标题（人排障要的是**能看**，不是能复制一个相对路径）：
 * 点开 `GET /api/tool-output?call=<itemId>` 就是全文（2026-11-30）。
 */
function offloadedOf(
    output: ToolOutputRef | undefined,
    /** bash / pwsh：预览的开头就是结果头，把它从正文里去掉（头已经画成 chips 了） */
    stripShellHead = false,
): { label: string; text: string; failed: boolean } | undefined {
    if (output === undefined) return undefined;
    const head = stripShellHead ? (parseBashHead(output.preview.head)?.body ?? output.preview.head) : output.preview.head;
    const size =
        output.bytes >= 1024 * 1024
            ? `${(output.bytes / 1048576).toFixed(1)}MB`
            : `${Math.max(1, Math.round(output.bytes / 1024))}KB`;
    const text =
        output.preview.tail === ''
            ? head
            : `${head}\n\n……（中间省略）……\n\n${output.preview.tail}`;
    return { label: `输出 · ${size} / ${output.lines.toLocaleString()} 行`, text, failed: false };
}

function stringify(value: unknown): string {
    try {
        // 人读的版本是 YAML，不是 JSON（2026-12-11 用户再提「嵌套 JSON 很难阅读」）：
        // 源码视图早就改成 YAML 了，工具结果还停在 JSON，两边不一致。
        return toYamlDisplay(value);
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
function ProcessGroup({ runs, live, chatId }: { runs: Run[]; live?: boolean; chatId?: string }) {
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
                    {/* 卡左缩进只留一条竖线的宽度（2026-12-13 用户连说两次「向左移一格」）——
                        层级由竖线本身表达，不靠 padding */}
                    <div className="mt-1 flex flex-col gap-1 border-l border-border pl-1">
                        {runs.map((run, index) =>
                            run.kind === 'reasoning' ? (
                                <ReasoningBlock
                                    key={`r${index}`}
                                    text={run.text}
                                    chars={run.chars}
                                    truncated={run.truncated === true}
                                    {...(run.botId === undefined ? {} : { botId: run.botId })}
                                    {...(run.turn === undefined ? {} : { turn: run.turn })}
                                />
                            ) : run.kind === 'text' ? (
                                <Markdown key={`t${index}`} text={run.text} onLinkClick={openLinkInNewWindow} />
                            ) : run.kind === 'tool' ? (
                                run.tools.map((tool) => (
                                    <ToolRow key={tool.id} tool={tool} live={live === true} chatId={chatId} />
                                ))
                            ) : null,
                        )}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** 思考的字数：`812 字` / `1.2k 字`（折叠行上只给这个量级，不给全文） */
function fmtChars(n: number): string {
    if (n < 1000) return `${String(n)} 字`;
    if (n < 10_000) return `${(n / 1000).toFixed(1)}k 字`;
    return `${String(Math.round(n / 1000))}k 字`;
}

/**
 * 一段思考：**单行**折叠态 ——「🧠 想了想 · 1.2k 字 <开头文本…>」，点一下才展开全文。
 *
 * 形态对齐 shadcn/ai-elements 的 `Reasoning`（`vercel/workflow-examples/.../ai-elements/reasoning.tsx`）：
 * `Collapsible` + 一行 trigger（图标 + 文案 + chevron 旋转）+ 展开体。
 * 差别只有两处：① 默认**不展开**（用户 2026-12-13：「默认单行折叠态，点击后才展开」）；
 * ② trigger 上带正文开头（ai-elements 默认写「Thought for N seconds」，我们要看到在说什么）。
 */
function ReasoningBlock({
    text,
    chars,
    truncated,
    botId,
    turn,
}: {
    text: string;
    chars: number;
    truncated: boolean;
    botId?: string;
    turn?: number;
}) {
    const [open, setOpen] = React.useState(false);
    // 全文**按需加载**：时间线里只存开头 400 字（投影层的选择），展开时才去 /api/reasoning 取 ——
    // 历史里有几十上百条思考，首屏不该把它们的正文一起拖下来（2026-12-13 用户：「惰性加载」）。
    const [full, setFull] = React.useState<string | undefined>(undefined);
    const [loading, setLoading] = React.useState(false);
    const canLoad = truncated && botId !== undefined && turn !== undefined;
    const toggle = () => {
        const next = !open;
        setOpen(next);
        if (!next || !canLoad || full !== undefined || loading) return;
        setLoading(true);
        void fetch(`/api/reasoning?bot=${encodeURIComponent(botId)}&turn=${String(turn)}`)
            .then((response) => (response.ok ? response.text() : Promise.reject(new Error('no'))))
            .then((loaded) => setFull(loaded))
            .catch(() => {})
            .finally(() => setLoading(false));
    };
    // 单行：换行压成空格，剩下交给 `truncate`
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return (
        <div className="min-w-0">
            <button
                type="button"
                aria-expanded={open}
                onClick={toggle}
                className="flex w-full min-w-0 items-center gap-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
                <BrainIcon className="size-3 shrink-0" />
                <span className="shrink-0">
                    想了想 · {fmtChars(chars)}
                    {truncated ? '（只存了开头）' : ''}
                </span>
                {!open && <span className="min-w-0 truncate">{oneLine}</span>}
                <ChevronDownIcon
                    className={`ml-auto size-3 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
                />
            </button>
            {open && (
                <pre className="mt-1 max-h-96 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap wrap-break-word text-muted-foreground">
                    {full ?? text}</pre>
            )}
            {open && loading && <span className="text-xs text-muted-foreground">加载全文…</span>}
            {open && full === undefined && !loading && canLoad && (
                <span className="text-xs text-destructive">取全文失败（先显示已存的开头）</span>
            )}
        </div>
    );
}

/** 卡片里的长正文只带前 120 字，点这行就**就近展开**（2026-12-13 用户：「太麻烦了」） */
const PREVIEW_CHARS = 120;

/**
 * 长正文：默认只显示前 120 字 + 一行「…（历史里只带前 120 字，原文 N 字）」，
 * 点它**就地展开**（再点收起）—— 不再有「查看全文」/「放大」两个按钮，也不弹层。
 *
 * 正文外置（超 64KB）时这里只有预览：展开时才去 `/api/tool-output?call=` 取全文 ——
 * 与原来那个链接同一个端点，只是把「新开一页」改成「就地换掉这一块」。
 */
function ToolText({
    label,
    text,
    failed,
    total,
    unit = '字',
    load,
}: {
    label: string;
    text: string;
    failed?: boolean;
    /** 原文总量（缺省 = 这段文字的字符数）；正文外置时传行数 */
    total?: number;
    unit?: '字' | '行';
    /** 展开时取全文（正文外置 / 被裁的情况）；不传 = 本地就有全文 */
    load?: () => Promise<string>;
}) {
    const [full, setFull] = React.useState<string | undefined>(undefined);
    const [open, setOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [failedToLoad, setFailedToLoad] = React.useState(false);
    const chars = total ?? text.length;
    const preview = text.slice(0, PREVIEW_CHARS);
    const more = chars > preview.length || load !== undefined;
    return (
        <CodeBlock size="sm" variant={failed === true ? 'destructive' : 'default'}>
            <CodeBlockHeader>
                <CodeBlockTitle>{label}</CodeBlockTitle>
            </CodeBlockHeader>
            {/* 折叠态**不要 max-h**：120 字 + 提示行本来就这么高，再限高就又变成「显示不全」
                （真渲染实测：`max-h-24` 时 scrollHeight 153 > clientHeight 96，提示行被滚到了视口外）。 */}
            <CodeBlockContent wrap className={open ? 'max-h-96' : undefined}>
                {open ? (full ?? text) : preview}
                {more && (
                    <button
                        type="button"
                        className="mt-1 block cursor-pointer text-left text-xs text-muted-foreground underline-offset-2 hover:underline"
                        onClick={() => {
                            if (open) {
                                setOpen(false);
                                return;
                            }
                            setOpen(true);
                            if (load === undefined || full !== undefined) return;
                            setBusy(true);
                            setFailedToLoad(false);
                            void load()
                                .then((loaded) => setFull(loaded))
                                .catch(() => setFailedToLoad(true))
                                .finally(() => setBusy(false));
                        }}
                    >
                        {open ? '收起' : `…（历史里只带前 ${PREVIEW_CHARS} 字，原文 ${chars} ${unit}）`}
                    </button>
                )}
                {busy && <span className="ml-2 text-xs text-muted-foreground">加载中…</span>}
                {failedToLoad && <span className="ml-2 text-xs text-destructive">取全文失败，再点一次重试</span>}
            </CodeBlockContent>
        </CodeBlock>
    );
}

function ToolRow({ tool, live, chatId }: { tool: TimelinePart & { kind: 'tool' }; live: boolean; chatId?: string }) {
    // 后台作业（job / bash background）单独成卡：普通工具行只剩 name + target，而用户要看的
    // 是 run id / 状态 / 退出码 / 输出（判据在 chat-core 的 `jobOf`）
    const job = jobOf(tool);
    if (job !== undefined) return <JobCard view={job} live={live} />;

    const target = toolTargetOf(tool);
    const status = TOOL_STATUS[tool.state];
    const failed = status === 'error';
    // 工具产出的图（read_image 看过的）：像人贴的图那样画出来，让人看得见 bot 看的是什么。
    // 有图时默认展开，否则藏在折叠里跟没显示一样。
    const refs = tool.attachments;
    const hasAttachments = refs !== undefined && refs.length > 0;
    const readAttachment = chatId === undefined ? undefined : conversationOf(chatId).readAttachment;
    // 入参 / 输出按**工具的已知形状**渲染，而不是一律 `JSON.stringify`：
    // 用户 2026-11-27：「tool 显示的是纯 json，有更好的显示组件吗」。`{"command":"pwd"}`
    // 这层括号是数据结构的痕迹，不是他关心的东西 —— 他要看的是「跑了什么、输出了什么」。
    // 所以先认几个高频键（命令 / 路径 / 查询），认得出来就只显示那个值；认不出来才回退 JSON。
    const input = inputOf(tool.args);
    // bash / pwsh 的**完整头**（`execute` 返回值里那份；`slimBashHead` 只改发给模型的那一份）：
    // 参数行 / 事实行 / 正文都从这里拆，正文块里不再重复 10 行头（2026-12-12 用户）。
    // 正文外置时 ops 条目里没有 `result` 全文，但「库外输出」的预览开头就是原文开头 —— 头在那儿。
    const isShell = tool.name === 'bash' || tool.name === 'pwsh';
    const shellText =
        typeof tool.result === 'string' ? tool.result : (tool.output === undefined ? '' : tool.output.preview.head);
    const bash = isShell ? parseBashHead(shellText) : undefined;
    // 失败原因排在输出前面：坏入参的工具**根本没有 result**，这时「为什么失败」就是全部正文。
    // 入参校验失败（模型漏给必填参数）翻成人话，原文收在下面 —— 2026-12-12 用户裁「只改显示层」。
    const humanized = tool.error === undefined ? undefined : humanizeToolError(tool.error.message);
    const failure =
        tool.error === undefined
            ? undefined
            : {
                  label: humanized === undefined ? '错误' : humanized.label,
                  text:
                      humanized === undefined
                          ? tool.error.message
                          : `${humanized.summary}\n\n—— 原始报错 ——\n${humanized.raw}`,
                  failed: true,
              };
    // 两条判据：`output` = 正文在库外（超 64KB）；否则用 `result`（小输出 / 老数据）
    const bashBody =
        bash === undefined || bash.body === '' ? undefined : { label: '输出', text: bash.body, failed: false };
    // 有头的时候**不要再回退到整段文本**：那份文本开头就是 10 行头，等于把人刚省掉的噪音又显示一遍。
    // 头在、正文空 = 这条命令没输出，正文块就不出（事实行里已经有「退出 0 · 0 B」）。
    const plain = bash === undefined ? outputOf(tool.result) : undefined;
    const output = failure ?? offloadedOf(tool.output, isShell) ?? bashBody ?? plain;
    // 官方 ai-elements 的 Tool 就是「Trace 里一行 + 有输出时套一层 Collapsible」：
    // 标题说清发生了什么（Running / Ran / Failed），展开体分 Input / Output 两块。
    // 标题优先用模型自报的意图（`description` 参数），没有才回退到工具名 + 目标
    const intent = intentOf(tool.args);
    /*
     * 标题 = `工具名: 目标`（2026-12-12 用户：不要把「正在运行 / 失败 / 已运行」这些动词写进去，
     * 啰嗦）。状态由图标与颜色表达（运行中 = Loader、失败 = X），标题只说清跑的是什么。
     */
    const title =
        intent === undefined && target === undefined ? tool.name : `${tool.name}: ${intent ?? target}`;

    /*
     * bash / pwsh 卡只要**一行**（2026-12-13 用户：`~/git/diy/diy: 列全部 worktree 与哪些分支已合入 main 305ms`）：
     * `cwd: 意图 耗时`。原来两行（标题行 + 参数/事实行），第二行把每条命令都撑高了。
     * 其余事实（退出码 / 体积 / 限时 / 后台）在展开体里 —— 点开就能看到。
     */
    const shellCwd = (() => {
        const cwd = (tool.args as { cwd?: unknown } | null | undefined)?.cwd;
        return typeof cwd === 'string' && cwd !== '' ? shortPath(cwd) : undefined;
    })();
    const shellMs = (() => {
        // 优先用落库时存下的（老数据没有 → 再试试从结果头里 parse，外置预览常 parse 不出来）
        if (tool.durationMs !== undefined) return fmtDuration(tool.durationMs);
        const raw = bash === undefined ? undefined : factOf(bash.fields, 'duration_ms');
        const n = raw === undefined ? undefined : Number.parseInt(raw, 10);
        return n === undefined || !Number.isFinite(n) ? undefined : fmtDuration(n);
    })();
    /*
     * 失败信号仍要露在这一行：命令 `exit≠0` 时工具本身常常仍是 ok（`grep` 没命中就是这样），
     * 单行卡如果把「退出 1」收进展开体，就等于把它藏了 —— 只在非 0 / 超时 / 被杀时补一个徽标。
     */
    const shellBadge = (() => {
        if (tool.exitCode !== undefined && tool.exitCode !== 0) return `退出 ${String(tool.exitCode)}`;
        if (bash !== undefined) {
            const exit = factOf(bash.fields, 'exit_code');
            if (exit !== undefined && exit !== '0') return `退出 ${exit}`;
        }
        if (bash?.fields.timed_out === 'true') return '超时';
        if (bash?.fields.killed === 'true') return '被杀';
        return undefined;
    })();
    const shellHead = (
        <>
            {shellCwd !== undefined && <span className="shrink-0">{shellCwd}:</span>}
            <span className="min-w-0 truncate">{intent ?? target ?? ''}</span>
            {shellMs !== undefined && <span className="shrink-0 tabular-nums">{shellMs}</span>}
            {shellBadge !== undefined && <span className="shrink-0 text-destructive">{shellBadge}</span>}
        </>
    );
    const head = (
        <TraceLine status={failed ? 'error' : undefined}>
            <TraceIcon>{failed ? <XIcon /> : <TerminalIcon />}</TraceIcon>
            {isShell ? shellHead : <TraceTitle className="truncate">{title}</TraceTitle>}
            {live && status === 'running' && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
        </TraceLine>
    );
    // 没有 args / result 就没什么可展开的 —— 保持纯一行（官方也是这个规则：
    // 「a plain TraceLine while it runs, a TraceCollapsible once its output arrives」）
    if (input === undefined && output === undefined && !hasAttachments) {
        return (
            <Trace className="my-1">
                {head}
            </Trace>
        );
    }

    return (
        <Trace className="my-1">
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
                        <ToolText
                            label={output.label}
                            text={output.text}
                            failed={failed || output.failed}
                            {...(tool.output === undefined ? {} : { total: tool.output.lines, unit: '行' as const })}
                            {...(tool.output === undefined && tool.result === undefined
                                ? {}
                                : {
                                      // 展开时才取全文（原来那个「查看全文」链接的端点）。
                                      // 超大正文（> 2MB）**不在主线程里展开**：一次点击就把几十 MB 拉进 JS 内存，
                                      // 所以交给浏览器原生打开（端点支持 Range）—— 与原 `<a target=_blank>` 同一条路。
                                      load: async () => {
                                          const url = `/api/tool-output?call=${encodeURIComponent(tool.id)}`;
                                          if ((tool.output?.bytes ?? 0) > 2 * 1024 * 1024) {
                                              window.open(url, '_blank', 'noopener');
                                              return '[原文超过 2 MB，已在新窗口打开]';
                                          }
                                          return (await fetch(url)).text();
                                      },
                                  })}
                        />
                    )}
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** 「动词 + 工具名 + 目标」拼成一行标题：目标太长时由外层 truncate 收尾 */
/** 轮级 / 兜底用的薄壳：有 facts 就渲染卡片，没有就是一句话（老数据照旧） */
function ErrorBox({ text, facts, retry }: { text: string; facts?: ErrorFacts; retry?: RetrySpec }) {
    return <ErrorCard message={text} facts={facts} {...(retry === undefined ? {} : { action: <RetryButton {...retry} /> })} />;
}

/** 「重发这一轮」需要的东西：房间 + 人说的那句话（`retryTextOf` 给的） */
type RetrySpec = { chatId: string; text: string };

/** 一个 assistant 条目内部的块（正文 / 工具组 / 提问卡 / 失败） */
function RunsView({
    runs,
    chatId,
    live,
    retryText,
}: {
    runs: Run[];
    chatId: string;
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
                            /*
                             * 重试按钮**只出现在这一轮底行**（用户 2026-12-10：按钮位置固定放左边）。
                             * 错误块这里只交代「什么错」，不再各挂一颗 —— 否则失败时一屏两颗按钮，
                             * 位置还各不相同。
                             */
                        />
                    );
                if (block.kind === 'ask')
                    return (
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
                // 压缩结论卡：像 ask 卡一样是这一轮回复里的一个块（不是单独的时间线行）
                if (block.kind === 'compact')
                    return <CompactResultCard key={`c${index}`} notice={block.part.compact} />;
                if (block.kind === 'text')
                    return <Markdown key={`t${index}`} text={block.text} onLinkClick={openLinkInNewWindow} />;
                return <ProcessGroup key={`p${index}`} runs={block.runs} live={live === true} chatId={chatId} />;
            })}
        </>
    );
}

/** 系统消息卡片：图标 + 来源 + 时间 + 正文 + 「源代码」（原始 JSON） */
function SystemNotice({ entry, text }: { entry: TimelineEntry; text: string }): React.JSX.Element {
    const [source, setSource] = React.useState(false);
    const raw = React.useMemo(
        () =>
            JSON.stringify(
                {
                    kind: entry.kind,
                    at: entry.at,
                    author: entry.author,
                    visibility: entry.visibility,
                    workflow: entry.workflow,
                    parts: entry.parts,
                    deliveries: entry.deliveries,
                },
                null,
                2,
            ),
        [entry],
    );
    return (
        <>
            {/* 用户 2026-12-10：`--- 系统: xxxxx ---` 一条横线，下面跟一张卡说清详细内容 */}
            <SystemLine summary={text} {...(entry.source === undefined ? {} : { source: entry.source })} />
            <div className="my-1 rounded-lg border border-border bg-card px-2.5 py-2">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <TerminalIcon className="size-3 shrink-0" />
                    <Time at={entry.at} />
                    <ScopeBadge visibility={entry.visibility} />
                    <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-5 shrink-0 px-1 text-xs text-muted-foreground"
                        onClick={() => setSource((value) => !value)}
                    >
                        {source ? '收起' : '源代码'}
                    </Button>
                </div>
                <div className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-xs leading-5 text-foreground/90">
                    {text}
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

/** 摘要：第一行、截断到 48 字 —— 横线那一行只当标题用，全文在下面的卡里 */
function summaryOf(text: string): string {
    const line = text.trim().split('\n')[0] ?? '';
    return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

/**
 * `--- 系统: xxxxx ---`：checkpoint 式横线 + 一句摘要（用户 2026-12-10 指定格式）。
 *
 * 摘要优先取**出处**（`sourceLabelOf`：插件名 / 模块名 / 作业），没有出处才退回正文首行
 * —— 用户原话「这个是不是能改为出处，比如 plugin、module 等」。
 */
function SystemLine({
    source,
    origin,
    summary,
}: {
    source?: EventSource;
    /** 错误归因（`ErrorFacts.origin` 的中文标签）：比「系统: bot」有信息量 */
    origin?: string;
    summary: string;
}): React.JSX.Element {
    const label = origin ?? sourceLabelOf(source);
    return (
        <Marker variant="separator" className="mt-1">
            <MarkerContent className="max-w-[85%] text-center text-xs text-muted-foreground">
                系统: {label ?? summaryOf(summary)}
            </MarkerContent>
        </Marker>
    );
}

function EntryView({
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
    /** 模型名要查目录（`muse-spark-1.3-contributor` → 「Muse Spark 1.3 (Contributor)」） */
    const providers = useProviders();
    /** 本房间的 bot 显示名统一成 `bot`（见 chat-core 的 `botDisplayName`）—— 只订阅 bot 表 */
    const bots = useBots();
    if (entry.kind === 'notice') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        // 后台作业收口：带结构化事实的画卡片（run id / 状态 / 退出码 / 输出尾部）
        if (entry.job !== undefined) return <JobCard view={jobViewOfNotice(entry.job, text)} />;
        // 压缩两态：请求（要开始压缩了 + 可点开的指令原文）与结论卡（压了多少 / 摘要可展开）
        if (entry.compact?.kind === 'request') return <CompactRequestCard notice={entry.compact} text={text} />;
        if (entry.compact?.kind === 'result') return <CompactResultCard notice={entry.compact} />;
        // 系统提示（2026-12-04 用户）：**不要画成 bot 消息**，也不是「一条细横线中间夹一句」
        // —— 改成系统卡片：谁发的 + 时间 + 「源代码」，正文完整可读。
        // 工作流的执行指令就落在这里，人要看的是「它到底说了什么」，不是一行灰字。
        return <SystemNotice entry={entry} text={text} />;
    }

    // 系统身份发的消息（工作流的执行指令、控制动作）：**不是 bot 说话**，不画头像，
    // 一律是系统卡片（用户 2026-12-04）
    if (entry.author?.role === 'system') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        return <SystemNotice entry={entry} text={text} />;
    }

    if (entry.kind === 'error') {
        /*
         * 系统信息（2026-12-10 用户：「这种是系统信息，应该没有头像，只有 checkpoint 这种
         * 特殊格式的系统卡需要一个特殊的横线分割」）。
         *
         * 之前它套着 bot 外壳（头像 + 名字 + 角色 + 可见性），读起来像「bot 说了句报错」；
         * 可「模型目录里没有 xxx」不是某个 bot 说的话，是这一轮**没跑起来**的原因。
         * 现在照 ai-elements base 的 checkpoint：一条横线 + 一句说明，点击看详情（title）。
         * 重试按钮仍然只在底行（上一版这里还各挂一颗，失败时一屏两颗）。
         */
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        const errorPart = entry.parts.find((part) => part.kind === 'error');
        return (
            <>
                <SystemLine
                    summary={text}
                    {...(entry.source === undefined ? {} : { source: entry.source })}
                    {...(errorPart?.kind === 'error' && errorPart.facts !== undefined
                        ? { origin: ORIGIN_LABEL[errorPart.facts.origin] }
                        : {})}
                />
                {/* 出错 ⇒ 下面挂的是**错误卡**（带机器码 / 归因 / HTTP / 原始）；不是一行文字了事 */}
                <ErrorCard
                    message={text}
                    {...(errorPart?.kind === 'error' && errorPart.facts !== undefined ? { facts: errorPart.facts } : {})}
                />
            </>
        );
    }

    if (entry.kind === 'typing') {
        // 这条占位条目的**唯一作用**就是“有东西在跑”，具体的那一行已经搬到输入框上沿了
        // （u104，2026-12-13）。这里留空：它的位置一换就会把状态行拽着跳，而那正是要修的事。
        // 条目本身不能删 —— 时间线要靠它占住“这一轮还没结束”这个事实。
        return null;
    }

    if (entry.kind === 'user') {
        const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        const failed = entry.deliveries.filter((delivery) => delivery.state === 'failed');
        return (
            <Message align="end">
                <MessageContent>
                    {/* 附件在气泡**上方**（图比文字更该先看到）；
                        只有附件没有正文时不出空气泡 —— 空 Bubble 会留一道边 */}
                    <MessageAttachments
                        {...(entry.attachments === undefined ? {} : { refs: entry.attachments })}
                        read={(attachment) =>
                            conversationOf(chatId).readAttachment?.(attachment) ??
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
                        // variant 对齐 shadcn ai-elements base chat 的示例：人的气泡是 `muted` 浅色，
                        // 靠**右对齐**区分「我说的」，不是靠一块实心深色（2026-12-10 用户对照 ~/git-ref）
                        <Bubble align="end" variant={failed.length > 0 ? 'destructive' : 'muted'}>
                            <BubbleContent className="whitespace-pre-wrap break-words">{text}</BubbleContent>
                        </Bubble>
                    )}
                    <div className="flex items-center gap-2 self-end pr-1 text-xs text-muted-foreground">
                        {/* 回执（2026-12-03 用户）：room 能发言就得让人知道话去了哪 ——
                            「发给：dev」/「没有接收人」都在这一行，不让一句话看起来凭空消失。 */}
                        {entry.receipt !== undefined && (
                            <span title={entry.receipt.reason}>
                                {entry.receipt.names.length > 0
                                    ? `发给：${entry.receipt.names.join('、')}`
                                    : (entry.receipt.reason ?? '没有接收人')}
                            </span>
                        )}
                        {failed.length > 0 && (
                            <span className="text-destructive">{failed.map((d) => `${d.name} 未送达`).join('、')}</span>
                        )}
                        <Time at={entry.at} />
                        {/* 复制这条用户消息（2026-12-10 用户：「用户消息下面需要 copy 按钮」）。
                            与 assistant 那边同一个 `CopyButton`（1.5s 的「已复制」反馈也在里头）。 */}
                        {text !== '' && <CopyButton text={text} title="复制这条消息" />}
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
        // 版式（2026-12-04 用户）：**头像 + 名字同一行，内容从下一行起**。
        // 之前用 Message/MessageAvatar/MessageContent 的左右两栏，头像独占 26px 一列、
        // 正文往里缩 —— 多 bot 的房间里左边缘整片空白，看不出层级。
        <div className="group">
            <div className="mb-1 flex items-center gap-1.5 text-xs">
                <BotAvatar author={entry.author} chatId={chatId} size={continuation ? 16 : 20} />
                {continuation ? (
                    <>
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {entry.author === undefined
                                ? 'bot'
                                : botDisplayName(bots, entry.author.id, chatId, entry.author.name)}
                        </span>
                        <span className="text-muted-foreground opacity-70">↳ 接着上一条继续</span>
                    </>
                ) : (
                    <>
                        <span className="font-medium" style={{ color: entry.author?.color }}>
                            {entry.author === undefined
                                ? 'bot'
                                : botDisplayName(bots, entry.author.id, chatId, entry.author.name)}
                        </span>
                        {/* 工作流归属（2026-12-03）：这条属于哪个工件、哪一步 —— 对话与 Flow view
                            的共同语言。没有 workflow 元数据的普通对话不显示。 */}
                        {entry.workflow !== undefined && (
                            <span className="rounded border border-border px-1 font-mono text-[10px] text-muted-foreground">
                                {entry.workflow.unitId ?? 'run'}
                                {entry.workflow.nodeId === undefined ? '' : ` · ${entry.workflow.nodeId}`}
                            </span>
                        )}
                        <span className="text-xs text-muted-foreground">
                            <Time at={entry.turn?.startedAt ?? entry.at} />
                        </span>
                        {/*
                         * 这一条回复是哪个模型跑的（2026-12-05 用户要求）。
                         *
                         * 为什么必须可见：刚出过「换了模型没生效」—— 配置里改了、会话还跑老的，
                         * 界面上看不出区别，只能事后猜。把**实际生效**的 modelKey 贴在名字这一行，
                         * 一眼就能对账。数据来自服务端 `turn.end`（不是前端猜的配置值）。
                         * 老数据没记模型名 → 不画占位，省得让人以为「用的就是未设置」。
                         */}
                        {entry.turn?.modelKey !== undefined && entry.turn.modelKey !== '' && (
                            <span
                                className="shrink-0 rounded border border-border px-1 font-mono text-[10px] text-muted-foreground"
                                title={`这一轮实际用的模型：${entry.turn.modelKey}`}
                            >
                                {modelLabel(providers, entry.turn.modelKey)}
                            </span>
                        )}
                        {copyable !== '' && (
                            // 悬停才浮现：常驻的复制按钮会让每条回复都多一行视觉噪音
                            <CopyButton
                                text={copyable}
                                className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
                            />
                        )}
                    </>
                )}
            </div>
            <div className="min-w-0">
                <RunsView runs={runs} chatId={chatId} live={entry.waiting === true} {...(retryText === undefined ? {} : { retryText })} />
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
                    chatId={chatId}
                    {...(retryText === undefined ? {} : { retryText })}
                />
            </div>
        </div>
    );
}

/**
 * 消息列表单独 memo：输入框每敲一个字都会让 Surface 重渲染，
 * 但整棵消息树（含 Markdown 解析）不该跟着重算 —— 不 memo 的话长会话里输入会明显卡。
 */
const MessageList = React.memo(function MessageList({
    entries,
    chatId,
    onStopBot,
    locate,
}: {
    entries: readonly TimelineEntry[];
    chatId: string;
    onStopBot?: (botId: string) => void;
    /** 外部要求「滚到某条 + 高亮」：seq 变了就执行一次（工作流左栏点卡片用，2026-12-04） */
    locate?: { itemId: string; seq: number } | undefined;
}) {
    // **只有最后一条用户消息**是锚点。之前写的是「每条 user 都是」，126 条消息的会话里就有
    // 37 个锚点 —— 组件的锚点解析（取可见区内最后一个）在这种密度下会把初始位置定到最上面，
    // 于是进房间 / 发完消息就停在历史顶部（用户报的「自动滚到最上面」）。
    // 语义上锚点本来也该是「当前这一轮的起点」，历史回合没有资格当参考系。
    // 每条 bot 条目「重发这一轮」要发的那句话（往前最近一条人话）。
    // 一次算全表：retryTextOf 是 O(n)，逐条算就是 O(n²)，长会话里会卡输入。
    // 跨房间跳转：到这边之后滚到来源那条（一次性；找不到就等渲染几帧再试）
    /** 上一次执行过的外部 locate 序号（同一 seq 不重复滚） */
    const lastLocateSeq = React.useRef(-1);
    React.useEffect(() => {
        const pending = takeLocate(chatId);
        const external =
            locate !== undefined && locate.seq !== lastLocateSeq.current ? locate.itemId : undefined;
        if (locate !== undefined) lastLocateSeq.current = locate.seq;
        const itemId = pending ?? external;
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
    }, [chatId, entries, locate?.seq]);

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
                        {/* 跨房间消息：标明来源房间并可跳过去（`post_message`） */}
                        {entry.origin !== undefined && <OriginTag origin={entry.origin} />}
                        <EntryView
                            entry={entry}
                            chatId={chatId}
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
    chatId,
    onStopBot,
    locate,
    olderHint,
}: {
    entries: readonly TimelineEntry[];
    chatId: string;
    onStopBot?: (botId: string) => void;
    /** 外部要求「滚到某条 + 高亮」：seq 变了就执行一次（工作流左栏点卡片用，2026-12-04） */
    locate?: { itemId: string; seq: number } | undefined;
    /**
     * 「还有更早的消息」那条按钮：**放进滚动内容第一条**（不是列表上方的常驻条）——
     * 只有翻到顶上才看得见（用户 2026-12-09）。
     */
    olderHint?: React.ReactNode;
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
            /* 左右留白**与输入框同宽**（2026-12-13 用户：「和文本输入框对齐一致」，输入区是 px-4）；
               纵向仍留一点，避免首条贴住区域头 */
            className="px-4 py-4"
        >
            <MessageScrollerContent>
                {entries.length === 0 ? null : olderHint}
                {entries.length === 0 ? (
                    <div className="mt-16 text-center text-sm text-muted-foreground">
                        还没有消息。发一句，或 @ 一个 bot。
                    </div>
                ) : (
                    <MessageList entries={entries} chatId={chatId} onStopBot={onStopBot} />
                )}
            </MessageScrollerContent>
        </MessageScrollerViewport>
    );
}

/** @ 候选浮层：键盘可达（上下选、Enter/Tab 确认、Esc 关），鼠标也能点 */
/**
 * 子序列匹配（对齐 VS Code 命令面板）：输入的每个字符按顺序出现在目标里就算命中。
 *
 *   `w`   → workflow ✓
 *   `wf`  → w…f…workflow ✓
 *   `wa`  → workflow ✗（没有 a）
 *
 * 为什么不是前缀匹配：`/wf` 命中不了 `/workflow` 会让人以为没有这个命令（2026-12-03 用户报）。
 */
function fuzzyMatch(query: string, target: string): boolean {
    const q = query.toLowerCase();
    if (q === '') return true;
    const t = target.toLowerCase();
    let i = 0;
    for (const ch of t) {
        if (ch === q[i]) i += 1;
        if (i === q.length) return true;
    }
    return false;
}

/**
 * 技能详情卡（主从结构里的「详情」）。
 *
 * 2026-12-12 用户：「每个选择能否在 list 顶部再显示一个详细信息卡片，包括其所在目录
 * 完整描述等信息？list + detail 主从结构」
 *
 * 为什么单拎一个组件：`+` 技能屏与 `/skill` 下拉都要用它 —— 两份写法迟早会飘。
 * 卡片里描述**可以折行**（列表行不折行，那是为了不把每行撑成两行）。
 */
function SkillDetailCard({ skill }: { skill: SkillRow }): React.JSX.Element {
    return (
        /*
         * `h-[7.5rem]` **固定高**（2026-12-12 用户：「detail 高度固定，现在乱跳」）——
         * 描述长短差得很远（有的 20 字、有的 300 字），不固定的话换一行整个弹层就蹦一下。
         * 描述区 `flex-1 overflow-y-auto`：内容长了在**卡片内部**滚，不撑高卡片。
         *
         * `bg-muted`（不带 /NN）= **不透明**：半透明的底叠在弹层上会映出身后的聊天内容，
         * 长描述读不清（同日另一条）。
         */
        <div className="mt-1 flex h-30 flex-col rounded-md border bg-muted p-2">
            <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap">
                <span className="truncate font-mono text-xs text-foreground">{skill.name}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{skill.source}</span>
            </div>
            <p className="mt-1 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                {skill.desc !== '' ? skill.desc : '（这个技能没有写描述）'}
            </p>
            <div className="mt-1 shrink-0 truncate font-mono text-xs text-muted-foreground" title={skill.path}>
                {skill.path}
            </div>
        </div>
    );
}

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
    // 高亮跟着滚（与 / 命令那个列表同一个毛病：选到下面几行时不会自动滚）
    const listRef = React.useRef<HTMLUListElement | null>(null);
    React.useEffect(() => {
        listRef.current
            ?.querySelector<HTMLElement>(`[data-mention-index="${activeIndex}"]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [activeIndex]);
    if (candidates.length === 0) {
        return (
            <div className="absolute inset-x-0 bottom-full mb-1 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-muted-foreground shadow-md">
                没有匹配的成员
            </div>
        );
    }
    return (
        <ul
            ref={listRef}
            role="listbox"
            /* 与输入框同宽（2026-12-12 用户：选项卡列表要和输入框一样宽）——
               `left-0 right-0` 对着外层那个 `relative`（整个输入区），不是这里的小盒子。 */
            className="absolute inset-x-0 bottom-full mb-1 max-h-56 overflow-y-auto rounded-md border bg-popover py-1 shadow-md"
        >
            {candidates.map((candidate, index) => (
                <li key={candidate.id}>
                    <button
                        role="option"
                        data-mention-index={index}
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
    chatId,
    running,
    extras,
    above,
}: {
    conversation: ReturnType<typeof conversationOf>;
    chatId: string;
    running: boolean;
    /** 输入框底栏那一行（上下文 / 模型 / 作业）—— 壳层给，surface 只负责摆位置 */
    extras?: React.ReactNode;
    /** 输入框**上方**的块（工作流的 bot 参数卡）—— 与待发附件同一区域，在这儿最近 */
    above?: React.ReactNode;
}) {
    const draft = useDraft(chatId, 'composer');
    const [submitting, setSubmitting] = React.useState(false);
    /** `/workflow/...` 命令的失败提示（成功就直接跳走，不留在页面上） */
    const [slashNote, setSlashNote] = React.useState('');
    /**
     * 输入框的编程接口（ComposerEditor 暴露的 handle）：插入 chip / 纯文本、聚焦、取文本。
     *
     * 为什么不再是 `textareaRef`：`<textarea>` 只能整份换文本，而技能命令要变成**一个节点**（chip）。
     */
    const editorRef = React.useRef<ComposerEditorHandle | null>(null);
    const candidates = useMentionCandidates(chatId);
    /** 技能清单（`+` 菜单与 `/skill:` 补全共用；按房间缓存，只拉一次） */
    const skills = useSkills(chatId);
    // 底栏的「当前对话对象」读这里：输入框里 @ 谁就跟谁（发送后 draft 清空 → 自动回主 bot）
    React.useEffect(() => {
        setComposerMentions(chatId, mentionIdsOf(draft.text, candidates));
    }, [draft.text, candidates, chatId]);
    // 粘贴 / 拖拽 / 选图：上传在**发送之前**（失败的图还能重试，不会变成气泡里的裂图）
    const attachments = useComposerAttachments(conversation, chatId);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    // 贴了图、但当前模型不收图 —— 发之前就说清楚，别等上游 400（服务端也会兜一层）
    const rooms = useChats();
    const providers = useProviders();
    const visionModelKey = useVisionModelKey();
    // 模型键在**角色**上（房间级 modelKey 已于 2026-11-27 退役）：
    // 取这个房间主成员对应的机器人配置，没有就空串（= 跟随默认模型）
    const botProfiles = useBotProfiles();
    const room = rooms.find((item) => item.id === chatId);
    const modelKeyOfRoom =
        // 成员可能是实例 id（`bot-<领域>`）：优先用它带的 profileId，老库没有就退回 botId
        botProfiles.find((profile) => profile.id === room?.botId)?.modelKey ?? '';
    // read_image 优先用全局 visionModel；没配置才看当前模型。当前模型只收文字
    // 不再等于「图不可读」—— 只要 visionModel 是 image-capable 就仍然能读。
    const visionKey = visionModelKey !== '' ? visionModelKey : modelKeyOfRoom;
    const noVision = attachments.items.length > 0 && !acceptsImages(providers, visionKey);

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

    /**
     * 斜杠命令（2026-12-03）：输入 `/` 弹命令，选 `/workflow` 后弹模板。
     *
     * 为什么不只做斜杠、把工作流按钮删掉：按钮一次点不到（要两级），而斜杠是**顺手**的
     * —— 但它得能提示，不能让人背模板 id。两者并存：`+` 菜单给发现，斜杠给熟练。
     */
    /**
     * 斜杠命令（2026-12-03 用户定）：**平铺**——每条完整命令就是一个候选，
     * `/w` 直接列出 `/workflow/dev-review`、`/workflow/unit-split`，不必先选 `/workflow` 再选模板。
     *
     * 为什么不分两级：中间那层 `/workflow` 本身不是一个能执行的东西，
     * 让它占位只会让人多点一次、多一拍（VS Code 的命令面板也是平铺的）。
     */
    const slashQuery = React.useMemo(() => {
        const text = draft.text.trim();
        if (!text.startsWith('/')) return null;
        const rest = text.slice(1);
        // 只允许命令字符（含 `/` 与 `:`）—— 写了空格就说明在写需求，菜单该收起。
        // `:` 是 2026-12-12 加的：技能子命令是 `/skill:<名>`（照 pi / dsh 的口径）。
        if (!/^[A-Za-z0-9_:/-]*$/.test(rest)) return null;
        // 分隔符统一成空格：匹配串里写的是 `skill diy-dev …`，而用户敲的是 `/skill:diy-dev`
        return rest.replace(/[/:]/g, ' ').trim();
    }, [draft.text]);
    const [templates, setTemplates] = React.useState<{ id: string; name: string }[]>([]);
    React.useEffect(() => {
        if (slashQuery === null || templates.length > 0) return;
        void diy2.flow
            .specList()
            .then((result) => {
                // 2026-12-14（#73）：旧 `workflow.templates` 已删；清单改从 `flow.specList` 拿
                // （库里改过的 + 内置的，服务端给两份）。
                const data = result as {
                    specs?: { id: string; name: string }[];
                    builtin?: { id: string; name: string }[];
                };
                const seen = new Set<string>();
                const rows = [...(data.specs ?? []), ...(data.builtin ?? [])].filter((row) => {
                    if (seen.has(row.id)) return false;
                    seen.add(row.id);
                    return true;
                });
                setTemplates(rows);
            })
            .catch(() => undefined);
    }, [slashQuery, templates.length]);
    const slashItems = React.useMemo(() => {
        if (slashQuery === null) return [];
        // match 里带 "workflow <模板 id>"：`/w`、`/wf`、`/unit`、`/workflow/unit` 都能命中
        const workflows = templates.map((item) => ({
            value: `/workflow/${item.id} `,
            label: `/workflow/${item.id}`,
            match: `workflow ${item.id}`,
            hint: item.name,
            kind: 'workflow' as const,
        }));
        /*
         * 技能是**子命令**（`/skill:<名>`，2026-12-12 用户定，照 pi / dsh 的口径）。
         * 匹配串里带上 description：用户记得的是「那个查日志的技能」，不是它的 kebab 名字，
         * 所以 `/log`、`/诊断` 也得能命中（子序列匹配）。
         */
        const skillItems = skills.map((skill) => ({
            value: skillCommand(skill.name),
            label: `/skill:${skill.name}`,
            match: `skill ${skill.name} ${skill.desc}`,
            hint: skill.desc,
            kind: 'skill' as const,
            // 挂着原行：选中项要在列表上方弹一张详情卡（名字 / 来源 / 完整 desc / 路径）
            skill,
        }));
        return [...workflows, ...skillItems].filter((item) => fuzzyMatch(slashQuery, item.match));
    }, [slashQuery, templates, skills]);
    const [slashActive, setSlashActive] = React.useState(0);
    const slashListRef = React.useRef<HTMLUListElement | null>(null);
    /**
     * 高亮跟看滚动（2026-12-12 用户报：按下键到底时列表不自动滚，高亮那行跑出可视区）。
     *
     * `block: 'nearest'`：只滚到「刚好可见」，不会把整段对话一起带下去；
     * 它滚的是**最近的滚动容器**（就是那个 `max-h-56 overflow-auto` 的 ul）。
     */
    React.useEffect(() => {
        const list = slashListRef.current;
        if (list === null) return;
        list.querySelector<HTMLElement>(`[data-slash-index="${slashActive}"]`)?.scrollIntoView({ block: 'nearest' });
    }, [slashActive]);
    React.useEffect(() => {
        setSlashActive(0);
    }, [slashQuery]);
    /** 当前高亮那条如果是技能就在上方给一张详情卡；`/workflow/xxx` 这种不是技能，不摆 */
    const activeSlashSkill: SkillRow | null = React.useMemo(() => {
        const picked = slashItems[slashActive] as { skill?: SkillRow } | undefined;
        return picked?.skill ?? null;
    }, [slashItems, slashActive]);
    /**
     * 把一串命令放进输入框。
     *
     * `2026-12-12 用户：/sdsd slash 命令需要选择后变成一个整体的标签` —— 所以技能命令走
     * `insertSkill`（Lexical 的 token 节点：退格一次整个没），其余命令（`/workflow/<id> `）
     * 仍是普通文本（它们后面要接一整个需求，做成 chip 反而碍事）。
     */
    const insertCommand = (text: string, options: { replace?: boolean } = {}): void => {
        const editor = editorRef.current;
        /*
         * `replace` = 这条命令是**从敲 `/…` 来的**：先把那串查询文本抹掉再插。
         *
         * 2026-12-12 用户报：「输入选择后输入框会留下 / /skill:c-mac-os 这两块文本」——
         * 因为插入是「追加到末尾」，而输入框里原来就躺着 `/……` 那段查询。
         * `+` 菜单进来的不清空（那种场合输入框里可能是已经写好的正文）。
         */
        if (options.replace === true && editor !== null) editor.clear();
        const skill = /^\/skill:([A-Za-z0-9_.-]+)\s*$/.exec(text);
        if (skill !== null) {
            if (editor !== null) editor.insertSkill(skill[1]!);
            else draft.setText(text);
            return;
        }
        if (editor !== null) editor.insertText(text);
        else draft.setText(text);
    };

    const pickSlash = (value: string): void => {
        insertCommand(value, { replace: true });
    };

    const pick = (name: string) => {
        const next = completeMention(draft.text, name);
        draft.setText(next);
        setDismissed(false);
        setActive(0);
        // 补全插在末尾，光标跟过去（Editor 的 value 同步会把光标放到末尾）
        requestAnimationFrame(() => editorRef.current?.focus());
    };

    const send = () => {
        const text = draft.text.trim();
        if (submitting) return;
        // 斜杠命令：`/workflow/<模板id> <一段需求>` —— 不起对话轮，直接起一次工作流运行。
        // 起完在本 room 留一张系统卡（服务端发），这里负责跳转。
        const slash = /^\/workflow\/([A-Za-z0-9_-]+)\s*([\s\S]*)$/.exec(text);
        if (slash !== null && room?.type === 'workflow') {
            // 工作流 room 里不再起工作流（2026-12-03 用户定）：嵌套 run 需要父等子的调度语义，
            // 现在没有。留一句提示，别让命令静默失败。
            setSlashNote('工作流里不能再起工作流 —— 请到任务房发起');
            return;
        }
        if (slash !== null) {
            const templateId = slash[1] ?? '';
            const speech = (slash[2] ?? '').trim();
            if (speech === '') {
                setSlashNote(
                    '工作流后面写一句需求；**多行 = 多个工作项**（例：/workflow/dev-review 甲\n乙\n丙）',
                );
                return;
            }
            setSlashNote('');
            setSubmitting(true);
            void diy2.flow
                // 2026-12-14（#73）：旧 `workflow.start` 已删，改走 `flow.start`。
                // title 在 flow 侧是必填，沿用旧壳的截断规则（首 24 字）。
                .start({ taskId: chatId, title: speech.slice(0, 24), speech, specId: templateId })
                .then((result) => {
                    draft.clearIfMatches(text);
                    const runId = (result as { runId?: string }).runId ?? '';
                    // **SPA 内导航 + 先刷新列表**，不整页刷新（2026-12-02 用户：应和从侧栏进去是同一个
                    // view；整页刷新会重新挂一遍壳，观感就是「另一个页面、另一种色调」）。
                    // 必须先刷：run 的 room 是**这一刻刚建的**，不刷的话 `navigate` 会在旧列表里
                    // 反查不到它 → 当坏地址静默落回第一个房间（2026-12-05 用户实测）。
                    if (runId !== '') void openEntity(addressOf('workflow', runId));
                })
                .catch((reason: unknown) =>
                    setSlashNote(`工作流没起来：${reason instanceof Error ? reason.message : String(reason)}`),
                )
                .finally(() => setSubmitting(false));
            return;
        }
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
                editorRef.current?.focus();
            });
    };

    /**
     * 按键决策（菜单开合 / Enter 发送 / IME 保护）。
     *
     * 为什么从 JSX 里搬到这儿、并且改成**原生** KeyboardEvent：Lexical 的按键走它自己的
     * 命令系统（插件里注册 `KEY_DOWN_COMMAND`），拿到的是原生事件 —— 判定只留一处，
     * 才不会出现「原来的 textarea 里能用、换编辑器后失灵」。
     */
    const handleKey = React.useCallback(
        (event: KeyboardEvent): void => {
            // IME 组合态：这里的回车 / Tab / 方向键都是输入法自己的，先让它上屏 / 选词
            if (event.isComposing) return;
            // 斜杠菜单：上下选、Enter/Tab 确认、Esc 收起（不然 `/` 一按回车就发出去了）
            if (!menuOpen && slashItems.length > 0) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    draft.setText('');
                    return;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    const delta = event.key === 'ArrowDown' ? 1 : -1;
                    setSlashActive((current) => {
                        const next = current + delta;
                        if (next < 0) return slashItems.length - 1;
                        if (next >= slashItems.length) return 0;
                        return next;
                    });
                    return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = slashItems[slashActive];
                    if (picked !== undefined) {
                        event.preventDefault();
                        pickSlash(picked.value);
                        return;
                    }
                }
            }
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
            // IME 组字中的 Enter 是上屏，不是发送（上面已经 return 过；这里再挡一次原生事件）
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                send();
            }
        },
        [menuOpen, slashItems, slashActive, matches, active, pickSlash, pick, send, draft],
    );

    return (
        <div className="border-t bg-background px-4 py-3">
            {draft.status === 'error' && (
                <div className="pb-1 text-xs text-destructive">
                    草稿未保存：{draft.error ?? '网络错误'}（重试中，内容还在）
                </div>
            )}
            {slashNote !== '' && <div className="pb-1 text-xs text-destructive">{slashNote}</div>}
            {/*
             * 官方 prompt-input 的形状（2026-11-26 对齐 docs/ai-elements/base/prompt-input）：
             * 一个 InputGroup 就是整个输入区 —— 文本域 + 底栏（工具与发送都在框内）。
             * 之前是「手写圆角大框 + 里面再套一个 InputGroup + 外面再接一条 ComposerBar」，
             * 于是有两层边框，而工具条其实落在框外，看起来就还是个单行输入框。
             */}
            {above}
            {/* 待发附件与提示：放在输入框**上方** —— 与「刚贴进来」的动作最近 */}
            <AttachmentsRow items={attachments.items} onRemove={attachments.remove} busy={attachments.busy} />
            {noVision && (
                <div className="pb-1 text-xs text-destructive">
                    没有可用视觉模型：这张图不会被读取（设置 visionModel，或切到带 🖼 的模型）
                </div>
            )}
            {attachments.error !== undefined && (
                <div className="pb-1 text-xs text-destructive">{attachments.error}</div>
            )}
            <div
                className="relative"
                /*
                 * 粘贴：只有**带文件**的那一种才拦（图片走附件上传，正文不进输入框）。
                 * 拦掉纯文字粘贴会让人没法往输入框里粘链接，所以二选一，不合并。
                 *
                 * 2026-12-12 换 Lexical 后它挂在外层：编辑器自己处理文本，我们只在
                 * 「有文件」时接手（那一秒编辑器什么都不会插）。
                 */
                onPaste={(event) => {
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
                    // 有「文件」类型却读不到内容（少数浏览器/终端只给文件引用不给字节）
                    if (transfer.types.includes('Files')) {
                        event.preventDefault();
                        attachments.warn('这条粘贴没带文件内容，拿不到图片字节 —— 把文件拖进来，或点回形针选');
                    }
                }}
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
                {!menuOpen && slashQuery !== null && slashItems.length > 0 && (
                    /* 主从：**列表在上、详情在下**（2026-12-12 用户第二轮：list 放上面、detail 放下面） */
                    <div className="absolute inset-x-0 bottom-full mb-1 flex flex-col gap-1">
                    <ul
                        ref={slashListRef}
                        role="listbox"
                        /* 与输入框**同宽** + 横竖都能滚（2026-12-12 用户：行不折行、列表跟输入框一样宽）。
                           不靠 `w-max`：那会让菜单比输入框宽/窄 —— 宽度只有输入区说了算。 */
                        className="max-h-56 overflow-auto rounded-md border bg-popover py-1 shadow-md"
                    >
                        {slashItems.map((item, index) => (
                            <li key={item.value}>
                                <button
                                    role="option"
                                    data-slash-index={index}
                                    aria-selected={index === slashActive}
                                    onMouseEnter={() => setSlashActive(index)}
                                    onMouseDown={(event) => {
                                        event.preventDefault();
                                        pickSlash(item.value);
                                    }}
                                    className={`flex w-full items-baseline gap-2 whitespace-nowrap px-2.5 py-1.5 text-left text-xs ${
                                        index === slashActive ? 'bg-accent text-foreground' : 'hover:bg-muted/60'
                                    }`}
                                >
                                    <span className="font-mono">{item.label}</span>
                                    <span className="text-muted-foreground">{item.hint}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                        {activeSlashSkill !== null && <SkillDetailCard skill={activeSlashSkill} />}
                    </div>
                )}
                {/* 结构：第一行 = 文本域 + 右侧「+ / 发送」；第二行 = 底栏 chips。
                    外层显式 `flex-col`：`cn-input-group` 的 `has-[>block-end]:flex-col` 只认
                    **直接子元素**，而这里 block-end 被包在第二行里 —— 不显式给就会退成 row。 */}
                <InputGroup className="h-auto flex-col">
                    <div className="flex w-full items-center">
                        {/* 「+」在**左边**（2026-12-12 用户：「把 + 按钮放到输入框左侧」）。
                            用 shadcn 的 `inline-start`（`order-first`），与发送那颗分居两端。 */}
                        <InputGroupAddon align="inline-start" className="shrink-0 gap-0.5 self-start pl-1.5 pt-1.5">
                            <PlusMenu
                                allowWorkflow={room?.type !== 'workflow'}
                                skills={skills}
                                attachDisabled={!attachments.supported || submitting}
                                onAttach={() => fileInputRef.current?.click()}
                                onInsert={insertCommand}
                            />
                        </InputGroupAddon>
                        <ComposerEditor
                            value={draft.text}
                            onChange={(text) => {
                                draft.setText(text);
                                setDismissed(false);
                            }}
                            onKey={handleKey}
                            placeholder="和这个实体对话…（@ 选 bot、粘贴/拖入图片）"
                            handleRef={editorRef}
                        />
                    {/* 发送 / 停止：「放进文本框里」（用户 2026-12-09，shadcn 的 inline-end 模式）。
                        「+」已经挪到左边（见上方 inline-start）。 */}

                    <InputGroupAddon align="inline-end" className="shrink-0 gap-0.5 self-start pt-1.5 pr-1.5">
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
                        {running ? (
                            <InputGroupButton size="icon-sm" title="停止生成" onClick={() => conversation.cancel()}>
                                <Square className="size-4" />
                            </InputGroupButton>
                        ) : (
                            <InputGroupButton
                                size="icon-sm"
                                title="发送"
                                disabled={(draft.text.trim() === '' && attachments.refs === undefined) || submitting}
                                onClick={send}
                            >
                                <Send className="size-4" />
                            </InputGroupButton>
                        )}
                    </InputGroupAddon>
                    </div>
                    {/* 第二行：底栏 chips（上下文 / 模型 / 费用 / 作业）。
                        「+」与发送不占这一行（用户 2026-12-09）—— 它们在文本域右侧。 */}
                    <InputGroupAddon align="block-end" className="gap-1 pr-1.5 pb-1">
                        {extras}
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
/**
 * 输入区左边那颗 **+**：附件与工作流的二级菜单（2026-12-03）。
 *
 * 为什么合成一个：两个独立按钮把输入区挤满，而它们都是「往这次对话里加东西」——
 * 一个入口、点开再分，是这一排该有的密度。
 */
function PlusMenu({
    onAttach,
    attachDisabled,
    onInsert,
    allowWorkflow = true,
    skills,
}: {
    onAttach: () => void;
    attachDisabled: boolean;
    onInsert: (text: string) => void;
    /** 工作流 room 里不给「启动工作流」入口（2026-12-03 用户：工作流里不能再起工作流） */
    allowWorkflow?: boolean;
    /** 当前房间能用的技能（`+` 菜单是发现路径，斜杠是熟练后的快路） */
    skills: readonly SkillRow[];
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [stage, setStage] = React.useState<'main' | 'workflow' | 'skills'>('main');
    const [templates, setTemplates] = React.useState<{ id: string; name: string }[]>([]);
    /** 技能那一屏的过滤词（技能动辄几十个，不给人一个输入框就只能滚） */
    const [skillQuery, setSkillQuery] = React.useState('');
    const skillMatches = React.useMemo(
        () => skills.filter((skill) => fuzzyMatch(skillQuery, `${skill.name} ${skill.desc}`)),
        [skills, skillQuery],
    );
    /*
     * 主从（2026-12-12 用户）：「每个选择能否在 list 顶部再显示一个详细信息卡片，
     * 包括其所在目录完整描述等信息？list + detail 主从结构」
     *
     * `hovered` 由鼠标悬停给；没有悬停时就用过滤后的第一条 —— 卡片永远有东西可看。
     */
    const [hovered, setHovered] = React.useState<SkillRow | null>(null);
    const detail = hovered ?? skillMatches[0] ?? null;

    React.useEffect(() => {
        if (!open || stage !== 'workflow' || templates.length > 0) return;
        void diy2.flow
            .specList()
            .then((result) => {
                // 2026-12-14（#73）：旧 `workflow.templates` 已删；清单改从 `flow.specList` 拿
                // （库里改过的 + 内置的，服务端给两份）。
                const data = result as {
                    specs?: { id: string; name: string }[];
                    builtin?: { id: string; name: string }[];
                };
                const seen = new Set<string>();
                const rows = [...(data.specs ?? []), ...(data.builtin ?? [])].filter((row) => {
                    if (seen.has(row.id)) return false;
                    seen.add(row.id);
                    return true;
                });
                setTemplates(rows);
            })
            .catch(() => undefined);
    }, [open, stage, templates.length]);

    return (
        /* 不在这里开 `relative`：菜单要跟输入框**同宽**（2026-12-12 用户），
           所以定位上下文交给外层那个包住整个输入区的 `relative`，
           否则 `w-full` 只能拿到这颗小按钮的宽。 */
        <div>
            <InputGroupButton
                size="icon-sm"
                title="添加（附件 / 技能 / 工作流）"
                onClick={() => {
                    setOpen((value) => !value);
                    setStage('main');
                    // 收起/重开时清掉上一轮悬停：卡片该回到「第一条」，不是上次那行
                    setHovered(null);
                }}
            >
                <Plus className="size-4" />
            </InputGroupButton>
            {open && (
                /* 与输入框同宽（2026-12-12 用户）；技能那一屏行不折行，长了横着滚 */
                <div className="absolute inset-x-0 bottom-full z-30 mb-1 rounded-lg border bg-popover p-1 shadow-md">
                    {stage === 'main' ? (
                        <>
                            <button
                                type="button"
                                disabled={attachDisabled}
                                onClick={() => {
                                    onAttach();
                                    setOpen(false);
                                }}
                                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60 disabled:opacity-50"
                            >
                                <Paperclip className="size-3.5" />
                                添加附件
                            </button>
                            {skills.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => setStage('skills')}
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                                >
                                    <Sparkles className="size-3.5" />
                                    使用技能
                                    <span className="ml-auto text-muted-foreground">{skills.length} ›</span>
                                </button>
                            )}
                            {allowWorkflow && (
                                <button
                                    type="button"
                                    onClick={() => setStage('workflow')}
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                                >
                                    <WorkflowIcon className="size-3.5" />
                                    启动工作流
                                    <span className="ml-auto text-muted-foreground">›</span>
                                </button>
                            )}
                        </>
                    ) : stage === 'skills' ? (
                        <>
                            <button
                                type="button"
                                onClick={() => setStage('main')}
                                className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
                            >
                                ‹ 返回
                            </button>
                            {/* 过滤框：照 shadcn 的 input，但只占一行高（菜单里不做带框的大控件） */}
                            <input
                                value={skillQuery}
                                onChange={(event) => setSkillQuery(event.target.value)}
                                placeholder="过滤技能…"
                                className="mb-1 w-full rounded-md border bg-background px-2 py-1 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                            />
                            {/* 横竖都能滚：行**不折行**（一折就把每行撑成两行，列表变一坨） */}
                            <div className="max-h-64 overflow-auto">
                                {skillMatches.length === 0 ? (
                                    <div className="px-2 py-1.5 text-xs text-muted-foreground">
                                        {skills.length === 0 ? '这个目录下没有技能' : '没有匹配的技能'}
                                    </div>
                                ) : (
                                    skillMatches.map((skill) => (
                                        <button
                                            key={skill.name}
                                            type="button"
                                            // 插进去的是 `/skill:<名> `：与服务端认的命令完全同一串
                                            onClick={() => {
                                                onInsert(skillCommand(skill.name));
                                                setOpen(false);
                                            }}
                                            title={`${skill.path}\n（${skill.source}）`}
                                            onMouseEnter={() => setHovered(skill)}
                                            onFocus={() => setHovered(skill)}
                                            className="flex w-max min-w-full items-baseline gap-2 whitespace-nowrap rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                                        >
                                            <span className="font-mono">{skill.name}</span>
                                            {skill.desc !== '' && (
                                                <span className="text-xs text-muted-foreground">{skill.desc}</span>
                                            )}
                                            <span className="shrink-0 text-xs text-muted-foreground">
                                                {skill.source}
                                            </span>
                                        </button>
                                    ))
                                )}
                            </div>
                            {/* 详情在**列表下方**（2026-12-12 用户：list 放上面、detail 放下面） */}
                            {detail !== null && <SkillDetailCard skill={detail} />}
                        </>
                    ) : (
                        <>
                            <button
                                type="button"
                                onClick={() => setStage('main')}
                                className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
                            >
                                ‹ 返回
                            </button>
                            {templates.length === 0 ? (
                                <div className="px-2 py-1.5 text-xs text-muted-foreground">没有可用模板</div>
                            ) : (
                                templates.map((template) => (
                                    <button
                                        key={template.id}
                                        type="button"
                                        onClick={() => {
                                            onInsert(`/workflow/${template.id} `);
                                            setOpen(false);
                                        }}
                                        className="w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                                    >
                                        {template.name}
                                        <span className="ml-2 font-mono text-muted-foreground">{template.id}</span>
                                    </button>
                                ))
                            )}
                        </>
                    )}
                </div>
            )}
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
            ) : (
                <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                    <MessageScroller className="relative min-h-0 flex-1">
                        <ThreadViewport
                            entries={entries}
                            chatId={targetId}
                            onStopBot={stopBot}
                            locate={locate}
                            olderHint={olderHint}
                        />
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
            <Composer
                conversation={conversation}
                chatId={targetId}
                running={state.running}
                extras={composerExtras}
                above={
                    <>
                        {composerAbove}
                        {/* 运行中的状态行固定在输入框上沿（u104）：位置不随消息列表变，只换里面的字 */}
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
            />
        </div>
    );

    return inner;
}
