// TriggerConditions —— 压缩「触发条件 + 当前位置」（Work #350 u4）。
//
// 手工压缩面板（ContextPanel）里的一小块：把后端 `session.stats.triggers`（同一份触发快照）
// 画成三条可视化条 —— 水位 / 缓存 TTL / 命中率降幅；每条给：
//   · 判定条件（与发请求前的 shouldCompact 同一把尺）；
//   · 当前位置（值 / 阈值）与是否已满足；
//   · TTL 额外标出来源（估计 / 兜底）与「还剩多久」。
// 只读展示：判定永远在后端（发请求前）做，这里不改任何东西。

import * as React from 'react';

// unit-boundary-ok: 与 ContextPanel 等现有 entity-chat 文件同一用法（同一 UI 群内取 chat-core 类型；公共入口待建）
import type { CompactTriggerSnapshot } from '@diy-agent/chat-core';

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

export function TriggerConditions({ triggers }: { triggers: CompactTriggerSnapshot }): React.ReactNode {
    const { watermark, cacheTtl, cacheHitDrop } = triggers;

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
                condition={`used ≥ 窗口预算 × ceilingRatio（${String(watermark.ceilingRatio)}）`}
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
                met={hdMet}
                valueText={
                    cacheHitDrop.missProb === undefined
                        ? `— / ${String(cacheHitDrop.threshold)}（无样本）`
                        : `${cacheHitDrop.missProb.toFixed(2)} / ${String(cacheHitDrop.threshold)}`
                }
                condition={`期望 miss 概率 ≥ ${String(cacheHitDrop.threshold)} 且 上下文 ≥ ${fmtTokens(cacheHitDrop.minTokens)}（当前 ${fmtTokens(cacheHitDrop.tokens)}）`}
            />
        </div>
    );
}
