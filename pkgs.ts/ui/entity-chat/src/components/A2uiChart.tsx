// A2uiChart —— 常见图表（Chart / Sparkline / Heatmap），给 A2uiRichView 用。
//
// 方案选择（2026-12-15）：
//   · 官方 @a2ui/catalog-vegachart 未发 npm、只有单一 VegaChart 且要模型写 Vega-Lite（包也重）——不用；
//   · CopilotKit 的 standardUI `Chart` 是最像「现成方案」的一份：**一个 Chart 组件 + chartType
//     = bar | line | area | scatter | pie | donut**，props 是 data / xKey / series / stacked /
//     layout / showLegend…（JSON 里模型一看会写）；它底层用 Recharts。
//   · 所以这里沿用 CopilotKit `Chart` 的 props 形状（照抄 schema 语义），渲染直接用 Recharts 3
//     （紧跟项目的 MIT 库、React 19 兼容）；另加 playground 的 Sparkline / Heatmap 两个小件。
//
// 数据形状：长表 `[{xKey: 类别, 系列1: 数值, 系列2: 数值}]`；不给 series 时自动取除 xKey 外的数值列。

import * as React from 'react';
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    Cell,
    Legend,
    Line,
    LineChart,
    Pie,
    PieChart,
    ResponsiveContainer,
    Scatter,
    ScatterChart,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts';

type Comp = Record<string, any>;

const PALETTE = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)'];

const TIP_STYLE: React.CSSProperties = {
    fontSize: 12,
    borderRadius: 8,
    border: '1px solid var(--border)',
    background: 'var(--card)',
    color: 'var(--card-foreground)',
};
const LEGEND_STYLE: React.CSSProperties = { fontSize: 11, paddingTop: 4 };
const AXIS_TICK = { fontSize: 11, fill: 'var(--muted-foreground)' };

type SeriesDef = { key: string; label: string; color: string };

function seriesOf(comp: Comp, data: Array<Record<string, unknown>>, xKey: string | undefined): SeriesDef[] {
    const raw = Array.isArray(comp.series) ? (comp.series as unknown[]) : [];
    let defs: Array<{ key: string; label?: string; color?: string }>;
    if (raw.length > 0) {
        defs = raw
            .map((item) => {
                if (typeof item === 'string') return { key: item };
                if (item !== null && typeof item === 'object') {
                    const record = item as Record<string, unknown>;
                    return {
                        key: typeof record.key === 'string' ? record.key : '',
                        ...(typeof record.label === 'string' ? { label: record.label } : {}),
                        ...(typeof record.color === 'string' ? { color: record.color } : {}),
                    };
                }
                return { key: '' };
            })
            .filter((item) => item.key !== '');
    } else {
        const first = data[0];
        defs =
            first === undefined
                ? []
                : Object.keys(first)
                      .filter((key) => key !== xKey && typeof first[key] === 'number')
                      .map((key) => ({ key }));
    }
    return defs.map((item, index) => ({
        key: item.key,
        label: item.label ?? item.key,
        color: item.color ?? PALETTE[index % PALETTE.length]!,
    }));
}

function formatValue(value: unknown, format: unknown): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) return String(value ?? '');
    if (format === 'currency') return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
    if (format === 'percent') return `${(value * 100).toFixed(1)}%`;
    return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** 单个 `Chart` 富组件（CopilotKit standardUI Chart 的 props 形状 + Recharts 渲染）。 */
