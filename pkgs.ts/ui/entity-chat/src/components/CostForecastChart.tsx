// CostForecastChart —— 上下文面板里的「历史每请求花费柱状图 + 压缩/不压缩预估虚柱」。
//
// 2026-12-17 用户：历史花费改成柱状图，**每个请求一根柱子**、纵轴标注金额刻度、
// hover 显示实际花钱明细；末尾用不同颜色的**虚柱**画压缩/不压缩的预估成本。
// 为什么手写 SVG：340px 面板里反复开关，引图表库不划算；颜色走语义变量（chart-1/2/3）。

import * as React from 'react';

import { moneyText, type CompactCostForecast } from '@diy-agent/chat-core';

import type { TurnRequestView } from './TraceLedger';

const WIDTH = 300;
const HEIGHT = 120;
/** 左侧留白给纵轴金额刻度（text-xs 12px，`$0.0918` 这种最长 ~45px） */
const PLOT_LEFT = 48;
const PLOT_RIGHT = 296;
const PLOT_TOP = 20;
const PLOT_BOTTOM = 98;
/** 右侧留给两根预估虚柱的固定宽度（不随历史柱数变窄，标签才放得下） */
const FORECAST_AREA = 84;
const HISTORY_RIGHT = PLOT_RIGHT - FORECAST_AREA;
/** 最多画多少个历史请求柱（面板宽度有限，取最近一截） */
const MAX_BARS = 32;

export interface RequestCostPoint {
    id: number;
    at: number;
    cost: number;
    modelKey: string | null;
    kind: 'main' | 'vision';
    turn: number;
    step: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number | null;
    durationMs: number | null;
    status: string | null;
}

/** 从 `/api/traces/requests` 的行里取有金额、按时间升序的最近一截（一个请求一个点） */
export function requestCostPoints(rows: readonly TurnRequestView[]): RequestCostPoint[] {
    return rows
        .flatMap((row) =>
            typeof row.cost === 'number' && Number.isFinite(row.cost)
                ? [
                      {
                          id: row.id,
                          at: row.at,
                          cost: row.cost,
                          modelKey: row.modelKey,
                          kind: row.kind,
                          turn: row.turn,
                          step: row.step,
                          inputTokens: row.inputTokens,
                          outputTokens: row.outputTokens,
                          cacheReadTokens: row.cacheReadTokens,
                          durationMs: row.durationMs,
                          status: row.status,
                      },
                  ]
                : [],
        )
        .sort((a, b) => a.at - b.at || a.id - b.id)
        .slice(-MAX_BARS);
}

function yOf(value: number, max: number): number {
    const plotHeight = PLOT_BOTTOM - PLOT_TOP;
    if (max <= 0) return PLOT_BOTTOM;
    return PLOT_TOP + (1 - Math.min(1, value / max)) * plotHeight;
}

function rangeOf(forecast: CompactCostForecast): { lo: number; hi: number } | undefined {
    const { cached, uncached } = forecast;
    if (cached === undefined && uncached === undefined) return undefined;
    const lo = cached ?? uncached ?? 0;
    const hi = uncached ?? cached ?? 0;
    return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) };
}

