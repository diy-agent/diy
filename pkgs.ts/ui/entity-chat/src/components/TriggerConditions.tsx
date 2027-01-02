// TriggerConditions —— 压缩「触发条件 + 当前位置」（Work #350 u4；#357 u2–u4 加多花钱图 / 只提示标注）。
//
// 手工压缩面板（ContextPanel）里的一小块：把后端 `session.stats.triggers`（同一份触发快照）
// 画成三条可视化条 + 一张「缓存失效多花钱」按天小图：
//   · 水位 / 缓存 TTL / 命中率降幅：判定条件 + 当前位置（值 / 阈值）+ 是否已满足；
//   · 命中率降幅：默认只提示（`auto=false`），配置勾选 cacheHitDropAuto 才自动压（Work #357 u3）；
//   · 缓存失效多花钱（Work #357 u2）：近 30 天按天占比（失效多花 ÷ 当天总花费），阈值 10%。
// 只读展示：判定永远在后端（发请求前）做，这里不改任何东西。

import * as React from 'react';

// unit-boundary-ok: 与 ContextPanel 等现有 entity-chat 文件同一用法（同一 UI 群内取 chat-core 类型；公共入口待建）
import type { CacheWasteSnapshot, CompactTriggerSnapshot } from '@diy-agent/chat-core';

function fmtTokens(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value));
}

function fmtDuration(ms: number): string {
    if (ms < 60_000) return `${String(Math.max(1, Math.round(ms / 1000)))}s`;
    if (ms < 3_600_000) return `${String(Math.round(ms / 60_000))}m`;
    if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
    return `${(ms / 86_400_000).toFixed(1)}d`;
}

function fmtUsd(value: number): string {
    if (value >= 100) return `$${value.toFixed(0)}`;
    if (value >= 1) return `$${value.toFixed(2)}`;
    return `$${value.toFixed(3)}`;
}

function pctText(ratio: number): string {
    return `${(ratio * 100).toFixed(1)}%`;
}

function TriggerBar({
    label,
    pct,
    valueText,
    condition,
    met,
}: {
    label: string;
    /** 0~1 当前位置（超过 1 按满条画） */
    pct: number;
    valueText: string;
    condition: string;
    met: boolean;
}): React.ReactNode {
    const width = Math.max(0, Math.min(100, Math.round(pct * 100)));
    return (
        <div className="space-y-0.5" data-testid="compact-trigger-row">
            <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="text-muted-foreground">{label}</span>
                <span className={met ? 'font-medium text-foreground' : 'tabular-nums text-muted-foreground'}>
                    {valueText}
                    {met ? ' · 已满足' : ''}
                </span>
            </div>
            <div
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label={`${label}触发条件`}
                aria-valuenow={width}
                aria-valuemin={0}
                aria-valuemax={100}
            >
                <div
                    className={met ? 'h-full bg-primary' : 'h-full bg-primary/50'}
                    style={{ width: `${String(width)}%` }}
                />
            </div>
            <div className="text-xs text-muted-foreground/70">{condition}</div>
        </div>
    );
}

const WASTE_W = 300;
const WASTE_H = 74;
const WASTE_LEFT = 4;
const WASTE_RIGHT = 296;
const WASTE_TOP = 6;
const WASTE_BOTTOM = 56;

/**
 * 「缓存失效多花钱」按天小图（Work #357 u2 / u4）：
 * X = 最近 30 天（按日期升序，只有请求的日子给柱），Y = 当日占比（失效多花 ÷ 当日总花费）；
 * 虚线 = 阈值 10%。汇总行给「多花 $ / 总花费 $ = 占比」一句话。
 */
