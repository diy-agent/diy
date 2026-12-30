// gap-charts.tsx —— 冷却时间 × 缓存关系图（2026-12-31；口径按用户纠偏重写）。
//
// 口径（重要，2026-12-31 用户纠偏）：
//   · **跨轮 / 同轮不是本质分类**：缓存头（前缀）是一样的，新用户消息只是追加 ——
//     理论上跨轮和同轮的一次请求没区别；区别只在「**隔久了**（服务商 TTL 过期）」和「**前缀被换段**（压缩等）」这两个时间点。
//   · 因此 x 轴只有「距上条请求的间隔 gapMin（分钟，log）」（同轮内自然落在左侧秒级区），
//     点颜色 = **归因**（hit / provider=前缀没变却没命中（多为隔久 TTL 过期） / known-reset=前缀合法换段（压缩/工具/模型/help 变） / self=我们破坏前缀 bug / unknown）。
//   · 命中率两种，图注写明：
//       - 散点 y = **单请求命中率**（该请求 cacheRead / input）；
//       - 折线 / 条图 = **token 加权命中率**（ΣcacheRead / Σinput）—— 和「按间隔档」条图、表格视图「冷却时间」表同一口径。
//   · 「首条（无上条请求）」没有间隔，不进散点，单独报数，保留在「首条」档。

import * as Plot from '@observablehq/plot';
import * as React from 'react';

import { paletteOf } from './charts';
import {
    GAP_BUCKET_LABEL,
    GAP_BUCKET_ORDER,
    gapBucketOf,
    money,
    num,
    pct,
    timeStr,
    type CostRow,
} from './derive';
import type { CostAttr } from './types';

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

/** 归因顺序与中文说明（图例 / 颜色） */
const ATTR_ORDER_UI: readonly CostAttr[] = ['hit', 'provider', 'known-reset', 'self', 'unknown'];
const ATTR_NOTE: Record<CostAttr, string> = {
    hit: '命中',
    provider: '服务商侧（前缀没变却没命中 = 多为隔久 TTL 过期）',
    'known-reset': '前缀合法换段（压缩 / 工具 / 模型 / help 变）',
    self: '我们破坏前缀（bug）',
    unknown: '未知（无 manifest 可比）',
};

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
            x: Math.sqrt(Math.max(from, 0.01) * to),
            from,
            to,
            n: slice.length,
            hitRate: input > 0 ? cacheRead / input : 0,
            wasted,
        });
    }
    return out;
}

function attrColorOf(pal: ReturnType<typeof paletteOf>, attr: CostAttr): string {
    return pal[attr];
}