export function RichChart({ comp }: { comp: Comp }) {
    const data = (Array.isArray(comp.data) ? comp.data : []) as Array<Record<string, unknown>>;
    const chartType = String(comp.chartType ?? 'bar');
    const xKey =
        typeof comp.xKey === 'string' ? comp.xKey : data[0] !== undefined ? Object.keys(data[0])[0] : undefined;
    const height = typeof comp.height === 'number' ? comp.height : 240;
    const series = seriesOf(comp, data, xKey);
    const showGrid = comp.showGrid !== false;
    const showTooltip = comp.showTooltip !== false;
    const showLegend = comp.showLegend !== false && (series.length > 1 || chartType === 'pie' || chartType === 'donut');
    const title = comp.title === undefined ? undefined : String(comp.title);

    // 服务端渲染（测试 / SSR）没有布局尺寸：给个纯文本占位，Recharts 只在浏览器里画。
    if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') {
        return (
            <div
                className="rounded-lg border border-border bg-card p-2 text-xs text-muted-foreground"
                data-slot="chart-placeholder"
            >
                {title ?? 'Chart'} · {chartType}（{data.length} 行）
            </div>
        );
    }
    if (data.length === 0 || series.length === 0) {
        return (
            <div className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                {title ?? 'Chart'}：没有数据
            </div>
        );
    }

    const tooltip = showTooltip ? (
        <Tooltip contentStyle={TIP_STYLE} formatter={(value: unknown) => formatValue(value, comp.format)} />
    ) : null;
    const legend = showLegend ? <Legend wrapperStyle={LEGEND_STYLE} /> : null;
    const grid = showGrid ? <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} /> : null;

    let chart: React.ReactNode;
    if (chartType === 'pie' || chartType === 'donut') {
        const valueKey = series[0]!.key;
        const pieData = data.map((row) => ({
            name: String(row[xKey ?? 'name'] ?? ''),
            value: Number(row[valueKey] ?? 0),
        }));
        chart = (
            <PieChart>
                <Pie
                    data={pieData}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={chartType === 'donut' ? '55%' : 0}
                    outerRadius="80%"
                    paddingAngle={2}
                >
                    {pieData.map((_, index) => (
                        <Cell key={index} fill={PALETTE[index % PALETTE.length]} />
                    ))}
                </Pie>
                {tooltip}
                {legend}
            </PieChart>
        );
    } else if (chartType === 'scatter') {
        chart = (
            <ScatterChart>
                <XAxis type="number" dataKey="x" name={xKey ?? 'x'} tick={AXIS_TICK} />
                <YAxis type="number" dataKey="y" tick={AXIS_TICK} />
                {grid}
                {tooltip}
                {legend}
                {series.map((item) => (
                    <Scatter
                        key={item.key}
                        name={item.label}
                        fill={item.color}
                        data={data.map((row) => ({ x: Number(row[xKey ?? 'x'] ?? 0), y: Number(row[item.key] ?? 0) }))}
                    />
                ))}
            </ScatterChart>
        );
    } else if (chartType === 'line') {
        chart = (
            <LineChart data={data}>
                <XAxis dataKey={xKey} tick={AXIS_TICK} />
                <YAxis tick={AXIS_TICK} />
                {grid}
                {tooltip}
                {legend}
                {series.map((item) => (
                    <Line
                        key={item.key}
                        type="monotone"
                        dataKey={item.key}
                        name={item.label}
                        stroke={item.color}
                        strokeWidth={2}
                        dot={comp.showDots === true}
                    />
                ))}
            </LineChart>
        );
    } else if (chartType === 'area') {
        chart = (
            <AreaChart data={data}>
                <XAxis dataKey={xKey} tick={AXIS_TICK} />
                <YAxis tick={AXIS_TICK} />
                {grid}
                {tooltip}
                {legend}
                {series.map((item) => (
                    <Area
                        key={item.key}
                        type="monotone"
                        dataKey={item.key}
                        name={item.label}
                        stroke={item.color}
                        fill={item.color}
                        fillOpacity={0.2}
                        stackId={comp.stacked === true ? 'stack' : undefined}
                    />
                ))}
            </AreaChart>
        );
    } else if (comp.layout === 'horizontal') {
        chart = (
            <BarChart data={data} layout="vertical">
                <XAxis type="number" tick={AXIS_TICK} />
                <YAxis type="category" dataKey={xKey} tick={AXIS_TICK} width={90} />
                {grid}
                {tooltip}
                {legend}
                {series.map((item) => (
                    <Bar
                        key={item.key}
                        dataKey={item.key}
                        name={item.label}
                        fill={item.color}
                        stackId={comp.stacked === true ? 'stack' : undefined}
                        radius={[0, 4, 4, 0]}
                    />
                ))}
            </BarChart>
        );
    } else {
        chart = (
            <BarChart data={data}>
                <XAxis dataKey={xKey} tick={AXIS_TICK} />
                <YAxis tick={AXIS_TICK} />
                {grid}
                {tooltip}
                {legend}
                {series.map((item) => (
                    <Bar
                        key={item.key}
                        dataKey={item.key}
                        name={item.label}
                        fill={item.color}
                        stackId={comp.stacked === true ? 'stack' : undefined}
                        radius={[4, 4, 0, 0]}
                    />
                ))}
            </BarChart>
        );
    }

    return (
        <div className="rounded-lg border border-border bg-card p-2">
            {title !== undefined && <div className="px-1 pb-1 text-xs font-medium">{title}</div>}
            <div style={{ width: '100%', height }}>
                <ResponsiveContainer width="100%" height="100%">
                    {chart as React.ReactElement}
                </ResponsiveContainer>
            </div>
        </div>
    );
}

