// analysis-extras.tsx —— 花费分析页新增的两个 tab 内容：历史花费回测 / 压缩效果统计。

import * as React from 'react';

import { cn } from '@diy-agent/ui-shadcn';

import { durationMsWords, money, num, pct, timeStr } from './derive';
import { CompactionsTable, Pager, COMPACTION_PAGE_SIZE, type SegWithCompaction } from './tables';
import type { CompactionBacktest, CostAnalysisData } from './types';

/** 水平条（单条比例；用 CSS 宽度，图表轻量不依赖 Plot） */
function BarRow({
    label,
    valueText,
    ratio,
    tone = 'primary',
    sub,
}: {
    label: string;
    valueText: string;
    ratio: number;
    tone?: 'primary' | 'success' | 'warn';
    sub?: string;
}): React.ReactNode {
    const width = Math.max(1, Math.min(100, Math.round(ratio * 100)));
    return (
        <div className="grid grid-cols-12 items-center gap-2 text-xs">
            <div className="col-span-4 min-w-0 truncate" title={label}>
                {label}
                {sub === undefined ? null : <span className="ml-1 text-muted-foreground">{sub}</span>}
            </div>
            <div className="col-span-6 h-2.5 overflow-hidden rounded-full bg-muted">
                <div
                    className={cn(
                        'h-full rounded-full',
                        tone === 'success' ? 'bg-primary' : tone === 'warn' ? 'bg-amber-500' : 'bg-sky-500',
                    )}
                    style={{ width: `${String(width)}%` }}
                />
            </div>
            <div className="col-span-2 text-right tabular-nums">{valueText}</div>
        </div>
    );
}

export function BacktestView({
    backtest,
    loading,
}: {
    backtest: CompactionBacktest | undefined;
    loading?: boolean;
}): React.ReactNode {
    if (backtest === undefined) {
        return (
            <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                {loading ? '加载中…' : '暂无回测数据（需要历史请求与模型价目）'}
            </div>
        );
    }
    const maxCost = Math.max(
        backtest.actualCost,
        ...backtest.policies.map((p) => Math.max(p.virtualCost, p.actualCost)),
        1e-9,
    );
    return (
        <div className="space-y-3" data-testid="cost-backtest">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">实际花费</div>
                    <div className="text-lg font-medium tabular-nums">{money(backtest.actualCost)}</div>
                    <div className="text-xs text-muted-foreground">{num(backtest.requests)} 次请求</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">实际压缩</div>
                    <div className="text-lg font-medium tabular-nums">{num(backtest.actualCompactions)} 次</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">压缩后基线</div>
                    <div className="text-lg font-medium tabular-nums">{num(backtest.postCompactTokens)}</div>
                    <div className="text-xs text-muted-foreground">平均上下文 token</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">找回代价均值（整轮）</div>
                    <div className="text-lg font-medium tabular-nums">{money(backtest.compactionAvgCost)}</div>
                    <div className="text-xs text-muted-foreground">
                        每次压缩的找回轮（整轮）· 平均 {num(backtest.recallAvgSteps)} 步 /{' '}
                        {num(backtest.recallAvgTokens)} tok / {durationMsWords(backtest.recallAvgDurationMs)}
                    </div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2 sm:col-span-1 lg:col-span-2">
                    <div className="text-xs text-muted-foreground">口径</div>
                    <div className="text-xs leading-5 text-muted-foreground">{backtest.note}</div>
                </div>
            </div>

            <section className="rounded-lg border border-border bg-card p-2.5">
                <h3 className="mb-2 text-xs font-medium">策略对比 · 实际花费 vs 虚拟花费（全段，不受上方筛选影响）</h3>
                <div className="space-y-2">
                    {backtest.policies.map((p) => {
                        const saving = p.saved >= 0;
                        return (
                            <div key={p.id} className="space-y-1" data-testid={`backtest-policy-${p.id}`}>
                                <div className="flex flex-wrap items-baseline gap-2 text-xs">
                                    <span className="font-medium">{p.label}</span>
                                    <span className={cn('tabular-nums', saving ? 'text-emerald-600' : 'text-destructive')}>
                                        {saving ? '省 ' : '多花 '}
                                        {money(Math.abs(p.saved))}（{pct(Math.abs(p.savedPct))}）
                                    </span>
                                    <span className="text-muted-foreground">
                                        压缩 {num(p.compactions)} 次（token {num(p.tokenTriggers)} / 缓存 {num(p.cacheTriggers)}） · 压缩代价 {money(p.compactionCost)}
                                    </span>
                                    <span className="ml-auto tabular-nums">{money(p.virtualCost)}</span>
                                </div>
                                <BarRow label="实际" valueText={money(p.actualCost)} ratio={p.actualCost / maxCost} />
                                <BarRow
                                    label="虚拟"
                                    valueText={money(p.virtualCost)}
                                    ratio={p.virtualCost / maxCost}
                                    tone={saving ? 'success' : 'warn'}
                                />
                            </div>
                        );
                    })}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                    实际：{money(backtest.actualCost)} · 柱长按最大金额归一化
                </div>
            </section>
        </div>
    );
}

