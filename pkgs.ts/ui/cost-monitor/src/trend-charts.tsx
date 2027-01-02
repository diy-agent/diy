// trend-charts.tsx —— #272 u8：未命中口径拆分（正常未命中 vs 服务器缓存过期）+ 金额 / 比例时间序列。
//
// 口径（write in docs/cost-analysis.md）：
//   · 未命中拆分：把每条的「多付 wasted」分进互斥五桶（fresh / expired / compact / other-reset / self），
//     其中 expired = 非命中 + 跨轮 + 间隔 ≥ TTL（短 TTL 外部浪费）；fresh = 持续工作每步增量。
//   · 比例指标：缓存命中率（token 加权 ΣcacheRead/Σinput）/ 未命中占比（1 − 命中率）/
//     异常过期占比（expiredWasted/Σwasted）/ 压缩占比（compactWasted/Σwasted）。
//   · 时间序列：按日 / 按小时（服务端算好）。金额图 = 命中部分 + 五桶堆叠柱；比例图 = 四条折线。

import * as Plot from '@observablehq/plot';
import * as React from 'react';

import {
    money,
    num,
    pct,
    trendRatiosOf,
    WASTE_BUCKET_LABEL,
    WASTE_BUCKET_ORDER,
    WASTE_BUCKET_VAR,
    type CostRatios,
    type CostTrendBucket,
    type TrendUnit,
    type WasteBucket,
    type WasteBucketStat,
} from './derive';

const FALLBACK: Record<string, string> = {
    '--chart-2': '#0d9488',
    '--chart-3': '#64748b',
    '--chart-4': '#f59e0b',
    '--chart-5': '#8b5cf6',
    '--warning': '#f59e0b',
    '--destructive': '#dc2626',
    '--muted-foreground': '#94a3b8',
    '--border': '#3f3f46',
};

function cssColor(varName: string): string {
    if (typeof document === 'undefined') return FALLBACK[varName] ?? '#94a3b8';
    const v = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return v === '' ? (FALLBACK[varName] ?? '#94a3b8') : v;
}

/** 容器宽度（ResizeObserver；首帧回退 720） */
function useBoxWidth(ref: React.RefObject<HTMLDivElement | null>, fallback: number): number {
    const [width, setWidth] = React.useState(fallback);
    React.useEffect(() => {
        const el = ref.current;
        if (el === null) return;
        const apply = (): void => {
            const w = Math.round(el.getBoundingClientRect().width);
            if (w > 0) setWidth(w);
        };
        apply();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(apply);
        ro.observe(el);
        return () => ro.disconnect();
    }, [ref]);
    return width;
}

/** 把桶序列合并到 ≤ cap 条（相邻合并；首尾保留完整时间跨度） */
export function compactTrendBuckets(
    buckets: readonly CostTrendBucket[],
    cap = 140,
): readonly CostTrendBucket[] {
    if (buckets.length <= cap) return buckets;
    const groupSize = Math.ceil(buckets.length / cap);
    const out: CostTrendBucket[] = [];
    for (let i = 0; i < buckets.length; i += groupSize) {
        const part = buckets.slice(i, i + groupSize);
        const sum = (pick: (b: CostTrendBucket) => number): number => part.reduce((s, b) => s + pick(b), 0);
        out.push({
            t: part[0]!.t,
            n: sum((b) => b.n),
            cost: sum((b) => b.cost),
            wasted: sum((b) => b.wasted),
            hitCost: sum((b) => b.hitCost),
            inputTokens: sum((b) => b.inputTokens),
            cacheReadTokens: sum((b) => b.cacheReadTokens),
            freshWasted: sum((b) => b.freshWasted),
            expiredWasted: sum((b) => b.expiredWasted),
            compactWasted: sum((b) => b.compactWasted),
            otherResetWasted: sum((b) => b.otherResetWasted),
            selfWasted: sum((b) => b.selfWasted),
        });
    }
    return out;
}

