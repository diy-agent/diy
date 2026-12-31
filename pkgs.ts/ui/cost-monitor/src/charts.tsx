// charts.tsx —— 花费分析的四张图（Observable Plot + 手写 SVG 归因流向）。
//
// 交互口径（2026-12-18 用户修过的三条，搬进 app 时一并改对）：
//   · 时序图的时间窗**左右两条边都能拖**，窗内可整体平移；
//   · 归因流向画成真正的「供应商 → 归因」带宽流（不是横条）；
//   · 下面三张图都能点选：散点点击选点 + 拖矩形框选区域；流向点带/节点按归因过滤；构成点柱按归因过滤。

import * as Plot from '@observablehq/plot';
import * as React from 'react';

import {
    ATTR_VAR,
    CLASS_LABEL,
    CLASS_ORDER,
    CLASS_VAR,
    KIND_VAR,
    aggregateByClass,
    aggregateFlowByClass,
    classHighlighted,
    highlightAlpha,
    isHighlighted,
    money,
    sampleRowsForPlot,
    num,
    pct,
    timeStr,
    usdTick,
    type CostClass,
    type HighlightTarget,
    type CostRow,
    type ScatterRegion,
} from './derive';
import type { CostAttr } from './types';

type PlotScale = { apply(value: unknown): number; invert(value: number): unknown };
type PlotSvg = SVGSVGElement & { scale?: (name: string) => PlotScale | undefined };

const FALLBACK_COLORS: Record<string, string> = {
    hit: '#0d9488',
    partial: '#f59e0b',
    miss: '#dc2626',
    provider: '#f59e0b',
    'known-reset': '#64748b',
    self: '#dc2626',
    unknown: '#94a3b8',
    text: '#94a3b8',
    grid: '#3f3f46',
    muted: '#27272a',
};

/** 从 :root 读 CSS 变量（真源：--destructive 红 / --warning 黄 / --chart-*）；读不到用兜底色（测试 / 未挂样式） */
export function paletteOf(): Record<CostAttr | 'partial' | 'miss' | 'text' | 'grid' | 'muted', string> {
    const read = (name: string, fallback: string): string => {
        if (typeof document === 'undefined') return fallback;
        const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return value === '' ? fallback : value;
    };
    const varOf = (varName: string, fallbackKey: string): string =>
        read(varName, FALLBACK_COLORS[fallbackKey] ?? '#94a3b8');
    return {
        hit: varOf(ATTR_VAR.hit, 'hit'),
        'known-reset': varOf(ATTR_VAR['known-reset'], 'known-reset'),
        self: varOf(ATTR_VAR.self, 'self'),
        provider: varOf(ATTR_VAR.provider, 'provider'),
        unknown: varOf(ATTR_VAR.unknown, 'unknown'),
        partial: varOf(KIND_VAR.partial, 'partial'),
        miss: varOf(KIND_VAR.miss, 'miss'),
        text: read('--muted-foreground', FALLBACK_COLORS.text ?? '#94a3b8'),
        grid: read('--border', FALLBACK_COLORS.grid ?? '#3f3f46'),
        muted: read('--muted', FALLBACK_COLORS.muted ?? '#27272a'),
    };
}

/** 归因细分（新能力分类）的颜色：从 `CLASS_VAR` 读 CSS 变量（读不到用灰） */
function classColorOf(cls: CostClass): string {
    if (typeof document === 'undefined') return '#64748b';
    const value = getComputedStyle(document.documentElement).getPropertyValue(CLASS_VAR[cls]).trim();
    return value === '' ? '#64748b' : value;
}

