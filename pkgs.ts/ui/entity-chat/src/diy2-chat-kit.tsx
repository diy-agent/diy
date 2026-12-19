// diy2-chat-kit.tsx —— diy2 的域渲染件 → agent-ui 的 AgentChat 槽位（批 18 / u56 阶段 1c）。
//
// diy2 的会话数据经 agent-source 映射成 AgentItem 后，`data` 里仍带着域字段（job / compact /
// facts / state / args / result …）。这里把这些域字段接回 `AgentChatShadcn` 的 slots，让主 app
// 与 demo 挂**同一个** AgentChatWorkspace：通用渲染在 api 包，域能力 = 插槽（不进 api 包）。

import { useState, type ReactNode } from 'react';

import {
    Brain as BrainIcon,
    Loader2,
    SquareTerminal as SquareTerminalIcon,
    Terminal as TerminalIcon,
    X as XIcon,
} from 'lucide-react';

import type { AgentItem } from '@diy-agent/agent-protocol';
import { useAgent, type AgentChatSlots, type AgentTimelineEntry } from '@diy-agent/agent-ui';
import {
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
} from '@diy-agent/ui-shadcn';
import {
    jobViewOfNotice,
    type AskRequest,
    type CompactNotice,
    type ErrorFacts,
    type JobNotice,
    type TurnSettlement,
} from '@diy-agent/chat-core';

import { toDiy2AskAnswer } from './agent-source';
import { AskCard, type ResolvedAsk } from './components/AskCard';
import { ErrorCard } from './components/ErrorCard';
import { JobCard } from './components/JobCard';
import { toYamlDisplay } from './lib/yaml';
import { CompactRequestCard, CompactResultCard } from './components/CompactCard';

function dataOf(item: AgentItem): Record<string, unknown> {
    return item.data ?? {};
}

function yamlOf(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try {
        return toYamlDisplay(value);
    } catch {
        return String(value);
    }
}

function shortPath(path: string): string {
    return path.replace(/^\/Users\/[^/]+/, '~');
}

function shellHeadOf(command: string): string {
    const [head = command] = command.replace(/\s+/g, ' ').trim().split(/\s*(?:&&|\|\||;)\s*/);
    return head;
}

