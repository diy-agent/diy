// contextWindow.tsx —— 「上下文 window 半圆环」的唯一实现（所有 bot 头像共用）。
//
// 2026-12-30 用户：导航栏 subbot 头像外面的**实心圈去掉**，所有 bot 的头像都改为 **token window 环**
// —— 即头像外圈的上半圆弧：空槽是轨道（--border），按 tokens / windowTokens 填充（绿/琥珀/红）。
//
// 数据：`chat.sessions` 的 `stats.tokens` / `stats.windowTokens`（缺 windowTokens 时按模型窗口算）。
// worker 会话也能查（chat.sessions 对 worker session id 同样成立）。

import { actions, useProviders, useSessionCacheOf, useSessionInfoOf, useSessionModelOf } from './store';
import { contextWindowOf } from './models';
import * as React from 'react';

const REFRESH_MS = 45_000;

export interface SessionWindowInfo {
    /** 上下文占用比例 0~1（没数据 = undefined） */
    ratio: number | undefined;
    tokens: number | undefined;
    windowTokens: number | undefined;
}

/** 订阅一个会话的上下文窗口占用（挂载拉一次 + 45s 定时；隐藏页不拉） */
export function useSessionWindowRatio(chatId: string): SessionWindowInfo {
    const providers = useProviders();
    const session = useSessionInfoOf(chatId);
    const modelKey = useSessionModelOf(chatId) || session?.modelKey || '';
    React.useEffect(() => {
        if (chatId === '') return;
        actions.refreshSessions(chatId);
        const refresh = setInterval(() => {
            if (typeof document === 'undefined' || !document.hidden) actions.refreshSessions(chatId);
        }, REFRESH_MS);
        return () => clearInterval(refresh);
    }, [chatId]);
    const stats = session?.stats;
    const windowTokens = stats?.windowTokens ?? (modelKey === '' ? undefined : contextWindowOf(providers, modelKey));
    const tokens = stats?.tokens;
    const ratio =
        tokens !== undefined && windowTokens !== undefined && windowTokens > 0
            ? Math.max(0, Math.min(1, tokens / windowTokens))
            : undefined;
    return { ratio, tokens, windowTokens };
}

/** 缓存 chip 的剩余时间（BotCard 用；与 CacheChip 同一份判据） */
export function useSessionCache(chatId: string): ReturnType<typeof useSessionCacheOf> {
    return useSessionCacheOf(chatId);
}

export function fmtWindowTokens(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
    return String(value);
}

/** 半圆环的 tooltip 文案 */
export function windowRatioTitleOf(info: SessionWindowInfo): string {
    const pct = info.ratio === undefined ? undefined : Math.round(info.ratio * 100);
    if (pct === undefined) return '上下文窗口：还没有数据';
    return `上下文窗口 ${String(pct)}%（${fmtWindowTokens(info.tokens ?? 0)} / ${fmtWindowTokens(info.windowTokens ?? 0)} tok）`;
}

/**
 * 上下文 window 半圆环（头像外圈）：弧从左边画到右边（180°→0°），按 ratio 填充。
 * 绝对定位铺满 `box × box` 的方框（调用方给 relative 容器）；没数据只画空轨道。
 */
export function ContextWindowArc({
    ratio,
    box,
    strokeWidth = 2,
    className = '',
}: {
    ratio: number | undefined;
    box: number;
    strokeWidth?: number;
    className?: string;
}): React.JSX.Element {
    const c = box / 2;
    const r = c - strokeWidth + 0.5;
    const arc = Math.PI * r;
    const tone =
        ratio === undefined
            ? 'text-muted-foreground'
            : ratio >= 0.85
              ? 'text-destructive'
              : ratio >= 0.6
                ? 'text-amber-500'
                : 'text-emerald-500';
    const d = `M ${String(c - r)} ${String(c)} A ${String(r)} ${String(r)} 0 0 1 ${String(c + r)} ${String(c)}`;
    return (
        <svg
            width={box}
            height={box}
            className={`pointer-events-none absolute inset-0 ${className}`}
            aria-hidden="true"
            data-context-window-arc
        >
            <path d={d} fill="none" strokeWidth={strokeWidth} strokeLinecap="round" style={{ stroke: 'var(--border)' }} />
            {ratio === undefined || ratio <= 0 ? null : (
                <path
                    d={d}
                    fill="none"
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={`${String(arc * ratio)} ${String(arc)}`}
                    className={tone}
                    style={{ stroke: 'currentColor' }}
                />
            )}
        </svg>
    );
}