export function GapHitChart({ rows }: { rows: readonly CostRow[] }): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useBoxWidth(wrapRef, 720);
    const [geom, setGeom] = React.useState<{
        xs: PlotScale;
        ys: PlotScale;
        k: number;
        ML: number;
        MT: number;
    } | null>(null);
    const [hover, setHover] = React.useState<{
        d: CostRow & { gap: number };
        left: number;
        top: number;
    } | null>(null);

    const H = 300;
    const ML = 66;
    const MR = 16;
    const MT = 10;
    const MB = 42;

    const typed = React.useMemo(
        () => rows.filter((r) => r.gapMin !== null && r.gapMin > 0).map((r) => ({ ...r, gap: r.gapMin as number })),
        [rows],
    );
    // 命中点太多 → 等距采样到 ≤4000；非命中（miss/未知）全画（那才是要看的）
    const plotPoints = React.useMemo(() => {
        const miss = typed.filter((r) => r.hitKind !== 'hit');
        const hit = typed.filter((r) => r.hitKind === 'hit');
        const step = Math.max(1, Math.ceil(hit.length / 4000));
        return [...miss, ...hit.filter((_, i) => i % step === 0)];
    }, [typed]);
    const bins = React.useMemo(() => gapBins(typed), [typed]);
    const noGap = React.useMemo(() => rows.filter((r) => r.gapMin === null).length, [rows]);
    const sameTurnCount = React.useMemo(() => rows.filter((r) => r.sameTurn).length, [rows]);
    const attrCounts = React.useMemo(() => {
        const acc: Record<string, number> = {};
        for (const r of typed) acc[r.attr] = (acc[r.attr] ?? 0) + 1;
        return acc;
    }, [typed]);
    const pal = paletteOf();

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (typed.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const p = paletteOf();
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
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
            color: {
                domain: [...ATTR_ORDER_UI],
                range: ATTR_ORDER_UI.map((a) => attrColorOf(p, a)),
            },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: p.text },
            marks: [
                Plot.dot(plotPoints, { x: 'gap', y: 'hitRatio', fill: 'attr', r: 2.2, opacity: 0.55 }),
                Plot.line(bins, { x: 'x', y: 'hitRate', stroke: p.text, strokeWidth: 2 }),
                Plot.dot(bins, { x: 'x', y: 'hitRate', fill: p.text, stroke: 'white', strokeWidth: 1, r: 3 }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        const mainSvg = findMainSvg(svg);
        if (mainSvg === null) return;
        const xs = mainSvg.scale?.('x');
        const ys = mainSvg.scale?.('y');
        if (xs === undefined || ys === undefined) return;
        const rect = mainSvg.getBoundingClientRect();
        const attrW = Number(mainSvg.getAttribute('width')) || rect.width || width;
        const k = attrW > 0 && rect.width > 0 ? rect.width / attrW : 1;
        setGeom({ xs, ys, k, ML, MT });
    }, [typed, plotPoints, bins, width]);

    if (typed.length === 0) {
        return (
            <div className="py-8 text-center text-xs text-muted-foreground">
                当前筛选下没有带间隔的请求可画（首条请求没有上条、不算间隔）
            </div>
        );
    }

    const plotW = Math.max(10, width - ML - MR);
    const plotH = H - MT - MB;

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const sx = px / (geom.k || 1) + ML;
        const sy = py / (geom.k || 1) + MT;
        let best: (CostRow & { gap: number }) | null = null;
        let bestD = Number.POSITIVE_INFINITY;
        for (const r of plotPoints) {
            const dx = Number(geom.xs.apply(r.gap)) - sx;
            const dy = Number(geom.ys.apply(r.hitRatio)) - sy;
            const d = dx * dx + dy * dy;
            if (d < bestD) {
                bestD = d;
                best = r;
            }
        }
        if (best === null || bestD > 18 * 18) {
            setHover(null);
            return;
        }
        setHover({ d: best, left: px + 12, top: py + 12 });
    };

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="gap-hit">
            {/* 颜色图例（归因） */}
            <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {ATTR_ORDER_UI.filter((a) => (attrCounts[a] ?? 0) > 0).map((a) => (
                    <span key={a} className="inline-flex items-center gap-1" title={ATTR_NOTE[a]}>
                        <i className="inline-block size-2 rounded-full" style={{ background: attrColorOf(pal, a) }} />
                        {a === 'hit'
                            ? '命中'
                            : a === 'provider'
                              ? '服务商侧（隔久过期）'
                              : a === 'known-reset'
                                ? '前缀换段（压缩等）'
                                : a === 'self'
                                  ? '我们破坏前缀（bug）'
                                  : '未知'}
                        <span className="tabular-nums">{num(attrCounts[a] ?? 0)}</span>
                    </span>
                ))}
            </div>
            <div ref={boxRef} />
            {geom !== null ? (
                <div
                    className="absolute cursor-crosshair"
                    style={{ left: ML, top: MT, width: plotW, height: plotH }}
                    data-testid="gap-hit-overlay"
                    onPointerMove={onPointerMove}
                    onPointerLeave={() => setHover(null)}
                />
            ) : null}
            {hover !== null ? (
                <div
                    role="tooltip"
                    className="pointer-events-none absolute z-50 w-max max-w-72 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
                    style={{ left: hover.left, top: hover.top }}
                >
                    <div className="tabular-nums">
                        {timeStr(hover.d.at)} · 间隔 {gapTick(hover.d.gap)} · 命中率 {pct(hover.d.hitRatio)} · {money(hover.d.cost)}
                    </div>
                    <div className="text-muted-foreground">
                        {ATTR_NOTE[hover.d.attr]} · {hover.d.modelKey ?? ''}
                    </div>
                </div>
            ) : null}
            <div className="mt-1 text-xs text-muted-foreground">
                点 y=单请求命中率（cacheRead/input），颜色=归因（{ATTR_NOTE.provider}；{ATTR_NOTE['known-reset']}）；
                折线=按 log 分箱的 token 加权命中率（ΣcacheRead/Σinput）。hover 点看详情。
                跨轮/同轮不分类（缓存头一样）——同轮内自然落在左侧秒级区（{num(sameTurnCount)} 条）；首条（无上条）{num(noGap)} 条不进散点。
            </div>
        </div>
    );
}

