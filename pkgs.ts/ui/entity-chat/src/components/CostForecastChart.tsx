// CostForecastChart —— 上下文面板里的「历史每轮花费折线 + 压缩/不压缩预估」小图。
//
// 2026-12-17 用户：预估不要只给一排数，要在历史花费曲线上标注「压缩 vs 不压缩」的预估。
// 为什么手写 SVG：只画一条折线 + 两根区间竖线，340px 面板里反复开关；引图表库不划算。
// 颜色全走语义变量（chart-1/2/3 -> styles.css 的 --chart-*），跟主题明暗走。

import * as React from 'react';

import { moneyText, type CompactCostForecast } from '@diy-agent/chat-core';

export interface CostHistoryPoint {
    at: number;
    cost: number;
}

const WIDTH = 300;
/** 顶部留白给两根预估的标签（text-xs = 12px，标签写在第 12 行上面） */
const HEIGHT = 88;
const PLOT_TOP = 20;
const PLOT_BOTTOM = 82;
/** 历史折线占用的横向宽度；右边留给两根预估竖线（避免与历史最后一点重叠） */
const HISTORY_WIDTH = 168;
/** 两根预估竖线的 x：间距 56px，`找回记忆`（48px 宽）与 `不压缩`（36px 宽）的标签不重叠 */
const MARKER_X = [210, 266] as const;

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

/** 一两句说清读法：折线是历史每轮花费，右边两根竖线是两种选择的预估区间 */
export function CostForecastChart({
    history,
    compress,
    noCompress,
    compressLabel,
}: {
    history: readonly CostHistoryPoint[];
    compress: CompactCostForecast;
    noCompress: CompactCostForecast;
    /** 当前压缩选项的名字（找回记忆 / 摘要） */
    compressLabel: string;
}) {
    const points = history.slice(-24);
    // 类名写成静态字面量：Tailwind 扫不到动态拼接的 `stroke-${color}`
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
    const xy = points.map((point, index) => ({
        x: points.length <= 1 ? HISTORY_WIDTH / 2 : (index / (points.length - 1)) * HISTORY_WIDTH,
        y: yOf(point.cost, scale),
    }));
    const path = xy.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ');

    return (
        <div className="space-y-1">
            <svg
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                className="h-20 w-full"
                role="img"
                aria-label={`历史每轮花费折线，以及${compressLabel}与不压缩的预估区间`}
            >
                {/* 基线 */}
                <line x1={0} y1={PLOT_BOTTOM} x2={WIDTH} y2={PLOT_BOTTOM} className="stroke-border" strokeWidth={1} />
                {/* 历史折线（最近 N 轮有价的花费，按时间从左到右） */}
                {xy.length > 1 && (
                    <path
                        d={path}
                        fill="none"
                        strokeWidth={1.5}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        className="stroke-chart-1"
                    />
                )}
                {xy.length === 1 && <circle cx={xy[0]!.x} cy={xy[0]!.y} r={2} className="fill-chart-1" />}
                {/* 两根预估竖线：竖线两端 = 缓存全命中（低）~ 缓存全过期（高） */}
                {series.map((item, index) => {
                    const range = ranges[index];
                    const x = MARKER_X[index]!;
                    const top = yOf(range?.hi ?? 0, scale);
                    const bottom = yOf(range?.lo ?? 0, scale);
                    return (
                        <g key={item.key}>
                            <text x={x} y={12} textAnchor="middle" className={`${item.textClass} text-xs`}>
                                {item.label}
                            </text>
                            <line
                                x1={x}
                                y1={top}
                                x2={x}
                                y2={bottom}
                                className={item.strokeClass}
                                strokeWidth={3}
                                strokeLinecap="round"
                            />
                            <circle cx={x} cy={top} r={2.5} className={item.fillClass} />
                            <circle cx={x} cy={bottom} r={2.5} className={item.fillClass} />
                            {range !== undefined && (
                                <title>{`${item.label} ≈ ${moneyText(range.lo)} ~ ${moneyText(range.hi)}（${item.forecast.tokens} tok）`}</title>
                            )}
                        </g>
                    );
                })}
            </svg>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground/70">
                <span className="inline-flex items-center gap-1">
                    <span className="h-0.5 w-3 rounded-full bg-chart-1" />
                    历史每轮
                </span>
                <span>
                    {points.length === 0
                        ? '还没有历史花费'
                        : `最近 ${points.length} 轮 · 最高 ${moneyText(Math.max(...points.map((p) => p.cost)))}`}
                </span>
            </div>
        </div>
    );
}
