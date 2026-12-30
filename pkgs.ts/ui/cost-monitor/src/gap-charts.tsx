// gap-charts.tsx —— 冷却时间 × 缓存关系图（2026-12-31 用户：想看「冷却时间 × 步骤 × 缓存」有什么启发性）。
//
// 三张图：
//   · GapHitChart：x=冷却时间（log）× y=缓存命中率 散点（点色=hit/partial/miss，大=花费）
//     + 按 log 分箱的 token 加权命中率折线（看 TTL 断崖：哪个间隔之后命中率掉下去）；
//   · GapBucketBars：现有 6 档（同轮内 / <5m / 5–15 / 15–60 / ≥60 / 首条）的命中率条 + 多付 + n；
//   · StepHitBars：按 step 分（轮首跨轮 / 轮内 step 1 / 2 / 3+）看命中率、平均间隔、多付。

import * as Plot from '@observablehq/plot';
import * as React from 'react';

import { paletteOf } from './charts';
import {
    GAP_BUCKET_LABEL,
    GAP_BUCKET_ORDER,
    aggregateByGap,
    money,
    num,
    pct,
    timeStr,
    type CostRow,
} from './derive';

type PlotScale = { apply(value: unknown): number; invert(value: number): unknown };
type PlotSvg = SVGSVGElement & { scale?: (name: string) => PlotScale | undefined };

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

function findMainSvg(root: Element): PlotSvg | null {
    const direct = root.tagName.toLowerCase() === 'svg' ? root : null;
    const candidates = [direct, ...root.querySelectorAll('svg')].filter((x): x is PlotSvg => x !== null);
    for (const svg of candidates) {
        if (typeof svg.scale === 'function') return svg;
    }
    return candidates[0] ?? null;
}

/** 冷却时间刻度文字 */
function gapTick(v: number): string {
    if (v < 1) return `${String(Math.round(v * 60))}s`;
    if (v < 60) return `${String(Math.round(v * 10) / 10)}m`;
    if (v < 1440) return `${String(Math.round(v / 60))}h`;
    return `${String(Math.round(v / 1440))}d`;
}

/** 分箱边界（分钟）：log 等距（约 ×2）覆盖 0.25m – 14d */
const GAP_BIN_EDGES = [0.25, 0.5, 1, 2, 5, 10, 20, 40, 60, 120, 240, 480, 1440, 4320, 20160];

interface GapBin {
    readonly x: number;
    readonly from: number;
    readonly to: number;
    readonly n: number;
    readonly hitRate: number;
    readonly wasted: number;
}

function gapBins(rows: readonly (CostRow & { gap: number })[]): GapBin[] {
    const out: GapBin[] = [];
    for (let i = 0; i < GAP_BIN_EDGES.length; i += 1) {
        const from = i === 0 ? 0 : GAP_BIN_EDGES[i - 1]!;
        const to = GAP_BIN_EDGES[i]!;
        if (i === 0) continue; // 第一档由区间 [0, edges[0]) 处理
        const slice = rows.filter((r) => r.gap >= from && r.gap < to);
        if (slice.length === 0) continue;
        let input = 0;
        let cacheRead = 0;
        let wasted = 0;
        for (const r of slice) {
            input += r.inputTokens;
            cacheRead += r.cacheReadTokens;
            wasted += r.wasted ?? 0;
        }
        out.push({
            x: Math.sqrt(from * to),
            from,
            to,
            n: slice.length,
            hitRate: input > 0 ? cacheRead / input : 0,
            wasted,
        });
    }
    return out;
}

