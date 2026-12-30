// gap-charts.tsx —— 冷却时间 × 缓存关系图（2026-12-31 用户：想看「冷却时间 × 步骤 × 缓存」有什么启发性）。
//
// 口径（统一，图上文案也照这个写）：
//   · 冷却时间 = 同 bot 本次请求起始 − 上条请求起始（gapMin，分钟；来自 agent_turn_requests）。
//     同轮内（step 连续调用，间隔≈上一步耗时，秒级）与跨轮（隔人/隔时间，分钟~天）**都画**，用符号/色区分；
//     「首条（无上条请求）」没有间隔，不进散点，单独报数并留在「按间隔档」表的首条档里。
//   · 命中率两种，图注写明：
//       - 散点 y = **单请求命中率**（该请求 cacheRead / input）；
//       - 折线 / 条图 = **token 加权命中率**（区间内 ΣcacheRead / Σinput）—— 和「按间隔档」条图、表格视图「冷却时间」表同一口径。
//   · 多付 = wasted（该请求未命中的多付金额）。
// 三张图：
//   · GapHitChart：x=间隔（log）× y=单请求命中率散点 + log 分箱的 token 加权命中率折线（看 TTL 断崖）；
//   · GapBucketBars：固定 6 档（同轮内 / <5m / 5–15 / 15–60 / ≥60 / 首条，同表格视图）的命中率条 + 多付 + n；
//   · StepHitBars：按 step 分（轮首跨轮 / 轮内 step 1 / 2 / 3+）看命中率、平均间隔。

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

/** 分箱边界（分钟）：log 等距覆盖 3s – 14d（含同轮内的秒级间隔） */
const GAP_BIN_EDGES = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 40, 60, 120, 240, 480, 1440, 4320, 20160];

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

    const gapRows = React.useMemo(() => rows.filter((r) => r.gapMin !== null && r.gapMin > 0), [rows]);
    const typed = React.useMemo(
        () =>
            gapRows.map((r) => ({
                ...r,
                gap: r.gapMin as number,
            })),
        [gapRows],
    );
    // 同轮内点太多（占 95%+）→ 采样画（统计仍用全量）；跨轮全画
    const plotPoints = React.useMemo(() => {
        const cross = typed.filter((r) => !r.sameTurn);
        const same = typed.filter((r) => r.sameTurn);
        const step = Math.max(1, Math.ceil(same.length / 3000));
        return [...cross, ...same.filter((_, i) => i % step === 0)];
    }, [typed]);
    const bins = React.useMemo(() => gapBins(typed), [typed]);

    const summary = React.useMemo(() => {
        const hitOf = (list: readonly CostRow[]): { n: number; hitRate: number } => {
            let input = 0;
            let read = 0;
            for (const r of list) {
                input += r.inputTokens;
                read += r.cacheReadTokens;
            }
            return { n: list.length, hitRate: input > 0 ? read / input : 0 };
        };
        return {
            sameTurn: hitOf(rows.filter((r) => r.sameTurn)),
            crossTurn: hitOf(rows.filter((r) => !r.sameTurn && r.gapMin !== null && r.gapMin > 0)),
            noGap: hitOf(rows.filter((r) => r.gapMin === null)).n,
        };
    }, [rows]);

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
            height: 300,
            marginLeft: 66,
            marginRight: 16,
            marginTop: 10,
            marginBottom: 42,
            x: {
                type: 'log',
                label: '距上条请求的间隔（分钟，log）',
                domain: [0.05, 20160],
                ticks: [0.1, 1, 10, 60, 240, 1440, 10080],
                tickFormat: gapTick,
            },
            y: {
                domain: [0, 1],
                label: '单请求命中率',
                grid: true,
                ticks: [0, 0.25, 0.5, 0.75, 1],
                tickFormat: (d: number) => `${String(Math.round(d * 100))}%`,
            },
            color: { domain: ['hit', 'partial', 'miss'], range: [pal.hit, pal.partial, pal.miss] },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: pal.text },
            marks: [
                Plot.dot(
                    plotPoints.filter((r) => r.sameTurn),
                    {
                        x: 'gap',
                        y: 'hitRatio',
                        fill: 'hitKind',
                        symbol: 'square',
                        r: 1.8,
                        opacity: 0.25,
                        title: (d: CostRow & { gap: number }) =>
                            `同轮内 · 间隔 ${gapTick(d.gap)} · 命中率 ${pct(d.hitRatio)} · ${money(d.cost)}\n${d.modelKey ?? ''}`,
                    },
                ),
                Plot.dot(
                    plotPoints.filter((r) => !r.sameTurn),
                    {
                        x: 'gap',
                        y: 'hitRatio',
                        fill: 'hitKind',
                        symbol: 'circle',
                        r: 2.2,
                        opacity: 0.45,
                        title: (d: CostRow & { gap: number }) =>
                            `跨轮 · ${timeStr(d.at)} · 间隔 ${gapTick(d.gap)} · 命中率 ${pct(d.hitRatio)} · ${money(d.cost)}\n${d.modelKey ?? ''}`,
                    },
                ),
                Plot.line(bins, {
                    x: 'x',
                    y: 'hitRate',
                    stroke: pal.hit,
                    strokeWidth: 2,
                    title: (d: GapBin) =>
                        `间隔 ${gapTick(d.from)}–${gapTick(d.to)} · ${String(d.n)} 条 · token 加权命中率 ${pct(d.hitRate)} · 多付 ${money(d.wasted)}`,
                }),
                Plot.dot(bins, {
                    x: 'x',
                    y: 'hitRate',
                    fill: pal.hit,
                    stroke: 'white',
                    strokeWidth: 1,
                    r: 3.5,
                    title: (d: GapBin) =>
                        `间隔 ${gapTick(d.from)}–${gapTick(d.to)} · ${String(d.n)} 条 · token 加权命中率 ${pct(d.hitRate)} · 多付 ${money(d.wasted)}`,
                }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        findMainSvg(svg);
    }, [typed, plotPoints, bins, width]);

    if (typed.length === 0) {
        return (
            <div className="py-8 text-center text-xs text-muted-foreground">
                当前筛选下没有带间隔的请求可画（首条请求没有上条、不算间隔）
            </div>
        );
    }

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="gap-hit">
            <div className="mb-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>● 跨轮 {num(summary.crossTurn.n)} 条 · 命中 {pct(summary.crossTurn.hitRate)}</span>
                <span>■ 同轮内 {num(summary.sameTurn.n)} 条 · 命中 {pct(summary.sameTurn.hitRate)}（散点采样画，统计全量）</span>
                <span>首条（无上条）：{num(summary.noGap)} 条（不进散点，见下方「首条」档）</span>
            </div>
            <div ref={boxRef} />
            <div className="mt-1 text-xs text-muted-foreground">
                点 y=单请求命中率（cacheRead/input）；折线 = 按 log 分箱的 token 加权命中率（ΣcacheRead/Σinput，与下方间隔档条图同口径）；
                首条与同轮内均计入统计。
            </div>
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
            <div className="text-right text-xs text-muted-foreground">token 加权命中率 · 条数 · 多付（与表格视图「冷却时间」表同一口径）</div>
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
            <div className="text-right text-xs text-muted-foreground">token 加权命中率 · 平均间隔（轮首 = 跨轮）</div>
        </div>
    );
}
