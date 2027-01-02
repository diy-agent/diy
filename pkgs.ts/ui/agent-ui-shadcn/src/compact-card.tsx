// CompactCard —— 压缩两态的卡片：**请求 / 自查指令**（「要开始压缩了」）与**结论**（压完了）。
//
// 为什么是普通消息卡而不是进度条（2026-12-01 用户拍板，##58）：点「压缩」只是发一条
// 给 bot 的指令，**不跑任何代码、没有状态机** —— 所以它长得像一条普通系统消息
// （点开能看指令原文），而不是 pending → done 的状态条。
//
// 2026-12-02 用户口径「卡片文字喧宾夺主，统计降级」：**默认收起统计** ——
//   收起态只留主信息（状态 + 折叠条数；失败单独标出），
//   前后条数 / 字符数 / 摘要字数等统计全部进展开层，且用 60% 淡色。
//
// 2026-12-16 用户：形态跟「思考 / bash」等步骤统一 —— 用同一套 Trace（TraceLine /
// TraceIcon / TraceCollapsibleTrigger）：同宽的图标槽、同一个 chevron；类型放 tooltip「压缩」。

import { Scissors as ScissorsIcon } from 'lucide-react';
import * as React from 'react';

import type { AgentItem } from '@diy-agent/agent-protocol';
import {
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
} from '@diy-agent/ui-shadcn';

/** 压缩请求（要开始压缩了 / 自查指令） */
export interface CompactRequestNotice {
    kind: 'request';
    keepTurns: number;
    summarize?: boolean;
}