function timeText(at: number): string {
    const date = new Date(at);
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

function tokensText(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
    return String(value);
}

function durationText(ms: number | null): string {
    if (ms === null) return '';
    if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
    return `${ms}ms`;
}

type Hover =
    | { kind: 'request'; index: number }
    | { kind: 'forecast'; index: number }
    | null;

/**
 * 历史每请求花费柱状图 + 末尾两根预估虚柱（压缩 / 不压缩）。
 *
 * - 历史柱：一根一个模型请求（`/api/traces/requests` 的 cost），按时间从左到右；
 * - 纵轴：0 / 一半 / 最大值三条网格线 + 金额刻度（USD）；
 * - hover：柱高亮 + 图下方明细行显示实际花费（模型 / 输入含缓存 / 输出 / 耗时 / 时刻）；
 * - 预估虚柱：虚线描边 + 淡填充（颜色对不同），柱顶到缓存过期上限，柱内横线标缓存命中档。
 */
export function CostForecastChart({
    requests,
    compress,
    noCompress,
    compressLabel,
}: {
    requests: readonly RequestCostPoint[];
    compress: CompactCostForecast;
    noCompress: CompactCostForecast;
    /** 当前压缩选项的名字（找回记忆 / 摘要） */
    compressLabel: string;
}) {
    const points = requests.slice(-MAX_BARS);
    const [hover, setHover] = React.useState<Hover>(null);
    const series = [
        {
            key: 'compress',
            label: compressLabel,
            forecast: compress,
            strokeClass: 'stroke-chart-2',
            fillClass: 'fill-chart-2',
            textClass: 'fill-chart-2',
        },
        {
            key: 'noCompress',
            label: '不压缩',
            forecast: noCompress,
            strokeClass: 'stroke-chart-3',
            fillClass: 'fill-chart-3',
            textClass: 'fill-chart-3',
        },
    ] as const;
    const ranges = series.map((item) => rangeOf(item.forecast));
    const max = Math.max(
        0,
        ...points.map((point) => point.cost),
        ...ranges.flatMap((range) => (range === undefined ? [] : [range.hi])),
    );
    const scale = max > 0 ? max : 1;

    // 历史柱：均分左侧区域；柱宽按槽宽比例但封顶 12px（避免少柱时宽得像色块）
    const slotW = points.length > 0 ? (HISTORY_RIGHT - PLOT_LEFT) / points.length : 0;
    const historyBarW = Math.max(1.5, Math.min(12, slotW * 0.72));
    const forecastSlotW = FORECAST_AREA / 2;
    const forecastBarW = 14;
    const forecastGap = 10;

    const hoverDetail = (() => {
        if (hover === null) {
            return points.length === 0
                ? '还没有历史请求花费'
                : `最近 ${points.length} 个请求 · 最高 ${moneyText(Math.max(...points.map((point) => point.cost)))}`;
        }
        if (hover.kind === 'request') {
            const point = points[hover.index];
            if (point === undefined) return '';
            const parts = [
                `${timeText(point.at)}`,
                `#${point.turn}.${point.step}${point.kind === 'vision' ? '（看图）' : ''}`,
                `输入 ${tokensText(point.inputTokens)}${point.cacheReadTokens === null ? '' : `（缓存 ${tokensText(point.cacheReadTokens)}）`}`,
                `输出 ${tokensText(point.outputTokens)}`,
                moneyText(point.cost),
            ];
            const duration = durationText(point.durationMs);
            if (duration !== '') parts.push(duration);
            if (point.status !== null && point.status !== 'ok') parts.push(point.status);
            const model = point.modelKey?.split('/').pop();
            if (model !== undefined && model !== '') parts.push(model);
            return parts.join(' · ');
        }
        const item = series[hover.index];
        const range = ranges[hover.index];
        if (item === undefined || range === undefined) return '';
        return `${item.label} 预估：输入 ${tokensText(item.forecast.tokens)} tok · 缓存命中 ${moneyText(range.lo)} ~ 缓存过期 ${moneyText(range.hi)}`;
    })();

    return (
        <div className="space-y-1">
            <svg
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                className="w-full"
                role="img"
                aria-label={`历史每请求花费柱状图，以及${compressLabel}与不压缩的预估虚柱`}
            >
                {/* 纵轴网格 + 金额刻度（0 / 一半 / 最大值） */}
                {[0, 0.5, 1].map((ratio) => {
                    const value = max * ratio;
                    const y = yOf(value, scale);
                    return (
                        <g key={ratio}>
                            <line
                                x1={PLOT_LEFT}
                                y1={y}
                                x2={PLOT_RIGHT}
                                y2={y}
                                className={ratio === 0 ? 'stroke-border' : 'stroke-border/50'}
                                strokeWidth={1}
                            />
                            <text
                                x={PLOT_LEFT - 4}
                                y={y + 4}
                                textAnchor="end"
                                className="fill-muted-foreground text-xs"
                            >
                                {moneyText(value)}
                            </text>
                        </g>
                    );
                })}

                {/* 历史柱：一根一个请求 */}
                {points.map((point, index) => {
                    const x = PLOT_LEFT + index * slotW + (slotW - historyBarW) / 2;
                    const y = yOf(point.cost, scale);
                    const height = Math.max(1, PLOT_BOTTOM - y);
                    const active = hover?.kind === 'request' && hover.index === index;
                    return (
                        <rect
                            key={point.id}
                            x={x}
                            y={PLOT_BOTTOM - height}
                            width={historyBarW}
                            height={height}
                            rx={Math.min(2, historyBarW / 2)}
                            className={`fill-chart-1 ${active ? 'opacity-100' : 'opacity-70'}`}
                            onMouseEnter={() => setHover({ kind: 'request', index })}
                            onMouseLeave={() => setHover(null)}
                        >
                            <title>{`${timeText(point.at)} · #${point.turn}.${point.step} · ${moneyText(point.cost)}`}</title>
                        </rect>
                    );
                })}
                {points.length === 0 && (
                    <text x={PLOT_LEFT + 4} y={PLOT_BOTTOM - 8} className="fill-muted-foreground text-xs">
                        还没有请求花费
                    </text>
                )}

                {/* 预估虚柱（不同颜色）：柱顶 = 缓存过期（上限），柱内横线 = 缓存命中（下限） */}
                {series.map((item, index) => {
                    const range = ranges[index];
                    const columnLeft = HISTORY_RIGHT + forecastGap * 0.5 + index * forecastSlotW;
                    const x = columnLeft + (forecastSlotW - forecastBarW) / 2;
                    const top = yOf(range?.hi ?? 0, scale);
                    const bottom = yOf(range?.lo ?? 0, scale);
                    const height = Math.max(2, PLOT_BOTTOM - top);
                    const active = hover?.kind === 'forecast' && hover.index === index;
                    return (
                        <g key={item.key}>
                            <text
                                x={x + forecastBarW / 2}
                                y={12}
                                textAnchor="middle"
                                className={`${item.textClass} text-xs`}
                            >
                                {item.label}
                            </text>
                            <rect
                                x={x}
                                y={PLOT_BOTTOM - height}
                                width={forecastBarW}
                                height={height}
                                rx={2}
                                className={`${item.fillClass} ${active ? 'opacity-40' : 'opacity-20'}`}
                                onMouseEnter={() => setHover({ kind: 'forecast', index })}
                                onMouseLeave={() => setHover(null)}
                            />
                            <rect
                                x={x}
                                y={PLOT_BOTTOM - height}
                                width={forecastBarW}
                                height={height}
                                rx={2}
                                fill="none"
                                strokeWidth={1.5}
                                strokeDasharray="3 2"
                                className={item.strokeClass}
                                pointerEvents="none"
                            />
                            {range !== undefined && (
                                <line
                                    x1={x}
                                    y1={bottom}
                                    x2={x + forecastBarW}
                                    y2={bottom}
                                    className={item.strokeClass}
                                    strokeWidth={1.5}
                                    pointerEvents="none"
                                />
                            )}
                            {range !== undefined && (
                                <title>{`${item.label} ≈ ${moneyText(range.lo)} ~ ${moneyText(range.hi)}（${item.forecast.tokens} tok）`}</title>
                            )}
                        </g>
                    );
                })}
            </svg>

            {/* hover 明细行（固定一行高，避免面板抖动）：不 hover 时是概览 */}
            <div className="min-h-4 truncate text-xs text-muted-foreground/70" title={hoverDetail}>
                {hover === null ? hoverDetail : <span className="text-foreground/80">{hoverDetail}</span>}
            </div>
            {/* 图例：颜色 swatch + 说明 */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground/70">
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm bg-chart-1" />
                    历史每请求（一根 = 一次模型请求）
                </span>
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm border border-dashed border-chart-2" />
                    压缩预估（虚柱到缓存过期上限）
                </span>
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm border border-dashed border-chart-3" />
                    不压缩预估
                </span>
            </div>
        </div>
    );
}
