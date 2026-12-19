// diy2-chat-kit.tsx —— diy2 的域渲染件 → agent-ui 的 AgentChat 槽位（批 18 / u56 阶段 1c）。
//
// diy2 的会话数据经 agent-source 映射成 AgentItem 后，`data` 里仍带着域字段（job / compact /
// facts / state / args / result …）。这里把这些域字段接回 `AgentChatShadcn` 的 slots，让主 app
// 与 demo 挂**同一个** AgentChatWorkspace：通用渲染在 api 包，域能力 = 插槽（不进 api 包）。

import type { ReactNode } from 'react';

import type { AgentItem } from '@diy-agent/agent-protocol';
import type { AgentChatSlots } from '@diy-agent/agent-ui';
import { Badge } from '@diy-agent/ui-shadcn';
import {
    jobViewOfNotice,
    type AskRequest,
    type CompactNotice,
    type ErrorFacts,
    type JobNotice,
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

const TOOL_STATE_LABEL: Record<string, string> = { running: '运行中', ok: '完成', error: '失败' };

/** diy2 工具卡（字段名是 diy2 的：args / result / output / state / durationMs / exitCode） */
export function Diy2ToolCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
    const state = typeof data['state'] === 'string' ? data['state'] : (item.status ?? 'done');
    const args = data['args'];
    const result = data['result'];
    const output = data['output'] as
        | { preview?: { head?: string; tail?: string }; bytes?: number; lines?: number }
        | undefined;
    const error = data['error'] as { message?: string } | undefined;
    const durationMs = typeof data['durationMs'] === 'number' ? data['durationMs'] : undefined;
    const exitCode = typeof data['exitCode'] === 'number' ? data['exitCode'] : undefined;
    return (
        <details className="rounded-lg border border-border text-sm" data-tool-status={state}>
            <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
                <span className="font-mono text-xs">{name}</span>
                <Badge variant={state === 'error' ? 'destructive' : 'secondary'}>
                    {TOOL_STATE_LABEL[state] ?? state}
                </Badge>
                {durationMs !== undefined ? (
                    <span className="text-xs text-muted-foreground tabular-nums">{durationMs}ms</span>
                ) : null}
                {exitCode !== undefined && exitCode !== 0 ? (
                    <Badge variant="destructive">exit {exitCode}</Badge>
                ) : null}
            </summary>
            <div className="space-y-1 px-3 pb-2">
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
        </details>
    );
}

/** diy2 思考卡：折叠显示「思考（N 字）」，字数取 data.chars（被截断时与正文长度不同） */
export function Diy2ReasoningCard({ item }: { item: AgentItem }): ReactNode {
    const data = dataOf(item);
    const text = item.text ?? '';
    const chars = typeof data['chars'] === 'number' ? data['chars'] : text.length;
    return (
        <details
            className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
            data-status={item.status ?? 'done'}
        >
            <summary className="cursor-pointer text-xs text-muted-foreground">思考（{chars} 字）</summary>
            <pre className="mt-1 font-sans text-xs whitespace-pre-wrap text-muted-foreground">{text}</pre>
        </details>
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