export function GapHitChart({ rows }: { rows: readonly CostRow[] }): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useBoxWidth(wrapRef, 720);

    const crossTurn = React.useMemo(() => rows.filter((r) => r.gapMin !== null && r.gapMin > 0), [rows]);
    const sameTurn = React.useMemo(() => rows.filter((r) => r.sameTurn), [rows]);
    const typed = React.useMemo(
        () =>
            crossTurn.map((r) => ({
                ...r,
                gap: r.gapMin as number,
            })),
        [crossTurn],
    );
    const bins = React.useMemo(() => gapBins(typed), [typed]);

    const sameTurnHit = React.useMemo(() => {
        let input = 0;
        let read = 0;
        for (const r of sameTurn) {
            input += r.inputTokens;
            read += r.cacheReadTokens;
        }
        return input > 0 ? read / input : 0;
    }, [sameTurn]);

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (typed.length === 0) {
            box.replaceChildren();
            return;
        }
        const pal = paletteOf();
        const svg = Plot.plot({
            width,
            height: 280,
            marginLeft: 52,
            marginRight: 16,
            marginTop: 10,
            marginBottom: 38,
            x: {
                type: 'log',
                label: '距上条请求的间隔（分钟，log）· 不含同轮内',
                domain: [0.25, 20160],
                ticks: [1, 5, 15, 60, 240, 1440, 10080],
                tickFormat: gapTick,
            },
            y: {
                domain: [0, 1],
                label: '缓存命中率',
                grid: true,
                ticks: [0, 0.25, 0.5, 0.75, 1],
                tickFormat: (d: number) => `${String(Math.round(d * 100))}%`,
            },
            color: { domain: ['hit', 'partial', 'miss'], range: [pal.hit, pal.partial, pal.miss] },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: pal.text },
            marks: [
                Plot.dot(typed, {
                    x: 'gap',
                    y: 'hitRatio',
                    fill: 'hitKind',
                    r: 2,
                    opacity: 0.35,
                    title: (d: CostRow & { gap: number }) =>
                        `${timeStr(d.at)} · 间隔 ${gapTick(d.gap)} · 命中率 ${pct(d.hitRatio)} · ${money(d.cost)}\n${d.modelKey ?? ''}`,
                }),
                Plot.line(bins, {
                    x: 'x',
                    y: 'hitRate',
                    stroke: pal.hit,
                    strokeWidth: 2,
                    title: (d: GapBin) =>
                        `间隔 ${gapTick(d.from)}–${gapTick(d.to)} · ${String(d.n)} 条 · 命中率 ${pct(d.hitRate)} · 多付 ${money(d.wasted)}`,
                }),
                Plot.dot(bins, {
                    x: 'x',
                    y: 'hitRate',
                    fill: pal.hit,
                    stroke: 'white',
                    strokeWidth: 1,
                    r: 3.5,
                    title: (d: GapBin) =>
                        `间隔 ${gapTick(d.from)}–${gapTick(d.to)} · ${String(d.n)} 条 · 命中率 ${pct(d.hitRate)} · 多付 ${money(d.wasted)}`,
                }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        // 触发一次宽度同步（Plot 的 svg 与容器同宽；此处仅为兼容 scale 探测路径）
        findMainSvg(svg);
    }, [typed, bins, width]);

    if (typed.length === 0) {
        return (
            <div className="py-8 text-center text-xs text-muted-foreground">
                当前筛选下没有跨轮请求（冷却时间）可画（同轮内不参与间隔分布）
            </div>
        );
    }

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="gap-hit">
            <div className="mb-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span>
                    同轮内（无冷却）：{num(sameTurn.length)} 条 · 命中率 {pct(sameTurnHit)}
                </span>
                <span>跨轮：{num(typed.length)} 条 · 折线 = 按间隔 log 分箱的 token 加权命中率</span>
            </div>
            <div ref={boxRef} />
        </div>
    );
}

