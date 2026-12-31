// cache-state.ts —— 「缓存还剩多久」的本地估算（不依赖任何上游查询 API）。
//
// 依据（#240 调研 §6.2，生产库近 14 天 opencode-go/* 按空闲时长分桶的 cache_read/input）：
//   <5m 97.4% · 5–15m 88.0% · 15–30m 74.0% · 30–40m 75.1% → 40–50m 34.6% · 60–70m 14.5%
//   → 断崖 ≈ 40 分钟。所以 opencode-go 的 TTL 估计取 40m；未知 provider 按 5m 兜底
//   （与 opencode 客户端 fallbackTTL 同口径）。提示线 = TTL×0.75（40m → 30m）。
//
// 纯函数：不读库、不看钟（`now` 由调用方给）—— 单测能钉住每个数字。
// 不写进 prompt、不自动保温（§6.2 第 5 条：写进 prompt 会改前缀，反而破坏缓存）。

export const CACHE_TTL_FALLBACK_MS = 5 * 60_000;

/** 上游 provider → TTL 估计（毫秒） */
export const CACHE_TTL_BY_PROVIDER: Readonly<Record<string, number>> = {
    'opencode-go': 40 * 60_000,
};

/** 临近过期的比例（TTL×0.75：40m → 30m 起提示） */
export const CACHE_EXPIRING_RATIO = 0.75;

export function cacheTtlOf(providerId?: string | null): number {
    const id = providerId?.trim() ?? '';
    if (id === '') return CACHE_TTL_FALLBACK_MS;
    return CACHE_TTL_BY_PROVIDER[id] ?? CACHE_TTL_FALLBACK_MS;
}

export interface CacheState {
    /** 距上一次请求的空闲时长（ms；负数按 0） */
    idleMs: number;
    /** 用的 TTL 估计（ms） */
    ttlMs: number;
    /** 估计过期时刻（epoch ms） */
    expiresAt: number;
    /** 现在已过期（idle ≥ ttl） */
    expired: boolean;
    /** 临近过期（未过期但 idle ≥ ttl×0.75）—— 提示线 */
    expiring: boolean;
    /** 上一条请求的缓存命中率（0~1；没有输入 token = 缺省） */
    estHitPct?: number;
    /** 过期后再发这一份输入：全价 vs 缓存价 多花的钱（USD；缺价目 = 缺省） */
    missExtraCost?: number;
    /** 输入价 ÷ 缓存读价（倍；缺价目或缓存价 0 = 缺省） */
    missMultiple?: number;
}

export interface CacheStateInput {
    now: number;
    lastRequestAt: number;
    inputTokens: number;
    cacheReadTokens: number;
    /** provider id（固定兜底表用；缺省 = 5m 兜底） */
    providerId?: string | null;
    /** 动态估算的 TTL（新算法；缺省 = cacheTtlOf(providerId) 固定表兜底） */
    ttlMs?: number;
    /** 价目（USD / 1M tokens）→ missExtraCost / missMultiple；缺 = 不算钱 */
    rates?: { input?: number; cacheRead?: number };
}

export function cacheStateOf(input: CacheStateInput): CacheState {
    const ttlMs = input.ttlMs !== undefined && input.ttlMs > 0 ? input.ttlMs : cacheTtlOf(input.providerId);
    const idleMs = Math.max(0, input.now - input.lastRequestAt);
    const expired = idleMs >= ttlMs;
    const expiring = !expired && idleMs >= ttlMs * CACHE_EXPIRING_RATIO;
    const estHitPct =
        input.inputTokens > 0 ? Math.min(1, Math.max(0, input.cacheReadTokens / input.inputTokens)) : undefined;
    const inputRate = input.rates?.input;
    const cacheRate = input.rates?.cacheRead;
    const missExtraCost =
        inputRate === undefined || input.inputTokens <= 0
            ? undefined
            : ((inputRate - (cacheRate ?? 0)) * input.inputTokens) / 1_000_000;
    const missMultiple =
        inputRate === undefined || cacheRate === undefined || cacheRate <= 0 ? undefined : inputRate / cacheRate;
    return {
        idleMs,
        ttlMs,
        expiresAt: input.lastRequestAt + ttlMs,
        expired,
        expiring,
        ...(estHitPct === undefined ? {} : { estHitPct }),
        ...(missExtraCost === undefined ? {} : { missExtraCost }),
        ...(missMultiple === undefined ? {} : { missMultiple }),
    };
}