/** 容器宽度（ResizeObserver；首帧回退 720） */
function useWidth(ref: React.RefObject<HTMLDivElement | null>, fallback: number): number {
    const [width, setWidth] = React.useState(fallback);
    React.useEffect(() => {
        const el = ref.current;
        if (el === null) return;
        const apply = (): void => {
            const w = el.clientWidth;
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
    const svgs = [...root.querySelectorAll('svg')];
    if (svgs.length === 0) return root instanceof SVGSVGElement ? (root as PlotSvg) : null;
    // Plot 的图例会多带小 svg；主图是宽的那一个
    const main = svgs.reduce((a, b) => (Number(b.getAttribute('width')) > Number(a.getAttribute('width')) ? b : a));
    return main as PlotSvg;
}

function nearestRow(
    rows: readonly CostRow[],
    xs: PlotScale,
    ys: PlotScale,
    px: number,
    py: number,
    xOf: (r: CostRow) => number,
    maxDist = 18,
): CostRow | null {
    let best: CostRow | null = null;
    let bestDist = maxDist;
    for (const r of rows) {
        const d = Math.hypot(xs.apply(xOf(r)) - px, ys.apply(r.cost) - py);
        if (d < bestDist) {
            bestDist = d;
            best = r;
        }
    }
    return best;
}

export interface HoverInfo {
    readonly row: CostRow;
    /** 相对图表容器左上角的坐标（含 tooltip 偏移）；在 pointer 事件里预计算，渲染期不读 DOM / ref */
    readonly left: number;
    readonly top: number;
}

/** pointer 事件里把视口坐标换算成容器内坐标（+ 12 / - 12 避开指针） */
function hoverPosOf(host: HTMLDivElement | null, clientX: number, clientY: number): { left: number; top: number } {
    const rect = host?.getBoundingClientRect();
    return rect === undefined
        ? { left: clientX, top: clientY }
        : { left: clientX - rect.left + 12, top: clientY - rect.top - 12 };
}

/** 浮动 tooltip（图表内的点在 overlay 下，用 React 的 div 画；容器内 absolute 定位，不受祖先 translate 影响） */
function HoverTip({ info }: { info: HoverInfo | null }): React.ReactNode {
    if (info === null) return null;
    return (
        <div
            className="pointer-events-none absolute z-30 max-w-64 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
            style={{ left: info.left, top: info.top }}
            role="tooltip"
        >
            <div className="tabular-nums">
                #{info.row.id} · {timeStr(info.row.at)}
            </div>
            <div className="tabular-nums">
                命中率 {pct(info.row.hitRatio)} · 花费 {money(info.row.cost)}
            </div>
            <div className="text-muted-foreground">
                输入 {num(info.row.inputTokens)} · {CLASS_LABEL[info.row.cls]}
            </div>
        </div>
    );
}

// ---------- ① 时序 + 可拖两边的时间窗 ----------

export interface TimeChartProps {
    /** 供应商/模型过滤后的全量（不含时间窗过滤）：图上画全部点，窗只是叠层 */
    rows: readonly CostRow[];
    range: readonly [number, number] | null;
    onRangeChange: (range: readonly [number, number] | null) => void;
    selectedId: number | null;
    onSelect: (id: number | null) => void;
    /** 高亮的分类（只影响视觉，不过滤数据） */
    highlight?: HighlightTarget | null;
}

export function TimeChart({
    rows,
    range,
    onRangeChange,
    selectedId,
    onSelect,
    highlight = null,
}: TimeChartProps): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 900);
    const [geom, setGeom] = React.useState<{
        xs: PlotScale;
        ys: PlotScale;
        k: number;
        H: number;
        ML: number;
        MR: number;
        MT: number;
        MB: number;
    } | null>(null);
    const [preview, setPreview] = React.useState<readonly [number, number] | null>(null);
    const [ghost, setGhost] = React.useState<readonly [number, number] | null>(null);
    const [hover, setHover] = React.useState<HoverInfo | null>(null);
    const dragRef = React.useRef<{
        mode: 'create' | 'left' | 'right' | 'move';
        startPx: number;
        startT: number;
        moved: boolean;
        base: readonly [number, number] | null;
    } | null>(null);

    const H = 250;
    const ML = 58;
    const MR = 14;
    const MT = 10;
    const MB = 28;
    const tMin = rows.length > 0 ? rows[0]!.at : 0;
    const tMax = rows.length > 0 ? rows[rows.length - 1]!.at : 1;
    // 降采样画点（命中点太多；非命中全留 + 选中/高亮强制保留）—— 统计仍用全量 rows
    const shownRows = React.useMemo(
        () =>
            sampleRowsForPlot(rows, {
                maxHit: 3000,
                keep: (r) => r.id === selectedId || (highlight !== null && isHighlighted(r, highlight)),
            }),
        [rows, selectedId, highlight],
    );

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (rows.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const pal = paletteOf();
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
            x: { label: null, ticks: 6, tickFormat: '%m-%d %H:%M' },
            y: { type: 'log', label: '花费（USD，对数）', grid: true, labelArrow: null, tickFormat: usdTick },
            // 颜色 = **归因细分**（新能力分类：已知换段按语义拆开；2026-12-19 用户）
            color: {
                domain: [...CLASS_ORDER],
                range: CLASS_ORDER.map((c) => classColorOf(c)),
            },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: pal.text },
            marks: [
                Plot.ruleY([0.05], { stroke: pal.self, strokeDasharray: '3 3', opacity: 0.45 }),
                Plot.dot(shownRows, {
                    x: 'date',
                    y: 'cost',
                    fill: 'cls',
                    r: (d: CostRow) =>
                        d.id === selectedId ? 5 : highlight !== null && isHighlighted(d, highlight) ? 4 : 2,
                    opacity: (d: CostRow) => highlightAlpha(isHighlighted(d, highlight), highlight, 0.72),
                }),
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
        setGeom({ xs, ys, k, H, ML, MR, MT, MB });
    }, [shownRows, rows, width, selectedId, highlight, ML, MR, MT, MB]);

    // 卸载 / 重画时清掉悬浮
    React.useEffect(() => () => setHover(null), [rows]);

    const clampRange = (a: number, b: number): readonly [number, number] => {
        const lo = Math.max(tMin, Math.min(a, b));
        const hi = Math.min(tMax, Math.max(a, b));
        return [lo, hi];
    };

    const showRange = preview ?? range;
    // overlay 坐标（CSS px，原点 = plot 区左上角）↔ svg 坐标（含 margin，可能被 CSS 缩放 k 倍）
    const tOfPx = (px: number): number => (geom === null ? 0 : Number(geom.xs.invert(px / (geom.k || 1) + ML)));
    const pxOfT = (t: number): number => (geom === null ? 0 : (geom.xs.apply(new Date(t)) - ML) * (geom.k || 1));

    const plotW = Math.max(10, width - ML - MR);
    const plotH = H - MT - MB;

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        let mode: 'create' | 'left' | 'right' | 'move' = 'create';
        if (showRange !== null) {
            const l = pxOfT(showRange[0]);
            const r = pxOfT(showRange[1]);
            if (Math.abs(px - l) <= 8) mode = 'left';
            else if (Math.abs(px - r) <= 8) mode = 'right';
            else if (px > l && px < r) mode = 'move';
        }
        dragRef.current = {
            mode,
            startPx: px,
            startT: tOfPx(px),
            moved: false,
            base: showRange,
        };
        if (mode === 'left' || mode === 'right') {
            setPreview(showRange);
        }
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            /* 测试环境 / 旧浏览器没有 pointer capture */
        }
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const drag = dragRef.current;
        if (drag === null) {
            // hover 最近点
            const hit = nearestRow(shownRows, geom.xs, geom.ys, px / geom.k + ML, py / geom.k + MT, (r) => r.at);
            const pos = hoverPosOf(wrapRef.current, e.clientX, e.clientY);
            setHover(hit === null ? null : { row: hit, ...pos });
            return;
        }
        if (Math.abs(px - drag.startPx) > 3) drag.moved = true;
        if (!drag.moved) return;
        if (drag.mode === 'create') {
            setGhost([Math.min(drag.startPx, px), Math.max(drag.startPx, px)]);
            return;
        }
        const base = drag.base;
        if (base === null) return;
        const curT = tOfPx(px);
        if (drag.mode === 'left') {
            setPreview(clampRange(curT, base[1]));
        } else if (drag.mode === 'right') {
            setPreview(clampRange(base[0], curT));
        } else {
            const span = base[1] - base[0];
            const shift = curT - drag.startT;
            let a = base[0] + shift;
            let b = base[1] + shift;
            if (a < tMin) {
                a = tMin;
                b = tMin + span;
            }
            if (b > tMax) {
                b = tMax;
                a = tMax - span;
            }
            setPreview([a, b]);
        }
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        dragRef.current = null;
        setGhost(null);
        if (geom === null || drag === null) return;
        if (drag.mode === 'create') {
            if (drag.moved) {
                const rect = e.currentTarget.getBoundingClientRect();
                const px = e.clientX - rect.left;
                const a = tOfPx(Math.min(drag.startPx, px));
                const b = tOfPx(Math.max(drag.startPx, px));
                if (b - a >= 60_000) {
                    onRangeChange(clampRange(a, b));
                    setPreview(null);
                    return;
                }
            }
            // 单击：命中点 → 选中；空白 → 清除圈选
            const rect = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;
            const hit = nearestRow(shownRows, geom.xs, geom.ys, px / geom.k + ML, py / geom.k + MT, (r) => r.at);
            if (hit !== null) {
                onSelect(hit.id);
            } else if (range !== null) {
                onRangeChange(null);
                onSelect(null);
            }
            setPreview(null);
            return;
        }
        if (preview !== null) {
            onRangeChange(preview);
        }
        setPreview(null);
    };

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="time">
            <div ref={boxRef} />
            {geom !== null && (
                <div
                    className="absolute cursor-crosshair touch-none select-none"
                    style={{ left: ML, top: MT, width: plotW, height: plotH }}
                    data-testid="time-overlay"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerLeave={() => setHover(null)}
                >
                    {showRange !== null &&
                        (() => {
                            const l = Math.max(0, Math.min(plotW, pxOfT(showRange[0])));
                            const r = Math.max(0, Math.min(plotW, pxOfT(showRange[1])));
                            return (
                                <div
                                    className="absolute inset-y-0 border-x-2 border-primary bg-primary/10"
                                    style={{ left: l, width: Math.max(1, r - l) }}
                                    data-range-band
                                >
                                    <div
                                        className="absolute inset-y-0 -left-1 w-2 cursor-ew-resize bg-primary/40"
                                        data-handle="left"
                                        aria-label="拖动时间窗左边缘"
                                    />
                                    <div
                                        className="absolute inset-y-0 -right-1 w-2 cursor-ew-resize bg-primary/40"
                                        data-handle="right"
                                        aria-label="拖动时间窗右边缘"
                                    />
                                </div>
                            );
                        })()}
                    {ghost !== null && (
                        <div
                            className="pointer-events-none absolute inset-y-0 border-x border-primary bg-primary/10"
                            style={{ left: ghost[0], width: Math.max(1, ghost[1] - ghost[0]) }}
                        />
                    )}
                </div>
            )}
            <HoverTip info={hover} />
        </div>
    );
}