/** `Sparkline`：一小段趋势 + 标签/最新值（KPI 卡里的迷你图）。 */
export function RichSparkline({ comp }: { comp: Comp }) {
    const values = (Array.isArray(comp.values) ? comp.values : []).map(Number).filter(Number.isFinite);
    const width = 120;
    const height = 32;
    let points = '';
    if (values.length > 0) {
        const min = Math.min(...values);
        const max = Math.max(...values);
        const span = max - min || 1;
        points = values
            .map((value, index) => {
                const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
                const y = height - ((value - min) / span) * (height - 4) - 2;
                return `${x.toFixed(1)},${y.toFixed(1)}`;
            })
            .join(' ');
    }
    const tone = String(comp.tone ?? 'default');
    const toneClass =
        tone === 'positive'
            ? 'text-emerald-600 dark:text-emerald-400'
            : tone === 'negative'
              ? 'text-destructive'
              : 'text-muted-foreground';
    return (
        <div className="inline-flex min-w-40 flex-col gap-1 rounded-lg border border-border bg-card p-2">
            <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="text-muted-foreground">{String(comp.label ?? '')}</span>
                <span className="font-medium text-foreground">
                    {comp.value !== undefined
                        ? String(comp.value)
                        : values.length > 0
                          ? String(values[values.length - 1])
                          : ''}
                </span>
            </div>
            <svg
                width={width}
                height={height}
                viewBox={`0 0 ${width} ${height}`}
                className="h-8 w-full"
                aria-hidden="true"
            >
                {points !== '' && (
                    <>
                        <polyline
                            points={points}
                            fill="none"
                            stroke="var(--chart-1)"
                            strokeWidth={1.5}
                            strokeLinejoin="round"
                            strokeLinecap="round"
                        />
                        <circle
                            cx={points.split(' ').at(-1)?.split(',')[0]}
                            cy={points.split(' ').at(-1)?.split(',')[1]}
                            r={2.5}
                            fill="var(--chart-1)"
                        />
                    </>
                )}
            </svg>
            {comp.delta !== undefined && <div className={`text-xs ${toneClass}`}>{String(comp.delta)}</div>}
        </div>
    );
}

/** `Heatmap`：矩阵格子（`data: [{x, y, value}]`，如日期 × 时段）。 */
export function RichHeatmap({ comp }: { comp: Comp }) {
    const data = (Array.isArray(comp.data) ? comp.data : []) as Array<{
        x?: string | number;
        y?: string | number;
        value?: number;
    }>;
    const xs = Array.from(new Set(data.map((item) => String(item.x))));
    const ys = Array.from(new Set(data.map((item) => String(item.y))));
    const values = data.map((item) => Number(item.value ?? 0));
    const min = values.length > 0 ? Math.min(...values) : 0;
    const max = values.length > 0 ? Math.max(...values) : 1;
    const span = max - min || 1;
    const lookup = new Map(data.map((item) => [`${String(item.x)}|${String(item.y)}`, Number(item.value ?? 0)]));
    return (
        <div className="rounded-lg border border-border bg-card p-2">
            {comp.title !== undefined && <div className="px-1 pb-1 text-xs font-medium">{String(comp.title)}</div>}
            <div className="overflow-x-auto">
                <table className="w-full text-xs">
                    <thead>
                        <tr>
                            <th className="p-1" />
                            {xs.map((x) => (
                                <th key={x} className="px-1 py-0.5 font-normal text-muted-foreground">
                                    {x}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {ys.map((y) => (
                            <tr key={y}>
                                <th className="px-1 py-0.5 text-right font-normal whitespace-nowrap text-muted-foreground">
                                    {y}
                                </th>
                                {xs.map((x) => {
                                    const value = lookup.get(`${x}|${y}`);
                                    const ratio = value === undefined ? 0 : (value - min) / span;
                                    return (
                                        <td key={x} className="p-0.5">
                                            <div
                                                className="flex h-6 min-w-8 items-center justify-center rounded-sm text-xs text-foreground"
                                                title={
                                                    value === undefined
                                                        ? ''
                                                        : `${x} · ${y}: ${formatValue(value, comp.format)}`
                                                }
                                                style={{
                                                    backgroundColor:
                                                        value === undefined
                                                            ? 'var(--muted)'
                                                            : `color-mix(in oklab, var(--primary) ${Math.round(12 + ratio * 68)}%, var(--card))`,
                                                }}
                                            >
                                                {value === undefined ? '' : String(value)}
                                            </div>
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
