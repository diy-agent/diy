// process.tsx —— 过程渲染件（批 19 / u63-a：从 entity-chat Surface.tsx 原样提取）。
//
// ProcessGroup / ReasoningBlock / ToolText / ToolRow：代码与 legacy 一致，仅把域 IO 与域组件
// （取思考全文 / 取工具输出全文 / 读附件 / 围栏动作 / Markdown / JobCard / MessageAttachments /
// CompactResultCard）改成从 `useChatViewPorts()` 取。

import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
    Brain as BrainIcon,
    CodeXml as CodeXmlIcon,
    ListTree as ListTreeIcon,
    Loader2,
    SquareTerminal as SquareTerminalIcon,
    Terminal as TerminalIcon,
    X as XIcon,
} from 'lucide-react';

import type { TimelinePart } from '@diy-agent/chat-core';
import { factOf, fmtDuration, humanizeToolError, jobOf, parseBashHead } from '@diy-agent/chat-core';
import {
    CodeBlock,
    CodeBlockContent,
    CodeBlockHeader,
    CodeBlockTitle,
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
    cn,
} from '@diy-agent/ui-shadcn';

import { CompactResultCard as SharedCompactResultCard } from '../compact-card';
import { AnsiText } from './ansi';
import {
    TOOL_STATUS,
    bytesOfText,
    inputOf,
    intentOf,
    linesOfText,
    offloadedOf,
    outputOf,
    outputStatOf,
    shortPath,
    stringify,
} from './format';
import { useChatViewPorts } from './ports';
import { toolTargetOf, type Run } from './shared';