// ---------- ②a 散点诊断 + 矩形框选 ----------

export interface ScatterChartProps {
    rows: readonly CostRow[];
    region: ScatterRegion | null;
    onRegionChange: (region: ScatterRegion | null) => void;
    selectedId: number | null;
    onSelect: (id: number | null) => void;
    /** 高亮的分类（只影响视觉，不过滤数据） */
    highlight?: HighlightTarget | null;
}

export function ScatterChart({
    rows,
    region,
    onRegionChange,
    selectedId,
    onSelect,
    highlight = null,
}: ScatterChartProps): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 360);
    const [geom, setGeom] = React.useState<{
        xs: PlotScale;
        ys: PlotScale;
        k: number;
        ML: number;
        MR: number;
        MT: number;
        MB: number;
    } | null>(null);
    const [ghost, setGhost] = React.useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
    const [hover, setHover] = React.useState<HoverInfo | null>(null);
    const dragRef = React.useRef<{ x0: number; y0: number; moved: boolean } | null>(null);

    const H = 270;
    const ML = 52;
    const MR = 10;
    const MT = 8;
    const MB = 34;

    // 降采样画点（命中点太多；非命中全留 + 选中/高亮强制保留）；框选/统计仍按全量 rows
    const shownRows = React.useMemo(
        () =>
            sampleRowsForPlot(rows, {
                maxHit: 3000,
                keep: (r) => r.id === selectedId || (highlight !== null && isHighlighted(r, highlight)),
            }),
        [rows, selectedId, highlight],
    );

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (rows.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const pal = paletteOf();
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: ML,
            marginRight: MR,
            marginTop: MT,
            marginBottom: MB,
            x: {
                label: '缓存命中率',
                domain: [0, 1],
                ticks: [0, 0.25, 0.5, 0.75, 1],
                tickFormat: (d: number) => `${Math.round(d * 100)}%`,
            },
            y: { type: 'log', label: '单请求花费（USD）', grid: true, tickFormat: usdTick },
            color: { domain: ['hit', 'partial', 'miss'], range: [pal.hit, pal.partial, pal.miss] },
            r: { range: [1.5, 6] },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: pal.text },
            marks: [
                Plot.dot(shownRows, {
                    x: 'hitRatio',
                    y: 'cost',
                    fill: 'hitKind',
                    r: 'inputTokens',
                    opacity: (d: CostRow) => highlightAlpha(isHighlighted(d, highlight), highlight, 0.45),
                }),
                ...(highlight === null
                    ? []
                    : [
                          Plot.dot(
                              rows.filter((r) => isHighlighted(r, highlight)),
                              { x: 'hitRatio', y: 'cost', fill: 'hitKind', r: 4, stroke: pal.text, strokeWidth: 1.5 },
                          ),
                      ]),
                ...(selectedId === null
                    ? []
                    : [
                          Plot.dot(
                              rows.filter((r) => r.id === selectedId),
                              { x: 'hitRatio', y: 'cost', fill: 'none', stroke: pal.text, strokeWidth: 2, r: 7 },
                          ),
                      ]),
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
        setGeom({ xs, ys, k, ML, MR, MT, MB });
    }, [shownRows, rows, width, selectedId, highlight, ML, MR, MT, MB]);

    const plotW = Math.max(10, width - ML - MR);
    const plotH = H - MT - MB;

    const pxOf = (x: number): number => (geom === null ? 0 : (geom.xs.apply(x) - ML) / (geom.k || 1));
    const pyOf = (y: number): number => (geom === null ? 0 : (geom.ys.apply(y) - MT) / (geom.k || 1));

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        dragRef.current = { x0: e.clientX - rect.left, y0: e.clientY - rect.top, moved: false };
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            /* ignore */
        }
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const drag = dragRef.current;
        if (drag === null) {
            const hit = nearestRow(shownRows, geom.xs, geom.ys, px / geom.k + ML, py / geom.k + MT, (r) => r.hitRatio);
            const pos = hoverPosOf(wrapRef.current, e.clientX, e.clientY);
            setHover(hit === null ? null : { row: hit, ...pos });
            return;
        }
        if (Math.abs(px - drag.x0) > 3 || Math.abs(py - drag.y0) > 3) drag.moved = true;
        if (drag.moved) setGhost({ x0: drag.x0, y0: drag.y0, x1: px, y1: py });
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        dragRef.current = null;
        setGhost(null);
        if (geom === null || drag === null) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        if (drag.moved) {
            const svgX = (v: number): number => v / geom.k + ML;
            const svgY = (v: number): number => v / geom.k + MT;
            const xa = Number(geom.xs.invert(svgX(Math.min(drag.x0, px))));
            const xb = Number(geom.xs.invert(svgX(Math.max(drag.x0, px))));
            const ya = Number(geom.ys.invert(svgY(Math.max(drag.y0, py))));
            const yb = Number(geom.ys.invert(svgY(Math.min(drag.y0, py))));
            if (Math.abs(px - drag.x0) >= 4 && Math.abs(py - drag.y0) >= 4) {
                onRegionChange({
                    x0: Math.max(0, Math.min(1, Math.min(xa, xb))),
                    x1: Math.max(0, Math.min(1, Math.max(xa, xb))),
                    y0: Math.min(ya, yb),
                    y1: Math.max(ya, yb),
                });
                return;
            }
        }
        // 单击：点中选点；点空白清除框选
        const hit = nearestRow(shownRows, geom.xs, geom.ys, px / geom.k + ML, py / geom.k + MT, (r) => r.hitRatio, 16);
        if (hit !== null) onSelect(hit.id);
        else if (region !== null) onRegionChange(null);
    };

    return (
        <div ref={wrapRef} className="relative w-full" data-chart="scatter">
            <div ref={boxRef} />
            {geom !== null && (
                <div
                    className="absolute cursor-crosshair touch-none select-none"
                    style={{ left: ML, top: MT, width: plotW, height: plotH }}
                    data-testid="scatter-overlay"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerLeave={() => setHover(null)}
                >
                    {region !== null && (
                        <div
                            className="pointer-events-none absolute border border-primary bg-primary/10"
                            style={{
                                left: Math.max(0, Math.min(plotW, pxOf(region.x0))),
                                top: Math.max(0, Math.min(plotH, pyOf(region.y1))),
                                width: Math.max(1, Math.abs(pxOf(region.x1) - pxOf(region.x0))),
                                height: Math.max(1, Math.abs(pyOf(region.y0) - pyOf(region.y1))),
                            }}
                            data-region-rect
                        />
                    )}
                    {ghost !== null && (
                        <div
                            className="pointer-events-none absolute border border-primary bg-primary/10"
                            style={{
                                left: Math.min(ghost.x0, ghost.x1),
                                top: Math.min(ghost.y0, ghost.y1),
                                width: Math.abs(ghost.x1 - ghost.x0),
                                height: Math.abs(ghost.y1 - ghost.y0),
                            }}
                        />
                    )}
                </div>
            )}
            <HoverTip info={hover} />
        </div>
    );
}

