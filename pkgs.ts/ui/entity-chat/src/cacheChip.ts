// cacheChip.ts —— 「缓存还剩多久」chip 的判据（纯函数，能单测）。
//
// 数据来自 `chat.sessions` 的 `stats.cache`（后端按最近一条模型请求 + TTL 表算的；#240 调研 §6.2）。
// 三档（DESIGN 状态色三档）：ok = 还早；warn = 临近过期（TTL×0.75 起）；bad = 已过期。
//
// 位置在 `ComposerBar`（输入框底栏）；点它打开 ContextPanel（压缩入口）。

import type { SessionCacheState } from '@diy-agent/chat-core';

export interface CacheChipView {
    tone: 'ok' | 'warn' | 'bad';
    /** chip 上的短句：`缓存剩 ~12 分` / `缓存已过期` */
    label: string;
    /** 距过期还剩多久（ms；已过期 0） */
    remainingMs: number;
    /** 空闲时长（分钟，向下取整） */
    idleMin: number;
    /** TTL 估计（分钟） */
    ttlMin: number;
    /** 过期后这份输入多花多少钱（USD；缺价目 = 缺省） */
    missExtraCost?: number;
    /** 输入价 ÷ 缓存读价（倍；缺 = 缺省） */
    missMultiple?: number;
}

export function cacheChipViewOf(cache: SessionCacheState | undefined, now: number): CacheChipView | undefined {
    if (cache === undefined) return undefined;
    const remainingMs = Math.max(0, cache.expiresAt - now);
    const expired = cache.expired || remainingMs <= 0;
    const idleMin = Math.floor(Math.max(0, cache.idleMs) / 60_000);
    const ttlMin = Math.max(1, Math.round(cache.ttlMs / 60_000));
    const near = !expired && (cache.expiring || remainingMs <= cache.ttlMs * 0.25);
    const tone: CacheChipView['tone'] = expired ? 'bad' : near ? 'warn' : 'ok';
    const label = expired ? '缓存已过期' : `缓存剩 ~${String(Math.max(1, Math.ceil(remainingMs / 60_000)))} 分`;
    return {
        tone,
        label,
        remainingMs: expired ? 0 : remainingMs,
        idleMin,
        ttlMin,
        ...(cache.missExtraCost === undefined ? {} : { missExtraCost: cache.missExtraCost }),
        ...(cache.missMultiple === undefined ? {} : { missMultiple: cache.missMultiple }),
    };
}