export function CacheWasteChart({ waste }: { waste: CacheWasteSnapshot }): React.ReactNode {
    const days = waste.days;
    const maxRatio = days.reduce((max, day) => Math.max(max, day.ratio), 0);
    const scaleMax = Math.max(waste.threshold * 2, maxRatio, 1e-6);
    const yOf = (ratio: number): number =>
        WASTE_BOTTOM - Math.min(1, ratio / scaleMax) * (WASTE_BOTTOM - WASTE_TOP);
    const plotW = WASTE_RIGHT - WASTE_LEFT;
    const slotW = days.length > 0 ? plotW / days.length : plotW;
    const barW = Math.max(1.5, Math.min(8, slotW * 0.68));
    const thresholdY = yOf(waste.threshold);
    const firstDate = days[0]?.date ?? '';
    const lastDate = days[days.length - 1]?.date ?? '';
    const summary = `近 ${String(waste.windowDays)} 天失效多花 ${fmtUsd(waste.total.extraUsd)} ÷ 总花费 ${fmtUsd(waste.total.costUsd)} = ${pctText(waste.total.ratio)}（阈值 ${pctText(waste.threshold)}）`;

    return (
        <div className="space-y-0.5" data-testid="compact-cache-waste">
            <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="text-muted-foreground">缓存失效多花钱（按天）</span>
                <span className={waste.over ? 'font-medium text-foreground' : 'tabular-nums text-muted-foreground'}>
                    {pctText(waste.total.ratio)}
                    {waste.over ? ' · 已超阈值' : ''}
                </span>
            </div>
            {days.length === 0 ? (
                <div className="text-xs text-muted-foreground/70">近 {String(waste.windowDays)} 天还没有请求记录</div>
            ) : (
                <svg
                    viewBox={`0 0 ${String(WASTE_W)} ${String(WASTE_H)}`}
                    className="w-full"
                    role="img"
                    aria-label={`最近 ${String(waste.windowDays)} 天缓存失效多花钱按天占比（阈值 ${pctText(waste.threshold)}）`}
                >
                    <line
                        x1={WASTE_LEFT}
                        y1={WASTE_BOTTOM}
                        x2={WASTE_RIGHT}
                        y2={WASTE_BOTTOM}
                        className="stroke-border"
                        strokeWidth={1}
                    />
                    {days.map((day, index) => {
                        const height = Math.max(0.5, WASTE_BOTTOM - yOf(day.ratio));
                        const x = WASTE_LEFT + index * slotW + (slotW - barW) / 2;
                        return (
                            <rect
                                key={day.date}
                                x={x}
                                y={WASTE_BOTTOM - height}
                                width={barW}
                                height={height}
                                rx={Math.min(1.5, barW / 2)}
                                className={day.ratio >= waste.threshold ? 'fill-chart-2' : 'fill-chart-1 opacity-70'}
                            >
                                <title>
                                    {`${day.date} · 失效多花 ${fmtUsd(day.extraUsd)} / 总 ${fmtUsd(day.costUsd)} = ${pctText(day.ratio)} · 请求 ${String(day.requests)} 条（失效 ${String(day.failed)}）`}
                                </title>
                            </rect>
                        );
                    })}
                    {/* 阈值线（10%）：虚线 + 右端标注 */}
                    <line
                        x1={WASTE_LEFT}
                        y1={thresholdY}
                        x2={WASTE_RIGHT}
                        y2={thresholdY}
                        className="stroke-chart-2"
                        strokeWidth={1}
                        strokeDasharray="3 2"
                    />
                    <text x={WASTE_RIGHT} y={Math.max(9, thresholdY - 2)} textAnchor="end" className="fill-chart-2 text-xs">
                        {pctText(waste.threshold)}
                    </text>
                    <text x={WASTE_LEFT} y={WASTE_H - 4} className="fill-muted-foreground text-xs">
                        {firstDate}
                    </text>
                    <text x={WASTE_RIGHT} y={WASTE_H - 4} textAnchor="end" className="fill-muted-foreground text-xs">
                        {lastDate}
                    </text>
                </svg>
            )}
            <div className="text-xs text-muted-foreground/70">{summary}</div>
        </div>
    );
}