/** 按间隔档（同轮内 / <5m / … / ≥60m / 首条）：命中率条 + 多付 + n */
export function GapBucketBars({ rows }: { rows: readonly CostRow[] }): React.ReactNode {
    const stats = React.useMemo(() => aggregateByGap(rows), [rows]);
    const byBucket = new Map(stats.map((s) => [s.bucket, s]));
    const ordered = GAP_BUCKET_ORDER.map((b) => byBucket.get(b)).filter((s): s is NonNullable<typeof s> => s !== undefined);
    const maxWasted = Math.max(1e-9, ...ordered.map((s) => s.wasted));
    return (
        <div className="space-y-1.5" data-testid="gap-bucket-bars">
            {ordered.map((s) => (
                <div key={s.bucket} className="grid grid-cols-12 items-center gap-2 text-xs">
                    <div className="col-span-3 truncate text-muted-foreground" title={GAP_BUCKET_LABEL[s.bucket]}>
                        {GAP_BUCKET_LABEL[s.bucket]}
                    </div>
                    <div className="col-span-4 h-2.5 overflow-hidden rounded-full bg-muted">
                        <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${String(Math.max(1, Math.round(s.hitRate * 100)))}%` }}
                        />
                    </div>
                    <div className="col-span-2 text-right tabular-nums">{pct(s.hitRate)}</div>
                    <div className="col-span-1 text-right tabular-nums text-muted-foreground">{num(s.n)}</div>
                    <div
                        className="col-span-2 text-right tabular-nums"
                        title="多付（未命中部分）"
                        style={{ opacity: 0.35 + 0.65 * (s.wasted / maxWasted) }}
                    >
                        {money(s.wasted)}
                    </div>
                </div>
            ))}
            <div className="text-right text-xs text-muted-foreground">命中率 · 条数 · 多付</div>
        </div>
    );
}

interface StepStat {
    readonly key: string;
    readonly n: number;
    readonly hitRate: number;
    readonly avgGapMin: number | null;
    readonly wasted: number;
}

/** 按 step 分：轮首（跨轮，挨 TTL）vs 轮内 step 1 / 2 / 3+ —— 命中率与平均间隔 */
export function StepHitBars({ rows }: { rows: readonly CostRow[] }): React.ReactNode {
    const stats = React.useMemo((): StepStat[] => {
        const groups = new Map<string, CostRow[]>();
        for (const r of rows) {
            const key = !r.sameTurn ? '轮首（跨轮）' : r.step <= 1 ? '轮内 step 1' : r.step === 2 ? '轮内 step 2' : '轮内 step 3+';
            const list = groups.get(key);
            if (list === undefined) groups.set(key, [r]);
            else list.push(r);
        }
        const order = ['轮首（跨轮）', '轮内 step 1', '轮内 step 2', '轮内 step 3+'];
        return order
            .filter((k) => groups.has(k))
            .map((key) => {
                const list = groups.get(key)!;
                let input = 0;
                let read = 0;
                let wasted = 0;
                let gapSum = 0;
                let gapN = 0;
                for (const r of list) {
                    input += r.inputTokens;
                    read += r.cacheReadTokens;
                    wasted += r.wasted ?? 0;
                    if (r.gapMin !== null && r.gapMin > 0) {
                        gapSum += r.gapMin;
                        gapN += 1;
                    }
                }
                return {
                    key,
                    n: list.length,
                    hitRate: input > 0 ? read / input : 0,
                    avgGapMin: gapN > 0 ? gapSum / gapN : null,
                    wasted,
                };
            });
    }, [rows]);
    if (stats.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">还没有请求</div>;
    }
    return (
        <div className="space-y-1.5" data-testid="step-hit-bars">
            {stats.map((s) => (
                <div key={s.key} className="grid grid-cols-12 items-center gap-2 text-xs">
                    <div className="col-span-4 truncate text-muted-foreground">{s.key}</div>
                    <div className="col-span-4 h-2.5 overflow-hidden rounded-full bg-muted">
                        <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${String(Math.max(1, Math.round(s.hitRate * 100)))}%` }}
                        />
                    </div>
                    <div className="col-span-2 text-right tabular-nums">{pct(s.hitRate)}</div>
                    <div className="col-span-2 text-right tabular-nums text-muted-foreground">
                        {s.avgGapMin === null ? '—' : gapTick(s.avgGapMin)}
                    </div>
                </div>
            ))}
            <div className="text-right text-xs text-muted-foreground">命中率 · 平均间隔</div>
        </div>
    );
}
