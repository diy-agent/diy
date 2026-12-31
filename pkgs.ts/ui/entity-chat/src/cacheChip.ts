// cacheChip.ts —— 「缓存还剩多久」chip 的判据（纯函数，能单测）。
//
// 数据来自 `chat.sessions` 的 `stats.cache`（后端按最近一条模型请求 + 动态 TTL 估计算的；#240 / #321）。
// 只在有动态估计（`ttlSource === 'estimated'`）时显示「缓存剩 ~N 分」；
// 兜底 TTL（默认 24h，无历史数据）不显示，避免误导（#321 §4.5）。
// 不再有「缓存已过期」态 / 红色告警（用户 #321：不再向用户提示「缓存已过期」）。
//
// 位置在 `ComposerBar`（输入框底栏）。

import type { SessionCacheState } from '@diy-agent/chat-core';

export interface CacheChipView {
    tone: 'ok' | 'warn';
    /** chip 上的短句：`缓存剩 ~12 分` */
    label: string;
    /** 距过期还剩多久（ms；用尽 0） */
    remainingMs: number;
    /** 空闲时长（分钟，向下取整） */
    idleMin: number;
    /** TTL 估计（分钟） */
    ttlMin: number;
    /** TTL 到点后再发这份输入多花多少钱（USD；缺价目 = 缺省；仅作提示数据，不报警） */
    missExtraCost?: number;
    /** 输入价 ÷ 缓存读价（倍；缺 = 缺省） */
    missMultiple?: number;
}

export function cacheChipViewOf(cache: SessionCacheState | undefined, now: number): CacheChipView | undefined {
    if (cache === undefined) return undefined;
    // 兜底 TTL（无历史数据时的 24h）不显示剩余时间（不是真实估计，会误导）
    if (cache.ttlSource === 'fallback') return undefined;
    const remainingMs = Math.max(0, cache.expiresAt - now);
    const idleMin = Math.floor(Math.max(0, cache.idleMs) / 60_000);
    const ttlMin = Math.max(1, Math.round(cache.ttlMs / 60_000));
    const near = remainingMs > 0 && (cache.expiring || remainingMs <= cache.ttlMs * 0.25);
    const tone: CacheChipView['tone'] = near ? 'warn' : 'ok';
    const label =
        remainingMs <= 0
            ? '缓存剩 ~0 分'
            : `缓存剩 ~${String(Math.max(1, Math.ceil(remainingMs / 60_000)))} 分`;
    return {
        tone,
        label,
        remainingMs,
        idleMin,
        ttlMin,
        ...(cache.missExtraCost === undefined ? {} : { missExtraCost: cache.missExtraCost }),
        ...(cache.missMultiple === undefined ? {} : { missMultiple: cache.missMultiple }),
    };
}
