// compact-card.tsx —— 压缩结果卡片（与 entity-chat CompactCard 同一套 Trace 形态）。
//
// 数据来自 runtime 的 `compact` 条目（type === 'compact'，data 带 dropped / keepTurns / before / after）。

import { Scissors as ScissorsIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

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

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

/** 压缩条目卡：收起态「压缩完成 · 折叠 N 条」；展开层前后条数 / 字符数 / 保留轮数 / 说明 */
export function CompactCard({ item }: { item: AgentItem }): ReactNode {
    const [open, setOpen] = useState(false);
    const data = item.data ?? {};
    const dropped = num(data['dropped']);
    const keepTurns = num(data['keepTurns']);
    const summarize = data['summarize'] === true;
    const before = data['before'] as { entries?: unknown; chars?: unknown } | undefined;
    const after = data['after'] as { entries?: unknown; chars?: unknown } | undefined;
    const beforeEntries = num(before?.entries);
    const afterEntries = num(after?.entries);
    const beforeChars = num(before?.chars);
    const afterChars = num(after?.chars);
    return (
        <Trace className="my-1" data-compact-card>
            <TraceCollapsible open={open} onOpenChange={setOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine title="压缩">
                        <TraceIcon>
                            <ScissorsIcon />
                        </TraceIcon>
                        <TraceTitle>压缩完成</TraceTitle>
                        {summarize ? <span className="shrink-0 text-muted-foreground">摘要</span> : null}
                        {dropped !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">折叠 {dropped} 条</span>
                        ) : null}
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="space-y-1 text-xs">
                        {beforeEntries !== undefined && afterEntries !== undefined ? (
                            <div className="text-muted-foreground/60 tabular-nums">
                                {beforeEntries} → {afterEntries} 条 · {fmt(beforeChars ?? 0)} → {fmt(afterChars ?? 0)} 字符
                            </div>
                        ) : null}
                        {keepTurns !== undefined ? (
                            <div className="text-muted-foreground/60">
                                {keepTurns === 0 ? '保留 0 轮（压到头）' : `保留最近 ${keepTurns} 轮`}
                            </div>
                        ) : null}
                        {typeof item.text === 'string' && item.text !== '' ? (
                            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-foreground/5 px-2 py-1 font-mono text-xs leading-4">
                                {item.text}
                            </pre>
                        ) : null}
                    </div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}