interface CauseCell {
    readonly n: number;
    readonly wasted: number;
}

/** 按间隔档 × 归因：每一档的多付构成（谁吃掉了钱：隔久过期 provider / 换段 known-reset / bug self） */
export function GapCauseBars({ rows }: { rows: readonly CostRow[] }): React.ReactNode {
    const pal = paletteOf();
    const data = React.useMemo(() => {
        const acc = new Map<string, Map<CostAttr, CauseCell>>();
        for (const r of rows) {
            const b = gapBucketOf(r);
            let m = acc.get(b);
            if (m === undefined) {
                m = new Map();
                acc.set(b, m);
            }
            const cur = m.get(r.attr) ?? { n: 0, wasted: 0 };
            m.set(r.attr, { n: cur.n + 1, wasted: cur.wasted + (r.wasted ?? 0) });
        }
        return GAP_BUCKET_ORDER.map((bucket) => {
            const m = acc.get(bucket) ?? new Map<CostAttr, CauseCell>();
            const cells = ATTR_ORDER_UI.filter((a) => a !== 'hit')
                .map((a) => ({ attr: a, ...(m.get(a) ?? { n: 0, wasted: 0 }) }))
                .filter((c) => c.n > 0);
            const wasted = cells.reduce((s, c) => s + c.wasted, 0);
            return { bucket, cells, wasted };
        }).filter((x) => x.cells.length > 0);
    }, [rows]);
    const maxWasted = Math.max(1e-9, ...data.map((d) => d.wasted));
    if (data.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">没有非命中的多付可拆</div>;
    }
    return (
        <div className="space-y-1.5" data-testid="gap-cause-bars">
            <div className="grid grid-cols-12 items-center gap-2 border-b border-border pb-1 text-xs text-muted-foreground">
                <div className="col-span-3">间隔档</div>
                <div className="col-span-9">多付（未命中多花的钱）按归因拆分 · 金额（条数）</div>
            </div>
            {data.map((d) => (
                <div key={d.bucket} className="grid grid-cols-12 items-center gap-2 text-xs">
                    <div className="col-span-3 truncate text-muted-foreground" title={GAP_BUCKET_LABEL[d.bucket]}>
                        {GAP_BUCKET_LABEL[d.bucket]}
                    </div>
                    <div className="col-span-9">
                        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
                            {d.cells.map((c) => {
                                const w = (c.wasted / maxWasted) * 100;
                                return (
                                    <div
                                        key={c.attr}
                                        style={{ width: `${String(w)}%`, background: attrColorOf(pal, c.attr) }}
                                        title={`${ATTR_NOTE[c.attr]}：${String(c.n)} 条 · 多付 ${money(c.wasted)}`}
                                    />
                                );
                            })}
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                            {d.cells.map((c) => (
                                <span key={c.attr} className="tabular-nums">
                                    {c.attr === 'provider' ? '过期' : c.attr === 'known-reset' ? '换段' : c.attr === 'self' ? 'bug' : '未知'}{' '}
                                    {money(c.wasted)}（{num(c.n)}）
                                </span>
                            ))}
                        </div>
                    </div>
                </div>
            ))}
            <div className="text-right text-xs text-muted-foreground">条宽 = 多付金额（同色块归一），颜色 = 归因</div>
        </div>
    );
}
