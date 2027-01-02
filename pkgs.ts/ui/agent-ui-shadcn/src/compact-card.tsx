// CompactCard —— 压缩卡（Work #350：**一张结构化卡**，不再分请求 / 结论两态）。
//
// 卡片的字段分两块：
//   · 元内容（trigger / strategy / keepTurns / dropped / before→after）—— 默认收起，展开看；
//   · 指令区（instruction，找回记忆的自查指令）—— 与元内容分开展示；
//   · 「看源码」按钮：展开 `source`（要看的消息原文：指令原文或摘要正文）。
//
// 形态跟「思考 / bash」等步骤统一：同一套 Trace（TraceLine / TraceIcon / TraceCollapsibleTrigger）。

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
import { MessageSourceButton, MessageSourcePanel } from './message-source-button';

/** 压缩卡（与 protocol 的 CompactNotice 同形；agent-ui-shadcn 没引 protocol，这里给结构等价的一份） */
export interface CompactTriggerInfo {
    kind: 'manual' | 'context-watermark' | 'cache-ttl' | 'cache-hit-drop' | 'prefix-changed' | 'model-changed' | 'overflow';
    label: string;
    data?: Record<string, unknown>;
}

export interface CompactNotice {
    kind: 'compaction';
    origin: 'auto' | 'manual';
    trigger: CompactTriggerInfo;
    strategy: 'recall' | 'summary' | 'reset';
    keepTurns: number;
    dropped: number;
    before: { entries: number; chars: number };
    after: { entries: number; chars: number };
    summarized?: boolean;
    summary?: string;
    summaryError?: string;
    instruction?: string;
    source?: string;
    at: number;
}

/** 端口类型名（沿用旧名） */
export type CompactResultNotice = CompactNotice;

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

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

/** 触发数据行（水位 / TTL / 命中率 / 前缀变等；全部触发路径都能带上） */
function triggerDataLines(data: Record<string, unknown> | undefined): string[] {
    if (data === undefined) return [];
    const lines: string[] = [];
    const used = numOf(data['usedTokens']);
    const line = numOf(data['triggerTokens']);
    if (used !== undefined || line !== undefined) {
        lines.push(
            `水位 ${used === undefined ? '—' : fmt(used)} / 触发线 ${line === undefined ? '—' : fmt(line)}` +
                (numOf(data['ceilingRatio']) === undefined ? '' : `（${String(data['ceilingRatio'])}）`),
        );
    }
    const idle = numOf(data['idleMs']);
    const ttl = numOf(data['ttlMs']);
    if (idle !== undefined || ttl !== undefined) {
        const source = data['ttlSource'] === 'fallback' ? '兜底' : data['ttlSource'] === 'estimated' ? '估计' : '';
        lines.push(
            `空闲 ${idle === undefined ? '—' : fmtDur(idle)} / TTL ${ttl === undefined ? '—' : fmtDur(ttl)}` +
                (source === '' ? '' : `（${source}）`),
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
    for (const [key, value] of Object.entries(data)) {
        if (['usedTokens', 'triggerTokens', 'ceilingRatio', 'idleMs', 'ttlMs', 'ttlSource', 'bucketHitRate', 'missProb', 'missProbThreshold', 'providerTtl', 'provider'].includes(key)) continue;
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            lines.push(`${key}: ${String(value)}`);
        }
    }
    return lines;
}

const STRATEGY_LABEL: Record<CompactNotice['strategy'], string> = {
    recall: '找回记忆',
    summary: '摘要',
    reset: '清零',
};

/** 压缩卡：收起态 = 状态 + 触发 + 折叠条数；展开 = 元内容 / 指令区 / 摘要 / 看源码 */
export function CompactResultCard({ notice }: { notice: CompactResultNotice; text?: string }): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [sourceOpen, setSourceOpen] = React.useState(false);
    const failed = notice.summaryError !== undefined;
    const hasSummary = notice.summary !== undefined && notice.summary !== '';
    const hasInstruction = notice.instruction !== undefined && notice.instruction !== '';
    const hasSource = notice.source !== undefined && notice.source !== '';
    return (
        <Trace className="my-1">
            <TraceCollapsible open={open} onOpenChange={setOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine title="压缩">
                        <TraceIcon>
                            <ScissorsIcon />
                        </TraceIcon>
                        <TraceTitle>压缩完成</TraceTitle>
                        <span className="shrink-0 text-muted-foreground">
                            {notice.origin === 'auto' ? '自动' : '手动'} · {notice.trigger.label}
                        </span>
                        <span className="shrink-0 text-muted-foreground">折叠 {notice.dropped} 条</span>
                        {failed && <span className="shrink-0 text-amber-600">摘要没成</span>}
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="space-y-1 text-muted-foreground/70">
                        <div className="tabular-nums">
                            触发 [{notice.trigger.kind}] {notice.trigger.label}
                            {notice.trigger.data === undefined ? null : (
                                <> · {triggerDataLines(notice.trigger.data).join('；')}</>
                            )}
                        </div>
                        <div className="tabular-nums">
                            方式 {STRATEGY_LABEL[notice.strategy]} · 保留 {notice.keepTurns} 轮 ·{' '}
                            {notice.before.entries} → {notice.after.entries} 条 · {fmt(notice.before.chars)} →{' '}
                            {fmt(notice.after.chars)} 字符
                            {hasSummary ? ` · 摘要 ${fmt(notice.summary!.length)} 字` : ''}
                        </div>
                        {failed && (
                            <div className="text-amber-600">
                                摘要没写成（{notice.summaryError}）：折叠已生效，沿用旧摘要。
                            </div>
                        )}
                        {hasInstruction && (
                            <div>
                                <div className="mb-0.5 text-muted-foreground/60">指令</div>
                                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                                    {notice.instruction}
                                </pre>
                            </div>
                        )}
                        {hasSummary && (
                            <div>
                                <div className="mb-0.5 text-muted-foreground/60">摘要</div>
                                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                                    {notice.summary}
                                </pre>
                            </div>
                        )}
                        {hasSource && (
                            <div>
                                <MessageSourceButton
                                    open={sourceOpen}
                                    onToggle={() => setSourceOpen((v) => !v)}
                                    title="看源码（压缩消息原文）"
                                />
                                {sourceOpen && <MessageSourcePanel source={notice.source!} heading="消息源码" />}
                            </div>
                        )}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/** agent-ui 的 compact 条目（type === 'compact'）→ CompactResultCard（data 映射） */
export function CompactCard({ item }: { item: AgentItem }): React.JSX.Element {
    const data = item.data ?? {};
    const compact = data['compact'] as CompactNotice | undefined;
    if (compact !== undefined && compact.kind === 'compaction') {
        return <CompactResultCard notice={compact} />;
    }
    const dropped = typeof data['dropped'] === 'number' ? data['dropped'] : 0;
    const notice: CompactNotice = {
        kind: 'compaction',
        origin: data['auto'] === true ? 'auto' : 'manual',
        trigger: { kind: 'manual', label: '手动压缩' },
        strategy: 'recall',
        keepTurns: 0,
        dropped,
        before: { entries: 0, chars: 0 },
        after: { entries: 0, chars: 0 },
        at: Date.now(),
    };
    return <CompactResultCard notice={notice} />;
}