// ---------- ②b 归因流向（供应商 → 归因，真带宽流） ----------

export interface FlowChartProps {
    rows: readonly CostRow[];
    cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null;
    onCatChange: (cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null) => void;
    /** 高亮的分类（只影响视觉，不过滤数据） */
    highlight?: HighlightTarget | null;
}

export function FlowChart({ rows, cat, onCatChange, highlight = null }: FlowChartProps): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 380);
    const [hover, setHover] = React.useState<{
        text: string;
        left: number;
        top: number;
    } | null>(null);
    // 右轴 = **归因细分**（新能力分类；2026-12-19 用户）：已知换段按语义拆开
    const agg = React.useMemo(() => aggregateFlowByClass(rows), [rows]);
    const H = 270;
    const LEFT = 88;
    const RIGHT = 132;
    const TOP = 10;
    const BOTTOM = 10;
    const NODE_W = 12;
    const total = agg.links.reduce((a, l) => a + l.cost, 0);

    if (agg.links.length === 0) {
        return <p className="py-10 text-center text-xs text-muted-foreground">当前范围 / 过滤下没有请求</p>;
    }

    const layoutColumn = <T extends { cost: number }>(
        items: readonly T[],
        gap: number,
    ): Array<T & { y0: number; y1: number }> => {
        const avail = H - TOP - BOTTOM - gap * Math.max(0, items.length - 1);
        const sum = items.reduce((a, i) => a + i.cost, 0) || 1;
        let y = TOP;
        return items.map((item) => {
            const h = Math.max(1, (item.cost / sum) * avail);
            const out = { ...item, y0: y, y1: y + h };
            y += h + gap;
            return out;
        });
    };

    const provNodes = layoutColumn(agg.providers, 8);
    const classNodes = layoutColumn(agg.classes, 8);
    // 按「供应商顺序 → 归因细分顺序」排带子：分流/合流时各段不交叉错位
    const orderedLinks = [...agg.links].sort((a, b) => {
        const pa =
            provNodes.findIndex((n) => n.name === a.provider) - provNodes.findIndex((n) => n.name === b.provider);
        if (pa !== 0) return pa;
        return classNodes.findIndex((n) => n.cls === a.cls) - classNodes.findIndex((n) => n.cls === b.cls);
    });
    const provNode = new Map(provNodes.map((n) => [n.name, n]));
    const classNode = new Map(classNodes.map((n) => [n.cls, n]));
    const provCursor = new Map<string, number>();
    const classCursor = new Map<string, number>();
    const x1 = LEFT;
    const x2 = Math.max(x1 + 20, width - RIGHT);

    const ribbons = orderedLinks.flatMap((l) => {
        const pn = provNode.get(l.provider);
        const cn = classNode.get(l.cls);
        if (pn === undefined || cn === undefined) return [];
        const pScale = (pn.y1 - pn.y0) / (pn.cost || 1);
        const cScale = (cn.y1 - cn.y0) / (cn.cost || 1);
        const pStart = provCursor.get(l.provider) ?? pn.y0;
        const cStart = classCursor.get(l.cls) ?? cn.y0;
        const ph = Math.max(0.5, l.cost * pScale);
        const ch = Math.max(0.5, l.cost * cScale);
        provCursor.set(l.provider, pStart + ph);
        classCursor.set(l.cls, cStart + ch);
        const py0 = pStart;
        const py1 = pStart + ph;
        const cy0 = cStart;
        const cy1 = cStart + ch;
        const xm = (x1 + x2) / 2;
        const d =
            `M ${x1} ${py0} C ${xm} ${py0}, ${xm} ${cy0}, ${x2} ${cy0} ` +
            `L ${x2} ${cy1} C ${xm} ${cy1}, ${xm} ${py1}, ${x1} ${py1} Z`;
        const active = cat !== null && cat.field === 'class' && cat.value === l.cls;
        return [
            {
                l,
                d,
                active,
                color: classColorOf(l.cls),
                onClick: () => onCatChange(active ? null : { field: 'class', value: l.cls }),
            },
        ];
    });

    return (
        <div ref={wrapRef} className="relative w-full">
            <svg width={width} height={H} role="img" aria-label="供应商到归因的花费流向" data-testid="flow-svg">
                {ribbons.map((r, i) => (
                    <path
                        key={`${r.l.provider}-${r.l.cls}-${String(i)}`}
                        data-flow-link={r.l.cls}
                        d={r.d}
                        style={{ fill: r.color }}
                        fillOpacity={
                            highlight === null
                                ? r.active
                                    ? 0.7
                                    : 0.35
                                : classHighlighted(r.l.cls, highlight)
                                  ? r.active
                                      ? 0.75
                                      : 0.55
                                  : 0.1
                        }
                        stroke="none"
                        className="cursor-pointer"
                        onClick={r.onClick}
                        onPointerMove={(e) =>
                            setHover({
                                text: `${r.l.provider} → ${CLASS_LABEL[r.l.cls]} · ${money(r.l.cost)} · ${String(r.l.n)} 次`,
                                ...hoverPosOf(wrapRef.current, e.clientX, e.clientY),
                            })
                        }
                        onPointerLeave={() => setHover(null)}
                    >
                        <title>
                            {r.l.provider} → {CLASS_LABEL[r.l.cls]}：{money(r.l.cost)}（多付 {money(r.l.wasted)} ·{' '}
                            {r.l.n} 次）
                        </title>
                    </path>
                ))}
                {provNodes.map((p) => {
                    const active = cat !== null && cat.field === 'provider' && cat.value === p.name;
                    return (
                        <g key={p.name}>
                            <rect
                                x={LEFT - NODE_W}
                                y={p.y0}
                                width={NODE_W}
                                height={Math.max(1, p.y1 - p.y0)}
                                style={{ fill: 'var(--muted-foreground)' }}
                                opacity={active ? 1 : 0.55}
                                className="cursor-pointer"
                                onClick={() => onCatChange(active ? null : { field: 'provider', value: p.name })}
                            >
                                <title>
                                    {p.name}：{money(p.cost)} · 点击按供应商过滤
                                </title>
                            </rect>
                            <text
                                x={LEFT - NODE_W - 6}
                                y={p.y0 + Math.max(8, Math.min(12, (p.y1 - p.y0) / 2 + 3))}
                                textAnchor="end"
                                fontSize={10}
                                style={{ fill: 'var(--muted-foreground)' }}
                            >
                                {p.name}
                            </text>
                        </g>
                    );
                })}
                {classNodes.map((a) => {
                    const active = cat !== null && cat.field === 'class' && cat.value === a.cls;
                    return (
                        <g key={a.cls}>
                            <rect
                                x={x2}
                                y={a.y0}
                                width={NODE_W}
                                height={Math.max(1, a.y1 - a.y0)}
                                style={{ fill: classColorOf(a.cls) }}
                                opacity={
                                    highlight === null
                                        ? active
                                            ? 1
                                            : 0.85
                                        : classHighlighted(a.cls, highlight)
                                          ? 1
                                          : 0.15
                                }
                                className="cursor-pointer"
                                onClick={() => onCatChange(active ? null : { field: 'class', value: a.cls })}
                            >
                                <title>
                                    {CLASS_LABEL[a.cls]}：{money(a.cost)} · 点击按归因细分过滤
                                </title>
                            </rect>
                            <text
                                x={x2 + NODE_W + 4}
                                y={a.y0 + Math.max(8, Math.min(12, (a.y1 - a.y0) / 2 + 3))}
                                fontSize={10}
                                style={{ fill: 'var(--muted-foreground)' }}
                            >
                                {CLASS_LABEL[a.cls]} · {total > 0 ? pct(a.cost / total) : '—'}
                            </text>
                        </g>
                    );
                })}
            </svg>
            {hover !== null && (
                <div
                    className="pointer-events-none absolute z-30 max-w-64 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
                    style={{ left: hover.left, top: hover.top }}
                >
                    {hover.text}
                </div>
            )}
        </div>
    );
}