const RATIO_KINDS = ['hitRatio', 'missRatio', 'expiredRatio', 'compactRatio'] as const;
type RatioKind = (typeof RATIO_KINDS)[number];

const RATIO_LABEL: Record<RatioKind, string> = {
    hitRatio: '缓存命中率',
    missRatio: '未命中占比',
    expiredRatio: '异常过期占比',
    compactRatio: '压缩占比',
};

const RATIO_VAR: Record<RatioKind, string> = {
    hitRatio: '--chart-2',
    missRatio: '--warning',
    expiredRatio: '--destructive',
    compactRatio: '--chart-3',
};

function trendLabel(t: number, unit: TrendUnit): string {
    const d = new Date(t);
    const pad = (n: number): string => String(n).padStart(2, '0');
    const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return unit === 'day' ? md : `${md} ${pad(d.getHours())}:00`;
}

/** 金额堆叠柱（命中部分 + 未命中五桶）+ 比例折线（四条） */
export function TrendChart({
    buckets,
    unit,
}: {
    buckets: readonly CostTrendBucket[];
    unit: TrendUnit;
}): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useBoxWidth(wrapRef, 760);
    const shown = React.useMemo(() => compactTrendBuckets(buckets, 140), [buckets]);

    // 比例折线（Plot）：四类比例，0–1
    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (shown.length === 0) {
            box.replaceChildren();
            return;
        }
        const long = shown.flatMap((b) => {
            const r = trendRatiosOf(b);
            return RATIO_KINDS.map((kind) => ({ date: new Date(b.t), kind, value: r[kind] }));
        });
        const svg = Plot.plot({
            width,
            height: 200,
            marginLeft: 46,
            marginRight: 14,
            marginTop: 8,
            marginBottom: 26,
            x: { label: null, ticks: 6, tickFormat: unit === 'day' ? '%m-%d' : '%m-%d %H:%M' },
            y: { label: '比例', domain: [0, 1], grid: true, tickFormat: (d: number) => `${String(Math.round(d * 100))}%` },
            color: { domain: [...RATIO_KINDS], range: RATIO_KINDS.map((k) => cssColor(RATIO_VAR[k])) },
            style: {
                fontFamily: 'inherit',
                fontSize: '11px',
                background: 'transparent',
                color: cssColor('--muted-foreground'),
            },
            marks: [
                Plot.lineY(long, { x: 'date', y: 'value', stroke: 'kind', strokeWidth: 1.5 }),
                Plot.ruleY([0], { stroke: cssColor('--border') }),
            ],
        }) as unknown as SVGSVGElement;
        box.replaceChildren(svg);
    }, [shown, unit, width]);

    if (shown.length === 0) {
        return <div className="py-8 text-center text-xs text-muted-foreground">还没有时间序列数据</div>;
    }

    const maxCost = Math.max(1e-9, ...shown.map((b) => b.cost));
    const totalWasted = shown.reduce((s, b) => s + b.wasted, 0);
    const segs: ReadonlyArray<{ key: 'hit' | WasteBucket; pick: (b: CostTrendBucket) => number }> = [
        { key: 'hit', pick: (b) => b.hitCost },
        ...WASTE_BUCKET_ORDER.map((key) => ({
            key,
            pick: (b: CostTrendBucket): number =>
                key === 'fresh'
                    ? b.freshWasted
                    : key === 'expired'
                      ? b.expiredWasted
                      : key === 'compact'
                        ? b.compactWasted
                        : key === 'other-reset'
                          ? b.otherResetWasted
                          : b.selfWasted,
        })),
    ];

    return (
        <div ref={wrapRef} className="w-full" data-chart="cost-trend">
            {/* 比例折线 */}
            <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {RATIO_KINDS.map((k) => (
                    <span key={k} className="inline-flex items-center gap-1">
                        <i className="inline-block h-0.5 w-3 rounded" style={{ background: `var(${RATIO_VAR[k]})` }} />
                        {RATIO_LABEL[k]}
                    </span>
                ))}
                <span className="ml-auto">折线 y = 比例（0–100%）· 未命中占比 = 1 − 命中率</span>
            </div>
            <div ref={boxRef} />

            {/* 金额堆叠柱（HTML：每桶一根柱，命中部分 + 未命中五桶按金额堆叠） */}
            <div className="mt-3">
                <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                        <i className="inline-block size-2 rounded-full" style={{ background: 'var(--chart-2)' }} />
                        命中部分成本
                    </span>
                    {WASTE_BUCKET_ORDER.map((k) => (
                        <span key={k} className="inline-flex items-center gap-1">
                            <i className="inline-block size-2 rounded-full" style={{ background: `var(${WASTE_BUCKET_VAR[k]})` }} />
                            {WASTE_BUCKET_LABEL[k]}
                        </span>
                    ))}
                    <span className="ml-auto tabular-nums">
                        多付合计 {money(totalWasted)} · {num(shown.length)} 个{unit === 'day' ? '日' : '小时'}桶
                        {buckets.length > shown.length ? `（${num(buckets.length)} 桶合并到 ${num(shown.length)}）` : ''}
                    </span>
                </div>
                <div className="flex h-36 items-end gap-px border-b border-border" data-testid="cost-trend-bars">
                    {shown.map((b) => {
                        const r = trendRatiosOf(b);
                        const title = `${trendLabel(b.t, unit)} · ${num(b.n)} 次 · 花费 ${money(b.cost)} · 多付 ${money(
                            b.wasted,
                        )} · 命中率 ${pct(r.hitRatio)} · 异常过期占比 ${pct(r.expiredRatio)} · 压缩占比 ${pct(
                            r.compactRatio,
                        )}`;
                        const h = (b.cost / maxCost) * 100;
                        return (
                            <div
                                key={b.t}
                                className="flex min-w-0 flex-1 flex-col justify-end"
                                style={{ height: `${String(Math.max(1, h))}%` }}
                                title={title}
                            >
                                {b.cost <= 0
                                    ? null
                                    : segs.map((s) => {
                                          const v = s.pick(b);
                                          if (v <= 0) return null;
                                          return (
                                              <div
                                                  key={s.key}
                                                  style={{
                                                      height: `${String((v / b.cost) * 100)}%`,
                                                      background:
                                                          s.key === 'hit'
                                                              ? 'var(--chart-2)'
                                                              : `var(${WASTE_BUCKET_VAR[s.key]})`,
                                                  }}
                                              />
                                          );
                                      })}
                            </div>
                        );
                    })}
                </div>
                <div className="mt-0.5 flex justify-between text-xs text-muted-foreground tabular-nums">
                    <span>{trendLabel(shown[0]!.t, unit)}</span>
                    <span>{trendLabel(shown[shown.length - 1]!.t, unit)}</span>
                </div>
            </div>
        </div>
    );
}

