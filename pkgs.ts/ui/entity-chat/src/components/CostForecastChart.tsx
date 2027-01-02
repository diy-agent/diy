// CostForecastChart —— 上下文面板里的「历史每请求花费柱状图 + 压缩成本/压缩后成本预估虚柱」。
//
// 2026-12-17 用户：历史花费改成柱状图，**每个请求一根柱子**、纵轴标注金额刻度、
// hover 显示实际花钱明细；末尾两根不同颜色的**虚柱** = 「压缩成本预估」与「压缩后成本预估」
// （单值柱高，不要区间柱；「不压缩」不再展示）。
// 柱高取哪一档由面板上的开关（`useCached`，默认有缓存）决定：有缓存 = cacheRead 价 / 无缓存 = input 全价。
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
/** 右侧留给两根预估虚柱的固定宽度（两列各 48px，`压缩成本` 4 字标签才放得下） */
const FORECAST_AREA = 96;
const HISTORY_RIGHT = PLOT_RIGHT - FORECAST_AREA;
/** 最多画多少个历史请求柱（面板宽度有限，取最近一截） */
const MAX_BARS = 32;

export interface RequestCostPoint {
    id: number;
    at: number;
    cost: number;
    modelKey: string | null;
    kind: 'main' | 'vision' | 'summary';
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

/** 柱高取的单一值：按面板开关选有缓存（cacheRead 价）/ 无缓存（input 全价）档 */
function singleValueOf(forecast: CompactCostForecast, useCached: boolean): number {
    return useCached ? (forecast.cached ?? forecast.uncached ?? 0) : (forecast.uncached ?? forecast.cached ?? 0);
}

/** 另一档的值（hover 明细里带一句，方便判断缓存差异） */
function otherValueOf(forecast: CompactCostForecast, useCached: boolean): number | undefined {
    return useCached ? forecast.uncached : forecast.cached;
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

type Hover = { kind: 'request'; index: number } | { kind: 'forecast'; index: number } | null;

/** 历史柱明细：时间 / 轮步 / 输入(缓存) / 输出 / 耗时 / 模型 */
function requestFacts(point: RequestCostPoint): string {
    const parts = [
        `${timeText(point.at)}`,
        `#${point.turn}.${point.step}${point.kind === 'vision' ? '（看图）' : ''}`,
        `输入 ${tokensText(point.inputTokens)}${point.cacheReadTokens === null ? '' : `（缓存 ${tokensText(point.cacheReadTokens)}）`}`,
        `输出 ${tokensText(point.outputTokens)}`,
    ];
    const duration = durationText(point.durationMs);
    if (duration !== '') parts.push(duration);
    if (point.status !== null && point.status !== 'ok') parts.push(point.status);
    const model = point.modelKey?.split('/').pop();
    if (model !== undefined && model !== '') parts.push(model);
    return parts.join(' · ');
}

/** 历史柱的 hover 明细（原生 SVG `<title>` 提示）：价格 + 全部可读事实 */
function requestTitle(point: RequestCostPoint): string {
    return `${moneyText(point.cost)} · ${requestFacts(point)}`;
}

/** 预估柱的 hover 明细（含档位与另一档金额） */
function forecastTitle(
    item: { label: string; forecast: CompactCostForecast },
    useCached: boolean,
    optionLabel: string,
): string {
    const value = singleValueOf(item.forecast, useCached);
    const other = otherValueOf(item.forecast, useCached);
    return `${moneyText(value)} · ${item.label}（${optionLabel} · ${useCached ? '有缓存' : '无缓存'}）· 输入 ${tokensText(item.forecast.tokens)} tok${other === undefined ? '' : ` · 另一档 ${moneyText(other)}`}`;
}

/**
 * 历史每请求花费柱状图 + 末尾两根预估虚柱（压缩成本 / 压缩后）。
 *
 * - 历史柱：一根一个模型请求（`/api/traces/requests` 的 cost），按时间从左到右（压缩前）；
 * - 纵轴：0 / 一半 / 最大值三条网格线 + 金额刻度（USD）；
 * - hover：柱高亮 + 图下方明细行显示实际花费（模型 / 输入含缓存 / 输出 / 耗时 / 时刻）；
 * - 预估虚柱：单值柱高（缓存过期全价档），两个阶段不同颜色（chart-2 / chart-3）。
 */
export function CostForecastChart({
    requests,
    compress,
    after,
    optionLabel,
    useCached,
}: {
    requests: readonly RequestCostPoint[];
    /** 压缩成本预估（执行当前压缩选项的动作） */
    compress: CompactCostForecast;
    /** 压缩后成本预估（压缩后下一请求） */
    after: CompactCostForecast;
    /** 当前压缩选项的名字（找回记忆 / 摘要），hover 明细里说清是哪条路 */
    optionLabel: string;
    /** 预估开关：true = 有缓存（cacheRead 价，默认）；false = 无缓存（input 全价） */
    useCached: boolean;
}) {
    const points = requests.slice(-MAX_BARS);
    const [hover, setHover] = React.useState<Hover>(null);
    const forecasts = [
        { key: 'compress', label: '压缩成本', forecast: compress },
        { key: 'after', label: '压缩后', forecast: after },
    ] as const;
    const max = Math.max(
        0,
        ...points.map((point) => point.cost),
        ...forecasts.map((item) => singleValueOf(item.forecast, useCached)),
    );
    const scale = max > 0 ? max : 1;

    // 历史柱：均分左侧区域；柱宽按槽宽比例但封顶 12px（避免少柱时宽得像色块）
    const slotW = points.length > 0 ? (HISTORY_RIGHT - PLOT_LEFT) / points.length : 0;
    const historyBarW = Math.max(1.5, Math.min(12, slotW * 0.72));
    const forecastColumnW = FORECAST_AREA / 2;
    const forecastBarW = 14;

    // hover 浮层：历史柱显示实际花费价格 + 事实；预估柱显示当前档位的预估价格
    const tooltip = (() => {
        if (hover === null) return null;
        if (hover.kind === 'request') {
            const point = points[hover.index];
            if (point === undefined) return null;
            return { price: moneyText(point.cost), detail: requestFacts(point) };
        }
        const item = forecasts[hover.index];
        if (item === undefined) return null;
        const value = singleValueOf(item.forecast, useCached);
        const other = otherValueOf(item.forecast, useCached);
        return {
            price: moneyText(value),
            detail: `${item.label}（${optionLabel} · ${useCached ? '有缓存' : '无缓存'}）· 输入 ${tokensText(item.forecast.tokens)} tok${other === undefined ? '' : ` · 另一档 ${moneyText(other)}`}`,
        };
    })();

    return (
        <div className="relative space-y-1">
            {tooltip !== null && (
                <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 mb-1 flex justify-center">
                    <div className="max-w-full rounded-md border border-border bg-popover px-2 py-1 text-xs leading-4 text-popover-foreground shadow-sm">
                        <span className="font-medium tabular-nums">{tooltip.price}</span>
                        <span className="text-muted-foreground"> · {tooltip.detail}</span>
                    </div>
                </div>
            )}
            <svg
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                className="w-full"
                role="img"
                aria-label={`历史每请求花费柱状图，以及压缩成本与压缩后成本的预估虚柱（${useCached ? '有缓存' : '无缓存'}）`}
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

                {/* 历史柱（压缩前）：一根一个请求 */}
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
                            <title>{requestTitle(point)}</title>
                        </rect>
                    );
                })}
                {points.length === 0 && (
                    <text x={PLOT_LEFT + 4} y={PLOT_BOTTOM - 8} className="fill-muted-foreground text-xs">
                        还没有请求花费
                    </text>
                )}

                {/* 两根预估虚柱：单值柱高（缓存过期全价档），不同颜色 */}
                {forecasts.map((item, index) => {
                    const color = index === 0 ? '2' : '3';
                    const strokeClass = index === 0 ? 'stroke-chart-2' : 'stroke-chart-3';
                    const fillClass = index === 0 ? 'fill-chart-2' : 'fill-chart-3';
                    const textClass = index === 0 ? 'fill-chart-2' : 'fill-chart-3';
                    const columnLeft = HISTORY_RIGHT + index * forecastColumnW;
                    const x = columnLeft + (forecastColumnW - forecastBarW) / 2;
                    const value = singleValueOf(item.forecast, useCached);
                    const top = yOf(value, scale);
                    const height = Math.max(2, PLOT_BOTTOM - top);
                    const active = hover?.kind === 'forecast' && hover.index === index;
                    return (
                        <g key={`${item.key}-${color}`}>
                            <text
                                x={x + forecastBarW / 2}
                                y={12}
                                textAnchor="middle"
                                className={`${textClass} text-xs`}
                            >
                                {item.label}
                            </text>
                            <rect
                                x={x}
                                y={PLOT_BOTTOM - height}
                                width={forecastBarW}
                                height={height}
                                rx={2}
                                className={`${fillClass} ${active ? 'opacity-40' : 'opacity-20'}`}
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
                                className={strokeClass}
                                pointerEvents="none"
                            />
                            <title>{forecastTitle(item, useCached, optionLabel)}</title>
                        </g>
                    );
                })}
            </svg>

            {/* 图例：颜色 swatch + 说明 */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground/70">
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm bg-chart-1" />
                    历史每请求（一根 = 一次模型请求）
                </span>
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm border border-dashed border-chart-2" />
                    压缩成本预估
                </span>
                <span className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-sm border border-dashed border-chart-3" />
                    压缩后预估
                </span>
            </div>
        </div>
    );
}