/** 压缩结论（压完了） */
export interface CompactResultNotice {
    kind: 'result';
    dropped: number;
    before: { entries: number; chars: number };
    after: { entries: number; chars: number };
    summary?: string;
    summaryError?: string;
    auto?: boolean;
    /** 自动压缩为什么压（人话；手动缺省） */
    reason?: string;
    /** 稳定原因枚举（#321 §4.4） */
    reasonCode?: string;
    /** 触发决策数据（#321 §4.4：idleMs / ttlMs / ttlSource / providerTtl / bucketHitRate / missProb） */
    data?: Record<string, unknown>;
    /** 触发这次自动压缩的模块名（如 `turn-engine` / `context-guard` / `bot-runtime`） */
    source?: string;
}

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 时长：h / m / ms（压缩卡缓存数据用） */
function fmtDur(ms: number): string {
    if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`;
    if (ms >= 60_000) return `${String(Math.round(ms / 60_000))}m`;
    return `${String(Math.round(ms))}ms`;
}

function numOf(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pctOf(rate: number): string {
    return `${String(Math.round(rate * 100))}%`;
}

/** 压缩卡展开层的「原因 + 数据」行（#321 §4.4） */
function compactDataLines(data: Record<string, unknown> | undefined): string[] {
    if (data === undefined) return [];
    const lines: string[] = [];
    const idle = numOf(data['idleMs']);
    const ttl = numOf(data['ttlMs']);
    if (idle !== undefined || ttl !== undefined) {
        const source = data['ttlSource'] === 'fallback' ? '兜底' : data['ttlSource'] === 'estimated' ? '估计' : '';
        lines.push(
            `空闲 ${idle === undefined ? '—' : fmtDur(idle)} / TTL ${ttl === undefined ? '—' : fmtDur(ttl)}` +
                (source === '' ? '' : `（${source}）`),
        );
    }
    const pt = data['providerTtl'] as
        | { estimated?: unknown; observations?: unknown; incidents?: unknown; fallbackMs?: unknown }
        | undefined;
    if (pt !== undefined && pt !== null) {
        const provider = typeof data['provider'] === 'string' ? data['provider'] : '';
        lines.push(
            `provider ${provider === '' ? '—' : provider} · 观察 ${String(numOf(pt.observations) ?? 0)} · ` +
                `服务器异常点 ${String(numOf(pt.incidents) ?? 0)} 个` +
                (pt.estimated === true ? '' : ' · 走兜底'),
        );
    }
    const hit = numOf(data['bucketHitRate']);
    const miss = numOf(data['missProb']);
    const threshold = numOf(data['missProbThreshold']);
    if (hit !== undefined || miss !== undefined) {
        const parts: string[] = [];
        if (hit !== undefined) parts.push(`当前桶历史命中率 ${pctOf(hit)}`);
        if (miss !== undefined) {
            parts.push(`期望 miss 率 ${pctOf(miss)}${threshold === undefined ? '' : `（阈值 ${pctOf(threshold)}）`}`);
        }
        lines.push(parts.join(' · '));
    }
    return lines;
}

/** 点「压缩」落下的那条普通消息：收起只有一行标题；保留轮数与指令原文进展开层 */
export function CompactRequestCard({ notice, text }: { notice: CompactRequestNotice; text: string }) {
    const [open, setOpen] = React.useState(false);
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={setOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine title="压缩">
                        <TraceIcon>
                            <ScissorsIcon />
                        </TraceIcon>
                        {/* Work #348：现在只有找回记忆会落请求卡（压完 + 自查指令）；摘要是直压、不再有请求卡 */}
                        <TraceTitle>{notice.summarize === false ? '压缩完成（找回记忆）' : '要开始压缩了'}</TraceTitle>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="mb-1 text-muted-foreground/60">
                        {notice.keepTurns === 0 ? '保留 0 轮（压到头）' : `保留最近 ${notice.keepTurns} 轮`}
                        {notice.summarize === false ? ' · 自查指令' : ' · 检查点模板'}
                    </div>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                        {text}
                    </pre>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** bot 调完 compress 落盘后的结论卡：收起只有「压缩完成 · 折叠 N 条」，明细与摘要进展开层 */
export function CompactResultCard({ notice, text }: { notice: CompactResultNotice; text?: string }) {
    const [open, setOpen] = React.useState(false);
    const failed = notice.summaryError !== undefined;
    const hasSummary = notice.summary !== undefined && notice.summary !== '';
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={setOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine title="压缩">
                        <TraceIcon>
                            <ScissorsIcon />
                        </TraceIcon>
                        <TraceTitle>压缩完成</TraceTitle>
                        {/* 自动压缩（轮首水位 / 超窗自救）与手动同一张卡，只多一个「自动」标（2026-12-12） */}
                        {/* 2026-12-19：自动后面跟来源模块名（`turn-engine` / `context-guard` / `bot-runtime`） */}
                        {notice.auto === true && (
                            <span className="shrink-0 text-muted-foreground">
                                自动{notice.source === undefined ? '' : ` · ${notice.source}`}
                            </span>
                        )}
                        {/* 折叠条数是这一轮唯一的「关键量」：留在收起态，但降一档色 */}
                        <span className="shrink-0 text-muted-foreground">折叠 {notice.dropped} 条</span>
                        {failed && <span className="shrink-0 text-amber-600">摘要没成</span>}
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="space-y-1">
                        {(notice.reason !== undefined || notice.source !== undefined || notice.reasonCode !== undefined) && (
                            <div className="text-muted-foreground/60">
                                {notice.reason === undefined ? null : <>原因：{notice.reason}</>}
                                {notice.reasonCode === undefined ? null : ` [${notice.reasonCode}]`}
                                {(notice.reason !== undefined || notice.reasonCode !== undefined) &&
                                notice.source !== undefined
                                    ? ' · '
                                    : null}
                                {notice.source === undefined ? null : <>来源：{notice.source}</>}
                            </div>
                        )}
                        {compactDataLines(notice.data).map((line, index) => (
                            <div key={index} className="text-muted-foreground/60 tabular-nums">
                                {line}
                            </div>
                        ))}
                        <div className="text-muted-foreground/60 tabular-nums">
                            {notice.before.entries} → {notice.after.entries} 条 · {fmt(notice.before.chars)} →{' '}
                            {fmt(notice.after.chars)} 字符
                            {hasSummary ? ` · 摘要 ${fmt(notice.summary!.length)} 字` : ''}
                        </div>
                        {failed && (
                            <div className="text-amber-600">
                                摘要没写成（{notice.summaryError}）：折叠已生效，沿用旧摘要。
                            </div>
                        )}
                        {hasSummary && (
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                                {notice.summary}
                            </pre>
                        )}
                        {text !== undefined && text !== '' && !hasSummary ? (
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                                {text}
                            </pre>
                        ) : null}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}


/** agent-ui 的 compact 条目（type === 'compact'）→ CompactResultCard（data 映射） */
export function CompactCard({ item }: { item: AgentItem }): React.JSX.Element {
    const data = item.data ?? {};
    const dropped = typeof data['dropped'] === 'number' ? data['dropped'] : 0;
    const before = (data['before'] as { entries?: number; chars?: number } | undefined) ?? { entries: 0, chars: 0 };
    const after = (data['after'] as { entries?: number; chars?: number } | undefined) ?? { entries: 0, chars: 0 };
    const notice: CompactResultNotice = {
        kind: 'result',
        dropped,
        before: { entries: before.entries ?? 0, chars: before.chars ?? 0 },
        after: { entries: after.entries ?? 0, chars: after.chars ?? 0 },
        ...(data['summarize'] === true ? { summary: item.text ?? '' } : {}),
        ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
        ...(typeof data['reasonCode'] === 'string' ? { reasonCode: data['reasonCode'] } : {}),
        ...(typeof data['data'] === 'object' && data['data'] !== null
            ? { data: data['data'] as Record<string, unknown> }
            : {}),
        ...(typeof data['source'] === 'string' ? { source: data['source'] } : {}),
    };
    return <CompactResultCard notice={notice} {...(item.text === undefined ? {} : { text: item.text })} />;
}