/** 未命中口径拆分：比例指标 + 五桶（金额 / 条数 / 未命中 input / 占比） */
export function WasteBucketBars({
    stats,
    ratios,
}: {
    stats: readonly WasteBucketStat[];
    ratios: CostRatios;
}): React.ReactNode {
    const totalWasted = stats.reduce((s, g) => s + g.wasted, 0);
    const totalMiss = stats.reduce((s, g) => s + g.missTokens, 0);
    const active = stats.filter((g) => g.n > 0);
    if (stats.length === 0 || active.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">当前筛选下没有请求</div>;
    }
    return (
        <div className="space-y-2" data-testid="waste-bucket-bars">
            {/* 比例指标 */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <RatioCell label="缓存命中率" value={pct(ratios.hitRatio)} note="token 加权 ΣcacheRead / Σinput" />
                <RatioCell label="未命中占比" value={pct(ratios.missRatio)} note="= 1 − 命中率（未命中 input / input）" />
                <RatioCell
                    label="异常过期占比"
                    value={pct(ratios.expiredRatio)}
                    note={`多付里服务器缓存过期占 ${pct(ratios.expiredRatio)}`}
                    tone="danger"
                    testId="ratio-expired"
                />
                <RatioCell
                    label="压缩占比"
                    value={pct(ratios.compactRatio)}
                    note={`多付里压缩换段占 ${pct(ratios.compactRatio)}`}
                    testId="ratio-compact"
                />
            </div>

            {/* 一条总览堆叠条 */}
            <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" aria-label="未命中多付拆分（占比）">
                {WASTE_BUCKET_ORDER.map((b) => {
                    const g = stats.find((x) => x.bucket === b);
                    if (g === undefined || g.wasted <= 0 || totalWasted <= 0) return null;
                    return (
                        <div
                            key={b}
                            style={{ width: `${String((g.wasted / totalWasted) * 100)}%`, background: `var(${WASTE_BUCKET_VAR[b]})` }}
                            title={`${WASTE_BUCKET_LABEL[b]}：${money(g.wasted)}（${pct(g.wastedShare)}）· ${num(g.n)} 次`}
                        />
                    );
                })}
            </div>

            {/* 明细行 */}
            <div className="space-y-1">
                {WASTE_BUCKET_ORDER.map((b) => {
                    const g = stats.find((x) => x.bucket === b) ?? {
                        bucket: b,
                        n: 0,
                        cost: 0,
                        wasted: 0,
                        missTokens: 0,
                        inputTokens: 0,
                        cacheReadTokens: 0,
                        hitRatio: 0,
                        missRatio: 0,
                        wastedShare: 0,
                    };
                    return (
                        <div
                            key={b}
                            className="grid grid-cols-12 items-center gap-2 text-xs"
                            data-testid={`waste-bucket-${b}`}
                        >
                            <div className="col-span-4 flex min-w-0 items-center gap-1.5">
                                <i
                                    className="inline-block size-2 shrink-0 rounded-full"
                                    style={{ background: `var(${WASTE_BUCKET_VAR[b]})` }}
                                />
                                <span className="truncate text-muted-foreground">{WASTE_BUCKET_LABEL[b]}</span>
                            </div>
                            <div className="col-span-4">
                                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                                    <div
                                        className="h-full rounded-full"
                                        style={{
                                            width: `${String(totalWasted > 0 ? (g.wasted / totalWasted) * 100 : 0)}%`,
                                            background: `var(${WASTE_BUCKET_VAR[b]})`,
                                        }}
                                    />
                                </div>
                            </div>
                            <div className="col-span-4 flex flex-wrap justify-end gap-x-2 text-right tabular-nums text-muted-foreground">
                                <span title="多付（未命中多花的钱）">{money(g.wasted)}</span>
                                <span title="多付占比">{pct(g.wastedShare)}</span>
                                <span title="请求次数">{num(g.n)} 次</span>
                            </div>
                        </div>
                    );
                })}
            </div>
            <div className="text-right text-xs text-muted-foreground tabular-nums">
                未命中 input（Σinput − ΣcacheRead）{num(totalMiss)} · 条宽 = 多付金额占全部多付的比例
            </div>
        </div>
    );
}

function RatioCell({
    label,
    value,
    note,
    tone = 'plain',
    testId,
}: {
    label: string;
    value: string;
    note: string;
    tone?: 'plain' | 'danger';
    testId?: string;
}): React.ReactNode {
    return (
        <div
            className="rounded-lg border border-border bg-card p-2"
            data-testid={testId}
            style={tone === 'danger' ? { borderColor: 'var(--destructive)' } : undefined}
        >
            <div className="text-xs text-muted-foreground">{label}</div>
            <div
                className="text-sm font-medium tabular-nums"
                style={tone === 'danger' ? { color: 'var(--destructive)' } : undefined}
            >
                {value}
            </div>
            <div className="truncate text-xs text-muted-foreground tabular-nums">{note}</div>
        </div>
    );
}