function reasonBucket(reason: string | null): string {
    const s = (reason ?? '').trim();
    if (s === '') return '（未记录）';
    return s.split(/[（(:：]/)[0]!.trim().slice(0, 28);
}

function dayOf(at: number): string {
    const d = new Date(at);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function CompactionStatsView({ data }: { data: CostAnalysisData | null }): React.ReactNode {
    const [page, setPage] = React.useState(0);
    const segments = React.useMemo(
        () =>
            (data?.byContext ?? [])
                .filter((seg): seg is SegWithCompaction => seg.compaction !== null)
                .sort((a, b) => b.compaction.at - a.compaction.at),
        [data],
    );
    const comps = React.useMemo(() => segments.map((s) => s.compaction), [segments]);
    const stats = React.useMemo(() => {
        const auto = comps.filter((c) => c.origin === 'auto').length;
        const manual = comps.filter((c) => c.origin === 'manual').length;
        const totalDropped = comps.reduce((a, c) => a + c.dropped, 0);
        const avgDropped = comps.length === 0 ? 0 : totalDropped / comps.length;
        const avgMs = comps.length === 0 ? 0 : comps.reduce((a, c) => a + c.durationMs, 0) / comps.length;
        const beforeChars = comps.reduce((a, c) => a + c.before.chars, 0);
        const afterChars = comps.reduce((a, c) => a + c.after.chars, 0);
        const byReason = new Map<string, number>();
        const bySource = new Map<string, number>();
        const byDay = new Map<string, number>();
        for (const c of comps) {
            const rb = reasonBucket(c.reason);
            byReason.set(rb, (byReason.get(rb) ?? 0) + 1);
            const sb = `${c.origin ?? '—'} · ${c.source ?? '—'}`;
            bySource.set(sb, (bySource.get(sb) ?? 0) + 1);
            const d = dayOf(c.at);
            byDay.set(d, (byDay.get(d) ?? 0) + 1);
        }
        return {
            total: comps.length,
            auto,
            manual,
            totalDropped,
            avgDropped,
            avgMs,
            reducePct: beforeChars > 0 ? Math.max(0, (beforeChars - afterChars) / beforeChars) : 0,
            byReason: [...byReason.entries()].sort((a, b) => b[1] - a[1]),
            bySource: [...bySource.entries()].sort((a, b) => b[1] - a[1]),
            byDay: [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14),
        };
    }, [comps]);

    if (data === null) {
        return <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">加载中…</div>;
    }
    const maxReason = Math.max(1, ...stats.byReason.map(([, n]) => n));
    const maxDay = Math.max(1, ...stats.byDay.map(([, n]) => n));
    return (
        <div className="space-y-3" data-testid="cost-compaction-stats">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">压缩次数</div>
                    <div className="text-lg font-medium tabular-nums">{num(stats.total)}</div>
                    <div className="text-xs text-muted-foreground">自动 {num(stats.auto)} · 手动 {num(stats.manual)}</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">总压掉条目</div>
                    <div className="text-lg font-medium tabular-nums">{num(stats.totalDropped)}</div>
                    <div className="text-xs text-muted-foreground">平均 {num(Math.round(stats.avgDropped))} 条/次</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">上下文压缩率</div>
                    <div className="text-lg font-medium tabular-nums">{pct(stats.reducePct)}</div>
                    <div className="text-xs text-muted-foreground">前→后字符减少</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">平均耗时</div>
                    <div className="text-lg font-medium tabular-nums">{durationMsWords(stats.avgMs)}</div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">找回代价均值（整轮）</div>
                    <div className="text-lg font-medium tabular-nums">
                        {data.backtest === undefined ? '—' : money(data.backtest.compactionAvgCost)}
                    </div>
                    <div className="text-xs text-muted-foreground">
                        {data.backtest === undefined
                            ? ''
                            : `平均 ${num(data.backtest.recallAvgSteps)} 步 / ${num(data.backtest.recallAvgTokens)} tok / ${durationMsWords(data.backtest.recallAvgDurationMs)}`}
                    </div>
                </div>
                <div className="rounded-lg border border-border bg-card p-2">
                    <div className="text-xs text-muted-foreground">最近一次</div>
                    <div className="text-sm font-medium">{comps[0] === undefined ? '—' : timeStr(comps[0].at)}</div>
                    <div className="text-xs text-muted-foreground">{comps[0]?.reason ?? ''}</div>
                </div>
            </div>

            <div className="grid gap-3 lg:grid-cols-2">
                <section className="rounded-lg border border-border bg-card p-2.5">
                    <h3 className="mb-2 text-xs font-medium">按原因分布</h3>
                    {stats.byReason.length === 0 ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">还没有压缩记录</div>
                    ) : (
                        <div className="space-y-1.5">
                            {stats.byReason.map(([label, n]) => (
                                <BarRow key={label} label={label} valueText={`${num(n)} 次`} ratio={n / maxReason} />
                            ))}
                        </div>
                    )}
                </section>
                <section className="rounded-lg border border-border bg-card p-2.5">
                    <h3 className="mb-2 text-xs font-medium">按来源</h3>
                    {stats.bySource.length === 0 ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">还没有压缩记录</div>
                    ) : (
                        <div className="space-y-1.5">
                            {stats.bySource.map(([label, n]) => (
                                <BarRow key={label} label={label} valueText={`${num(n)} 次`} ratio={n / Math.max(...stats.bySource.map(([, x]) => x))} />
                            ))}
                        </div>
                    )}
                </section>
            </div>

            <section className="rounded-lg border border-border bg-card p-2.5">
                <h3 className="mb-2 text-xs font-medium">每日压缩次数（最近 14 天）</h3>
                {stats.byDay.length === 0 ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">还没有压缩记录</div>
                ) : (
                    <div className="flex h-32 items-end gap-1.5 overflow-x-auto">
                        {stats.byDay.map(([day, n]) => (
                            <div key={day} className="flex min-w-8 flex-1 flex-col items-center gap-1">
                                <div className="w-full rounded-t bg-sky-500/80" style={{ height: `${String(Math.max(4, Math.round((n / maxDay) * 96)))}px` }} title={`${day} · ${String(n)} 次`} />
                                <div className="text-xs text-muted-foreground">{day}</div>
                                <div className="text-xs tabular-nums">{n}</div>
                            </div>
                        ))}
                    </div>
                )}
            </section>

            <section className="rounded-lg border border-border bg-card p-2.5">
                <h3 className="mb-1 text-xs font-medium">压缩记录明细</h3>
                <CompactionsTable segments={segments} page={page} onPageChange={setPage} />
            </section>
        </div>
    );
}