export function TriggerConditions({ triggers }: { triggers: CompactTriggerSnapshot }): React.ReactNode {
    const { watermark, cacheTtl, cacheHitDrop, cacheWaste } = triggers;

    const wmReady = watermark.triggerTokens !== undefined && watermark.triggerTokens > 0;
    const wmMet = wmReady && watermark.usedTokens >= watermark.triggerTokens!;
    const wmPct = wmReady ? watermark.usedTokens / watermark.triggerTokens! : 0;

    const ttlReady = cacheTtl.ttlMs !== undefined && cacheTtl.ttlMs > 0;
    const ttlMet =
        ttlReady && cacheTtl.idleMs !== undefined && cacheTtl.idleMs >= cacheTtl.ttlMs! && cacheTtl.tokens >= cacheTtl.minTokens;
    const ttlPct = ttlReady && cacheTtl.idleMs !== undefined ? cacheTtl.idleMs / cacheTtl.ttlMs! : 0;
    const ttlLeft =
        ttlReady && cacheTtl.idleMs !== undefined && cacheTtl.idleMs < cacheTtl.ttlMs!
            ? `，还剩 ${fmtDuration(cacheTtl.ttlMs! - cacheTtl.idleMs)}`
            : '';

    const hdMet =
        cacheHitDrop.missProb !== undefined &&
        cacheHitDrop.missProb >= cacheHitDrop.threshold &&
        cacheHitDrop.tokens >= cacheHitDrop.minTokens;
    const hdPct = cacheHitDrop.missProb === undefined || cacheHitDrop.threshold <= 0
        ? 0
        : cacheHitDrop.missProb / cacheHitDrop.threshold;
    const hdAuto = cacheHitDrop.auto === true;

    return (
        <div className="space-y-2 rounded-md border border-border/60 px-2 py-1.5" data-testid="compact-triggers">
            <div className="text-xs text-muted-foreground">触发条件（当前）</div>
            <TriggerBar
                label="水位"
                pct={wmPct}
                met={wmMet}
                valueText={
                    wmReady
                        ? `${fmtTokens(watermark.usedTokens)} / ${fmtTokens(watermark.triggerTokens!)}`
                        : `${fmtTokens(watermark.usedTokens)} · 窗口未知`
                }
                condition={`used ≥ min(W × ceilingRatio（${String(watermark.ceilingRatio)}）, W − 输出预留 − 余量)`}
            />
            <TriggerBar
                label="缓存 TTL"
                pct={ttlPct}
                met={ttlMet}
                valueText={
                    ttlReady
                        ? `${cacheTtl.idleMs === undefined ? '—' : fmtDuration(cacheTtl.idleMs)} / ${fmtDuration(cacheTtl.ttlMs!)}（${cacheTtl.ttlSource === 'fallback' ? '兜底' : '估计'}）${ttlLeft}`
                        : 'TTL 未知'
                }
                condition={`idle ≥ TTL 且 上下文 ≥ ${fmtTokens(cacheTtl.minTokens)}（当前 ${fmtTokens(cacheTtl.tokens)}）`}
            />
            <TriggerBar
                label="命中率降幅"
                pct={hdPct}
                met={hdMet && hdAuto}
                valueText={
                    cacheHitDrop.missProb === undefined
                        ? `— / ${String(cacheHitDrop.threshold)}（无样本）`
                        : `${cacheHitDrop.missProb.toFixed(2)} / ${String(cacheHitDrop.threshold)}${hdMet ? (hdAuto ? '' : ' · 满足（只提示）') : ''}`
                }
                condition={`期望 miss 概率 ≥ ${String(cacheHitDrop.threshold)} 且 上下文 ≥ ${fmtTokens(cacheHitDrop.minTokens)}（当前 ${fmtTokens(cacheHitDrop.tokens)}）· ${hdAuto ? '自动压缩：开' : '只提示，不自动压'}`}
            />
            {cacheWaste !== undefined && <CacheWasteChart waste={cacheWaste} />}
        </div>
    );
}
