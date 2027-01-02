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
    money,
    num,
    pct,
    timeStr,
    type CostRow,
    type GapBin,
    type GapCauseRow,
    type GapTriggers,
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

function attrColorOf(pal: ReturnType<typeof paletteOf>, attr: CostAttr): string {
    return pal[attr];
}

function fmtTtl(ms: number): string {
    if (ms < 60_000) return `${String(Math.max(1, Math.round(ms / 1000)))}s`;
    if (ms < 3_600_000) return `${String(Math.round(ms / 60_000))}m`;
    if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
    return `${(ms / 86_400_000).toFixed(2)}d`;
}

/** 是否落在 gap 轴（分钟，log）的 domain [0.05, 20160] 里 —— 落不进的参考线不画 */
function inGapDomain(v: number | undefined): v is number {
    return v !== undefined && v >= 0.05 && v <= 20160;
}

export function GapHitChart({
    points,
    bins,
    attrCounts,
    sameTurnCount,
    noGap,
    triggers,
}: {
    /** 服务端降采样后的点（gapMin 一定非空且 > 0） */
    points: readonly CostRow[];
    bins: readonly GapBin[];
    attrCounts: Readonly<Record<string, number>>;
    sameTurnCount: number;
    noGap: number;
    /** 压缩触发快照（Work #350 u4）：TTL 参考线 + 当前 gap 位置 + 判定条件（后端同一份数据） */
    triggers?: GapTriggers;
}): React.ReactNode {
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
        () => points.map((r) => ({ ...r, gap: r.gapMin as number })),
        [points],
    );
    const pal = paletteOf();
    /** TTL 参考线 / 当前 gap 的 x（分钟，log 轴）—— 只画在轴范围内（[0.05, 20160]） */
    const ttlMin = triggers?.cacheTtl.ttlMs === undefined ? undefined : triggers.cacheTtl.ttlMs / 60_000;
    const nowGapMin =
        triggers?.cacheTtl.idleMs === undefined ? undefined : triggers.cacheTtl.idleMs / 60_000;

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (points.length === 0) {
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
                // TTL 参考线（Work #350 u4）：隔到这里就已经过期；当前 gap 的位置也标出来
                ...(inGapDomain(ttlMin)
                    ? [Plot.ruleX([ttlMin], { stroke: p.text, strokeWidth: 1.5, strokeDasharray: '4 3' })]
                    : []),
                ...(inGapDomain(nowGapMin)
                    ? [Plot.ruleX([nowGapMin], { stroke: p.provider, strokeWidth: 1.5, strokeDasharray: '1 3' })]
                    : []),
                Plot.dot(typed, { x: 'gap', y: 'hitRatio', fill: 'attr', r: 2.2, opacity: 0.55 }),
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
    }, [typed, bins, width, ttlMin, nowGapMin]);

    const ttlLegend =
        triggers === undefined ? null : (
            <div className="mb-1 text-xs text-muted-foreground" data-testid="gap-ttl-legend">
                {triggers.cacheTtl.ttlMs === undefined
                    ? 'TTL 未知'
                    : `TTL 参考线（${triggers.cacheTtl.ttlSource === 'fallback' ? '兜底' : '估计'} ${fmtTtl(triggers.cacheTtl.ttlMs)}）`}
                {triggers.cacheTtl.idleMs !== undefined ? ` · 当前 gap ${fmtTtl(triggers.cacheTtl.idleMs)}` : ''}
                {` · 判定条件：idle ≥ TTL 且上下文 ≥ ${String(Math.round(triggers.cacheTtl.minTokens / 1000))}k` +
                    `（当前 ${triggers.cacheTtl.tokens >= triggers.cacheTtl.minTokens ? '已' : '未'}达 ${String(Math.round(triggers.cacheTtl.minTokens / 1000))}k）`}
            </div>
        );

    if (typed.length === 0) {
        return (
            <div className="py-8 text-center text-xs text-muted-foreground">
                {ttlLegend}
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
        for (const r of typed) {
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
            {ttlLegend}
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

export function GapCauseBars({ data }: { data: readonly GapCauseRow[] }): React.ReactNode {
    const pal = paletteOf();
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