/** diy2 工具卡（对齐 legacy 的 Trace 单行：图标 + cwd:意图 耗时/退出码；点开看 args / 输出） */
export function Diy2ToolCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
    const state = typeof data['state'] === 'string' ? data['state'] : (item.status ?? 'done');
    const failed = state === 'error' || state === 'failed';
    const running = state === 'running' || item.status === 'streaming' || item.status === 'pending';
    const isShell = name === 'bash' || name === 'pwsh';
    const args = data['args'];
    const record =
        typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : undefined;
    const intent =
        typeof record?.['description'] === 'string' && record['description'].trim() !== ''
            ? record['description'].trim()
            : undefined;
    const cwd = typeof record?.['cwd'] === 'string' && record['cwd'] !== '' ? shortPath(record['cwd']) : undefined;
    const target =
        intent ??
        (isShell
            ? typeof record?.['command'] === 'string'
                ? shellHeadOf(record['command'])
                : undefined
            : typeof record?.['path'] === 'string'
              ? record['path'].split('/').at(-1)
              : typeof record?.['command'] === 'string'
                ? shellHeadOf(record['command'])
                : undefined);
    const result = data['result'];
    const output = data['output'] as
        | { preview?: { head?: string; tail?: string }; bytes?: number; lines?: number }
        | undefined;
    const error = data['error'] as { message?: string } | undefined;
    const durationMs = typeof data['durationMs'] === 'number' ? data['durationMs'] : undefined;
    const exitCode = typeof data['exitCode'] === 'number' ? data['exitCode'] : undefined;
    const [open, setOpen] = useState(failed);
    return (
        <Trace className="my-1" data-tool-status={state}>
            <TraceCollapsible open={open} onOpenChange={setOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine
                        status={running ? 'running' : failed ? 'error' : undefined}
                        title={name}
                    >
                        <TraceIcon>
                            {failed ? (
                                <XIcon />
                            ) : isShell ? (
                                <SquareTerminalIcon />
                            ) : (
                                <TerminalIcon />
                            )}
                        </TraceIcon>
                        {isShell ? (
                            <>
                                {cwd !== undefined && <span className="shrink-0">{cwd}:</span>}
                                <span className="min-w-0 truncate">{target ?? ''}</span>
                                {durationMs !== undefined && (
                                    <span className="shrink-0 tabular-nums">{durationMs}ms</span>
                                )}
                                {exitCode !== undefined && exitCode !== 0 && (
                                    <span className="shrink-0 text-destructive">退出 {exitCode}</span>
                                )}
                            </>
                        ) : (
                            <>
                                <TraceTitle className="truncate">
                                    {target === undefined ? name : `${name}: ${target}`}
                                </TraceTitle>
                                {durationMs !== undefined && (
                                    <span className="shrink-0 tabular-nums">{durationMs}ms</span>
                                )}
                            </>
                        )}
                        {running && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="space-y-1 pt-1">
                        {args !== undefined ? (
                            <pre className="overflow-auto rounded bg-muted p-2 font-mono text-xs">{yamlOf(args)}</pre>
                        ) : null}
                        {error?.message !== undefined ? (
                            <pre className="overflow-auto rounded bg-destructive/10 p-2 font-mono text-xs">
                                {error.message}
                            </pre>
                        ) : null}
                        {result !== undefined ? (
                            <pre className="overflow-auto rounded bg-muted p-2 font-mono text-xs">{yamlOf(result)}</pre>
                        ) : output?.preview?.head !== undefined ? (
                            <pre className="overflow-auto rounded bg-muted p-2 font-mono text-xs">
                                {`${output.preview.head}${output.preview.tail ? `\n…（中间省略）…\n${output.preview.tail}` : ''}`}
                            </pre>
                        ) : null}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** diy2 思考行（对齐 legacy：单行折叠，图标 + 正文开头；点开看全文） */
export function Diy2ReasoningCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const text = item.text ?? '';
    const chars = typeof data['chars'] === 'number' ? data['chars'] : text.length;
    const [open, setOpen] = useState(false);
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return (
        <Trace className="my-1" data-status={item.status ?? 'done'}>
            <TraceCollapsible open={open} onOpenChange={setOpen}>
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
                        {text}
                    </pre>
                    {chars > text.length && (
                        <span className="text-xs text-muted-foreground">（只存了开头，原文 {chars} 字）</span>
                    )}
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** diy2 系统通知卡：job-done → 作业卡、压缩两态 → 压缩卡、其余 → 一行通知 */
export function Diy2NoticeCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const text = item.text ?? '';
    const job = data['job'] as JobNotice | undefined;
    if (job !== undefined) return <JobCard view={jobViewOfNotice(job, text)} />;
    const compact = data['compact'] as CompactNotice | undefined;
    if (compact !== undefined) {
        return compact.kind === 'request' ? (
            <CompactRequestCard notice={compact} text={text} />
        ) : (
            <CompactResultCard notice={compact} text={text} />
        );
    }
    const kind = typeof data['kind'] === 'string' ? data['kind'] : '';
    return (
        <div className="my-1 rounded-lg border border-border bg-card px-2.5 py-2 text-xs text-muted-foreground" data-notice-kind={kind}>
            <div className="text-foreground/90">{text}</div>
        </div>
    );
}

/** diy2 错误卡（message / facts / modelKey 都来自 AgentItem） */
export function Diy2ErrorCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const facts = data['facts'] as ErrorFacts | undefined;
    const modelKey = typeof data['modelKey'] === 'string' ? data['modelKey'] : undefined;
    return (
        <ErrorCard
            message={item.text ?? ''}
            {...(facts === undefined ? {} : { facts })}
            {...(modelKey === undefined ? {} : { modelKey })}
        />
    );
}

/** 从 ask 条目还原 diy2 的 `ResolvedAsk`（已答 / 有结局；pending 时 undefined） */
function resolvedOf(item: AgentItem): ResolvedAsk | undefined {
    if (item.status === 'pending') return undefined;
    const data = dataOf(item);
    const flat = data['answer'];
    return {
        ...(flat === undefined ? {} : { answer: toDiy2AskAnswer(flat as Record<string, unknown>) }),
        ...(data['cancelled'] === true ? { cancelled: true } : {}),
        ...(data['expired'] === true ? { expired: true } : {}),
        ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
    };
}

function fmtTokens(n: number): string {
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const END_REASON_LABEL: Record<string, string> = {
    completed: '完成',
    'max-tokens': '截断',
    'max-steps': '步数上限',
    filtered: '被过滤',
    'tool-mismatch': '工具不匹配',
    interrupted: '中断',
    stalled: '失联',
    unknown: '未知',
    error: '失败',
};

/**
 * 轮次结算行（TurnFooter 的共享版）：从 `AgentSnapshot.state.turns`（diy2 的 TurnSettlement）
 * 取这一轮的事实 → 「完成 · 4s · 39.3k tokens · $0.0032 · 2 步」。
 */
export function Diy2TurnFooter({ entry }: { entry: AgentTimelineEntry }): ReactNode {
    const { state } = useAgent();
    if (entry.role !== 'assistant') return null;
    const turns = state?.['turns'] as Record<string, TurnSettlement> | undefined;
    if (turns === undefined) return null;
    const key = `${entry.turnId}\u0000${entry.author?.id ?? ''}`;
    const settle =
        turns[key] ?? Object.entries(turns).find(([k]) => k.startsWith(`${entry.turnId}\u0000`))?.[1];
    if (settle === undefined || settle.endedAt === undefined) return null;
    const parts: string[] = [];
    // TurnEndReason 是对象（`{ type }`，见 protocol）；老数据可能是字符串
    const reasonRaw = settle.reason as unknown;
    const reasonType =
        typeof reasonRaw === 'object' && reasonRaw !== null
            ? (reasonRaw as { type?: string }).type
            : typeof reasonRaw === 'string'
              ? reasonRaw
              : undefined;
    if (reasonType !== undefined) parts.push(END_REASON_LABEL[reasonType] ?? reasonType);
    if (settle.startedAt !== undefined) {
        const ms = Math.max(0, settle.endedAt - settle.startedAt);
        parts.push(
            ms >= 60_000
                ? `${String(Math.floor(ms / 60_000))}m${String(Math.round((ms % 60_000) / 1000))}s`
                : `${(ms / 1000).toFixed(1)}s`,
        );
    }
    if (settle.usage !== undefined) {
        const total = (settle.usage.inputTokens ?? 0) + (settle.usage.outputTokens ?? 0);
        if (total > 0) parts.push(`${fmtTokens(total)} tokens`);
    }
    if (typeof settle.cost === 'number' && settle.cost > 0) parts.push(`$${settle.cost.toFixed(4)}`);
    const toolCalls = settle.toolCalls ?? (typeof reasonRaw === 'object' && reasonRaw !== null ? (reasonRaw as { toolCalls?: number }).toolCalls : undefined);
    if ((toolCalls ?? 0) > 0) parts.push(`${String(toolCalls)} 步`);
    if (parts.length === 0) return null;
    return (
        <div className="mt-1 text-xs text-muted-foreground tabular-nums" data-turn-footer>
            {parts.join(' · ')}
        </div>
    );
}

export interface Diy2ChatSlotsOptions {
    /** 房间 id（diy2 AskCard 的草稿 / 提交按它归属，直接用 store）；不传 = 不接 ask 槽（回退共享简化卡） */
    chatId?: string;
}

/**
 * diy2 的域槽位表：传给 `AgentChatShadcn` / `AgentChatWorkspace` 的 `slots`。
 *
 * 用 `AgentItem.data` 里的域字段（agent-source 已放进去）；传 `chatId` 时 ask 槽用 diy2 自己的
 * AskCard（分页 / 跳过 / 撤掉 / 草稿 / allowFreeform 这些域能力只在它里）。
 */
export function diy2ChatSlots(options: Diy2ChatSlotsOptions = {}): AgentChatSlots {
    const { chatId } = options;
    return {
        reasoning: ({ item }) => <Diy2ReasoningCard item={item} />,
        tool: ({ item }) => <Diy2ToolCard item={item} />,
        notice: ({ item }) => <Diy2NoticeCard item={item} />,
        error: ({ item }) => <Diy2ErrorCard item={item} />,
        turnFooter: ({ entry }) => <Diy2TurnFooter entry={entry} />,
        ...(chatId === undefined
            ? {}
            : {
                  ask: ({ item }) => {
                      const request = dataOf(item)['askRaw'] as AskRequest | undefined;
                      if (request === undefined) return null;
                      const resolved = resolvedOf(item);
                      return (
                          <AskCard
                              chatId={chatId}
                              request={request}
                              {...(resolved === undefined ? {} : { resolved })}
                          />
                      );
                  },
              }),
    };
}