// ---------- ②c 花费构成（按归因，可点柱过滤） ----------

export interface CompositionChartProps {
    rows: readonly CostRow[];
    cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null;
    onCatChange: (cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null) => void;
    /** 高亮的分类（只影响视觉，不过滤数据） */
    highlight?: HighlightTarget | null;
    /** 点图例 → 高亮/取消该分类（可选） */
    onHighlight?: (cls: CostClass) => void;
}

export function CompositionChart({
    rows,
    cat,
    onCatChange,
    highlight = null,
    onHighlight,
}: CompositionChartProps): React.ReactNode {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const boxRef = React.useRef<HTMLDivElement | null>(null);
    const width = useWidth(wrapRef, 340);
    // 按**归因细分**（新能力分类；2026-12-19 用户）—— 已知换段按语义拆开
    const agg = React.useMemo(() => aggregateByClass(rows), [rows]);
    const [geom, setGeom] = React.useState<{
        xs: PlotScale;
        ys: PlotScale;
        k: number;
        plotWidth: number;
    } | null>(null);
    const H = 270;

    React.useEffect(() => {
        const box = boxRef.current;
        if (box === null) return;
        if (agg.length === 0) {
            box.replaceChildren();
            setGeom(null);
            return;
        }
        const pal = paletteOf();
        const domain = CLASS_ORDER.filter((c) => agg.some((g) => g.cls === c));
        const svg = Plot.plot({
            width,
            height: H,
            marginLeft: 46,
            marginRight: 12,
            marginTop: 8,
            marginBottom: 70,
            x: { label: '归因细分', domain: [...domain], tickFormat: (d: string) => CLASS_LABEL[d as CostClass] },
            y: { label: '花费 USD', grid: true, tickFormat: usdTick },
            color: { domain: [...domain], range: domain.map((c) => classColorOf(c)) },
            style: { fontFamily: 'inherit', fontSize: '11px', background: 'transparent', color: pal.text },
            marks: [
                Plot.barY(agg, {
                    x: 'cls',
                    y: 'cost',
                    fill: 'cls',
                    rx: 2,
                    opacity: (d: (typeof agg)[number]) =>
                        highlight === null ? 1 : classHighlighted(d.cls, highlight) ? 1 : 0.15,
                    title: (d: (typeof agg)[number]) =>
                        `${CLASS_LABEL[d.cls]} · ${money(d.cost)} · ${String(d.n)} 次请求 · 多付 ${money(d.wasted)}`,
                }),
                Plot.text(agg, {
                    x: 'cls',
                    y: 'cost',
                    text: (d: (typeof agg)[number]) => money(d.cost),
                    dy: -6,
                    fontSize: 10,
                    fill: pal.text,
                    opacity: (d: (typeof agg)[number]) =>
                        highlight === null ? 1 : classHighlighted(d.cls, highlight) ? 1 : 0.25,
                }),
            ],
        }) as unknown as PlotSvg;
        box.replaceChildren(svg);
        const mainSvg = findMainSvg(svg);
        if (mainSvg === null) return;
        const xs = mainSvg.scale?.('x');
        const ys = mainSvg.scale?.('y');
        if (xs === undefined || ys === undefined) return;
        const r = mainSvg.getBoundingClientRect();
        const svgW = Number(mainSvg.getAttribute('width')) || width;
        setGeom({
            xs,
            ys,
            k: r.width > 0 ? r.width / svgW : 1,
            plotWidth: Math.max(1, width - 46 - 12),
        });
    }, [agg, width, H, highlight]);

    // Plot 的 rect 上 `__data__` 是序号不是数据行（0.6.19 实测），所以用坐标命中：
    // 把点击点换回 svg 坐标，落在哪根柱的 band 与高度范围里就选哪个归因。
    const onClick = (e: React.MouseEvent<HTMLDivElement>): void => {
        if (geom === null) return;
        const r = boxRef.current?.getBoundingClientRect();
        if (r === undefined) return;
        const px = (e.clientX - r.left) / (geom.k || 1);
        const py = (e.clientY - r.top) / (geom.k || 1);
        const ys0 = geom.ys.apply(0);
        for (const g of agg) {
            const cx = geom.xs.apply(g.cls);
            const top = geom.ys.apply(g.cost);
            const band = geom.plotWidth / Math.max(1, agg.length);
            const halfW = Math.max(8, band / 2);
            if (Math.abs(px - cx) <= halfW && py >= Math.min(top, ys0) - 2 && py <= Math.max(top, ys0) + 2) {
                const active = cat !== null && cat.field === 'class' && cat.value === g.cls;
                onCatChange(active ? null : { field: 'class', value: g.cls });
                return;
            }
        }
    };

    return (
        <div ref={wrapRef} className="relative w-full">
            <div ref={boxRef} className="cursor-pointer" data-testid="comp-box" onClick={onClick} />
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {agg.map((g) => {
                    const on = classHighlighted(g.cls, highlight);
                    const content = (
                        <>
                            <i
                                className="inline-block size-2 rounded-full"
                                style={{ background: classColorOf(g.cls) }}
                            />
                            {CLASS_LABEL[g.cls]}
                        </>
                    );
                    const style = highlight === null ? undefined : { opacity: on ? 1 : 0.4 };
                    return onHighlight === undefined ? (
                        <span key={g.cls} className="inline-flex items-center gap-1" style={style}>
                            {content}
                        </span>
                    ) : (
                        <button
                            key={g.cls}
                            type="button"
                            data-testid={`cost-comp-legend-${g.cls}`}
                            className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-px hover:bg-accent/60"
                            style={style}
                            onClick={() => onHighlight(g.cls)}
                        >
                            {content}
                        </button>
                    );
                })}
            </div>
        </div>
    );
}