/** 文本之间相邻的「过程」：思考 + 工具调用 + 压缩卡，收进一个 Trace 折叠组。 */
export function ProcessGroup({ runs, live }: { runs: Run[]; live?: boolean }): ReactNode {
    const ports = useChatViewPorts();
    const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
    const open = userOpen ?? live === true;
    const tools = runs.flatMap((run) => (run.kind === 'tool' ? run.tools : []));
    const running = live ? tools.filter((tool) => TOOL_STATUS[tool.state] === 'running').length : 0;
    const failed = tools.filter((tool) => TOOL_STATUS[tool.state] === 'error').length;
    const steps = tools.length;
    const thinks = runs.filter((run) => run.kind === 'reasoning').length;
    const compacts = runs.filter((run) => run.kind === 'compact').length;
    const parts: string[] = [];
    if (steps > 0) {
        parts.push(
            running > 0
                ? `正在执行 ${steps} 步…`
                : failed > 0
                  ? `执行了 ${steps} 步（${failed} 步失败）`
                  : `执行了 ${steps} 步`,
        );
    }
    if (thinks > 0) parts.push(steps === 0 && live === true ? '正在思考…' : `思考 ${thinks} 段`);
    if (compacts > 0) parts.push(`压缩 ${compacts} 次`);
    const summary = parts.join(' · ');
    const MarkdownView = ports.Markdown;
    const CompactCard = ports.CompactResultCard ?? SharedCompactResultCard;
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={setUserOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine
                        status={running > 0 ? 'running' : failed > 0 ? 'error' : undefined}
                        title="执行步骤"
                    >
                        <TraceIcon>
                            <ListTreeIcon />
                        </TraceIcon>
                        <TraceTitle>{summary}</TraceTitle>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="mt-1 flex flex-col gap-1 border-l border-border pl-1">
                        {runs.map((run, index) =>
                            run.kind === 'reasoning' ? (
                                <ReasoningBlock
                                    key={`r${index}`}
                                    text={run.text}
                                    truncated={run.truncated === true}
                                    {...(run.botId === undefined ? {} : { botId: run.botId })}
                                    {...(run.turn === undefined ? {} : { turn: run.turn })}
                                />
                            ) : run.kind === 'text' ? (
                                MarkdownView === undefined ? (
                                    <pre key={`t${index}`} className="my-1 whitespace-pre-wrap text-sm">
                                        {run.text}
                                    </pre>
                                ) : (
                                    <MarkdownView
                                        key={`t${index}`}
                                        text={run.text}
                                        {...(ports.fenceAction === undefined
                                            ? {}
                                            : { onFenceAction: ports.fenceAction })}
                                    />
                                )
                            ) : run.kind === 'tool' ? (
                                run.tools.map((tool) => (
                                    <ToolRow key={tool.id} tool={tool} live={live === true} />
                                ))
                            ) : run.kind === 'compact' ? (
                                <CompactCard key={`c${index}`} notice={run.part.compact} />
                            ) : null,
                        )}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** 一段思考：单行折叠态，点一下展开全文（截断时按需加载）。 */
export function ReasoningBlock({
    text,
    truncated,
    botId,
    turn,
}: {
    text: string;
    truncated: boolean;
    botId?: string;
    turn?: number;
}): ReactNode {
    const ports = useChatViewPorts();
    const [open, setOpen] = useState(false);
    const [full, setFull] = useState<string | undefined>(undefined);
    const [loading, setLoading] = useState(false);
    const loadReasoning = ports.loadReasoning;
    const canLoad = truncated && botId !== undefined && turn !== undefined && loadReasoning !== undefined;
    const onOpenChange = (next: boolean): void => {
        setOpen(next);
        if (!next || !canLoad || full !== undefined || loading) return;
        setLoading(true);
        void loadReasoning(botId, turn)
            .then((loaded) => setFull(loaded))
            .catch(() => {})
            .finally(() => setLoading(false));
    };
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={onOpenChange}>
                <TraceCollapsibleTrigger>
                    <TraceLine title="思考">
                        <TraceIcon>
                            <BrainIcon />
                        </TraceIcon>
                        <TraceTitle>{oneLine}</TraceTitle>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <pre className="max-h-96 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap wrap-break-word text-muted-foreground">
                        {full ?? text}
                    </pre>
                    {loading && <span className="text-xs text-muted-foreground">加载全文…</span>}
                    {full === undefined && !loading && canLoad && (
                        <span className="text-xs text-destructive">取全文失败（先显示已存的开头）</span>
                    )}
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** 卡片里的长正文只带前 120 字，点这行就近展开 */
const PREVIEW_CHARS = 120;

export function ToolText({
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
    total?: number;
    unit?: '字' | '行';
    load?: () => Promise<string>;
}): ReactNode {
    const [full, setFull] = useState<string | undefined>(undefined);
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failedToLoad, setFailedToLoad] = useState(false);
    const chars = total ?? text.length;
    const preview = text.slice(0, PREVIEW_CHARS);
    const more = chars > preview.length || load !== undefined;
    return (
        <CodeBlock size="sm" variant={failed === true ? 'destructive' : 'default'}>
            <CodeBlockHeader>
                <CodeBlockTitle>{label}</CodeBlockTitle>
            </CodeBlockHeader>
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

/**
 * shell 输出正文：能拆 YAML 头就只留 body；历史裁过的（120 字 + 提示后缀）头拆不出闭合 → 先留空，
 * 等点「加载全文」拿到原文再拆。否则终端里会直接吐出 `---\nok: true…` 那一堆头字段。
 */
function shellBodyOf(text: string): string {
    const head = parseBashHead(text);
    if (head !== undefined) return head.body;
    if (text.startsWith('---\n') && text.includes('…（历史里只带前')) return '';
    return text;
}

/**
 * shell 卡片的终端式正文（u23）：`cwd$ 命令` + 输出（ANSI 渲染）+ 底部「输出 · 大小 / 行数」。
 *
 * 只在卡片展开后才挂载 —— 折叠态（只显示标题一行）不解析 ANSI（u21）。
 */
export function ShellTerm({
    prompt,
    command,
    text,
    live,
    failed,
    stat,
    load,
}: {
    prompt: string;
    command: string;
    text: string;
    live?: boolean;
    failed?: boolean;
    /** 底部统计（`输出 · 1KB / 17 行`）；失败时给错误标签 */
    stat?: string;
    /** 有 = 当前 text 只是预览，点「加载全文」按需取 */
    load?: () => Promise<string>;
}): ReactNode {
    const [full, setFull] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    const [failedToLoad, setFailedToLoad] = useState(false);
    const scrollRef = useRef<HTMLPreElement | null>(null);
    /** 跟底：用户手动往上翻（不再贴底）时不强拉回底部 */
    const stickRef = useRef(true);
    useEffect(() => {
        if (live !== true) return;
        const el = scrollRef.current;
        if (el === null || !stickRef.current) return;
        el.scrollTop = el.scrollHeight;
    }, [live, text]);
    return (
        <div
            data-slot="shell-term"
            className={cn(
                'my-1 min-w-0 overflow-hidden rounded-md border bg-muted/40 font-mono text-xs',
                failed === true ? 'border-destructive/40' : 'border-border',
            )}
        >
            <div className="px-2 pt-1.5 pb-1 whitespace-pre-wrap wrap-break-word">
                <span className="select-none text-muted-foreground">{prompt}$ </span>
                <span>{command}</span>
            </div>
            <pre
                ref={scrollRef}
                data-slot="shell-output"
                onScroll={
                    live === true
                        ? (event) => {
                              const el = event.currentTarget;
                              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                          }
                        : undefined
                }
                className={cn(
                    'min-w-0 overflow-auto whitespace-pre-wrap wrap-break-word px-2 pb-1 text-foreground',
                    live === true ? 'max-h-64' : 'max-h-96',
                )}
            >
                <AnsiText text={shellBodyOf(full ?? text)} />
            </pre>
            <div className="flex items-center justify-between gap-2 border-t border-dashed border-border px-2 py-1 text-muted-foreground">
                <span>{stat}</span>
                {load !== undefined && full === undefined && (
                    <button
                        type="button"
                        className="cursor-pointer underline-offset-2 hover:underline disabled:cursor-default"
                        disabled={busy}
                        onClick={() => {
                            if (busy) return;
                            setBusy(true);
                            setFailedToLoad(false);
                            void load()
                                .then((loaded) => setFull(loaded))
                                .catch(() => setFailedToLoad(true))
                                .finally(() => setBusy(false));
                        }}
                    >
                        {busy ? '加载中…' : failedToLoad ? '取全文失败，再点一次重试' : '加载全文'}
                    </button>
                )}
            </div>
        </div>
    );
}

/** 工具行（统一卡片：工具名 + 分隔线 + 源码图标；点击展开内容，点源码图标看调用原文） */
export function ToolRow({ tool, live }: { tool: TimelinePart & { kind: 'tool' }; live: boolean }): ReactNode {
    const ports = useChatViewPorts();
    const [rawOpen, setRawOpen] = useState(false);
    const job = jobOf(tool);
    if (job !== undefined) {
        const JobCard = ports.JobCard;
        return JobCard === undefined ? null : <JobCard view={job} live={live} />;
    }

    const target = toolTargetOf(tool);
    const status = TOOL_STATUS[tool.state];
    const failed = status === 'error';
    const refs = tool.attachments;
    const hasAttachments = refs !== undefined && refs.length > 0;
    const readAttachment = ports.readAttachment;
    const isShell = tool.name === 'bash' || tool.name === 'pwsh';
    // 运行中（流式）的 shell 输出是命令原样 stdout，没有 YAML 头；此时别按「头 + 正文」去拆它
    const liveRunning = live && tool.state === 'running';
    const argsRecord =
        tool.args !== null && typeof tool.args === 'object' ? (tool.args as Record<string, unknown>) : undefined;
    const command = typeof argsRecord?.command === 'string' ? argsRecord.command : undefined;
    const input = isShell ? undefined : inputOf(tool.args);
    const shellText =
        typeof tool.result === 'string' ? tool.result : tool.output === undefined ? '' : tool.output.preview.head;
    const bash = isShell && !liveRunning ? parseBashHead(shellText) : undefined;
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
    const bashBody =
        bash === undefined || bash.body === '' ? undefined : { label: '输出', text: bash.body, failed: false };
    const plain = bash === undefined ? outputOf(tool.result) : undefined;
    const output = failure ?? offloadedOf(tool.output, isShell) ?? bashBody ?? plain;
    const intent = intentOf(tool.args);
    const title = intent === undefined && target === undefined ? tool.name : `${tool.name}: ${intent ?? target}`;

    const shellCwd = (() => {
        const cwd = (tool.args as { cwd?: unknown } | null | undefined)?.cwd;
        return typeof cwd === 'string' && cwd !== '' ? shortPath(cwd) : undefined;
    })();
    const shellMs = (() => {
        if (tool.durationMs !== undefined) return fmtDuration(tool.durationMs);
        const raw = bash === undefined ? undefined : factOf(bash.fields, 'duration_ms');
        const n = raw === undefined ? undefined : Number.parseInt(raw, 10);
        return n === undefined || !Number.isFinite(n) ? undefined : fmtDuration(n);
    })();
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
    // 底部统计：offloaded 的 label 已是「输出 · 1KB / N 行」，其余当场数（u23）
    const shellStat = (() => {
        if (!isShell) return undefined;
        if (output === undefined) return outputStatOf(0, 0);
        if (output.failed) return output.label;
        if (tool.output !== undefined) return output.label;
        return outputStatOf(bytesOfText(output.text), linesOfText(output.text));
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
        <TraceLine status={failed ? 'error' : undefined} title={tool.name}>
            <TraceIcon>
                {failed ? <XIcon /> : isShell ? <SquareTerminalIcon /> : <TerminalIcon />}
            </TraceIcon>
            {isShell ? shellHead : <TraceTitle className="truncate">{title}</TraceTitle>}
            {live && status === 'running' && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
        </TraceLine>
    );
    const sourceButton = (
        <button
            type="button"
            aria-label="查看调用原文"
            aria-expanded={rawOpen}
            title="查看调用原文"
            data-scroll-hold=""
            onClick={() => setRawOpen((open) => !open)}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-expanded:text-foreground"
        >
            <CodeXmlIcon className="size-3.5" />
        </button>
    );
    const Attachments = ports.MessageAttachments;
    const loadToolOutput = ports.loadToolOutput;
    const load = async (): Promise<string> => {
        if (loadToolOutput === undefined) throw new Error('没有 loadToolOutput 端口');
        return loadToolOutput({
            id: tool.id,
            ...(tool.output?.bytes === undefined ? {} : { bytes: tool.output.bytes }),
        });
    };
    /** 当前显示的是否只是预览（历史裁过 / 外置的头尾预览）—— 只有这种才需要「加载全文」 */
    const outputPartial = (() => {
        if (output === undefined) return false;
        if (output.text.includes('…（历史里只带前')) return true;
        if (tool.output === undefined) return false;
        return tool.output.preview.tail !== '' || tool.output.preview.head.endsWith('…');
    })();
    const shellPrompt = shellCwd ?? '~';
    const shellBody =
        isShell && (output !== undefined || command !== undefined) ? (
            <ShellTerm
                prompt={shellPrompt}
                command={command ?? ''}
                text={output?.text ?? ''}
                live={liveRunning}
                failed={failed || output?.failed === true}
                {...(shellStat === undefined ? {} : { stat: shellStat })}
                {...(outputPartial && !liveRunning ? { load } : {})}
            />
        ) : undefined;
    return (
        <Trace className="my-1">
            <TraceCollapsible defaultOpen={failed || hasAttachments}>
                <div className="flex w-full min-w-0 items-center gap-1">
                    <TraceCollapsibleTrigger className="min-w-0 flex-1">{head}</TraceCollapsibleTrigger>
                    {sourceButton}
                </div>
                {rawOpen && (
                    <CodeBlock size="sm" className="mt-1">
                        <CodeBlockHeader>
                            <CodeBlockTitle>调用原文</CodeBlockTitle>
                        </CodeBlockHeader>
                        <CodeBlockContent wrap className="max-h-48">
                            {tool.args === undefined ? '（无参数）' : stringify(tool.args)}
                        </CodeBlockContent>
                    </CodeBlock>
                )}
                <TraceCollapsibleContent>
                    {hasAttachments && Attachments !== undefined && (
                        <Attachments
                            refs={refs}
                            {...(readAttachment === undefined ? {} : { read: readAttachment })}
                        />
                    )}
                    {isShell ? (
                        shellBody
                    ) : (
                        <>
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
                                    {...(tool.output === undefined
                                        ? {}
                                        : { total: tool.output.lines, unit: '行' as const })}
                                    {...(outputPartial ? { load } : {})}
                                />
                            )}
                        </>
                    )}
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

export { stringify };
