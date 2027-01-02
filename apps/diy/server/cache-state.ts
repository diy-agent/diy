// cache-state.ts —— 「缓存还剩多久」的本地估算（不依赖任何上游查询 API）。
//
// #321 重规划：TTL 估计不再用固定表兜底，改为读压缩配置 `<home>/bot/compact/compact.yaml` 的
// `cacheTtlFallbackMs`（默认 24h；无历史数据 / 样本不足时用）。这里只做纯计算，
// 具体 TTL 由调用方注入（动态估计或兜底）。提示线 = TTL×0.75。
//
// 纯函数：不读库、不看钟（`now` 由调用方给）—— 单测能钉住每个数字。
// 不写进 prompt、不自动保温（§6.2 第 5 条：写进 prompt 会改前缀，反而破坏缓存）。

import { DEFAULT_CACHE_TTL_FALLBACK_MS } from '@diy-agent/diy-runtime';

export const CACHE_TTL_FALLBACK_MS = DEFAULT_CACHE_TTL_FALLBACK_MS;

/**
 * 上游 provider 声明的 TTL（毫秒）—— 只作为动态估计的 `T_lower` 参考下界（#321 §4.2），
 * **不再**作为 TTL 兜底估计（兜底一律走 `compact.yaml` 的 `cacheTtlFallbackMs`，默认 24h）。
 */
export const CACHE_TTL_BY_PROVIDER: Readonly<Record<string, number>> = {
    'opencode-go': 40 * 60_000,
};

/** 临近过期的比例（TTL×0.75） */
export const CACHE_EXPIRING_RATIO = 0.75;

/** 未声明 provider / 无历史数据时的 TTL：取调用方给的兜底（默认 24h）。 */
export function cacheTtlOf(_providerId?: string | null, fallbackMs?: number): number {
    return fallbackMs !== undefined && Number.isFinite(fallbackMs) && fallbackMs > 0
        ? fallbackMs
        : DEFAULT_CACHE_TTL_FALLBACK_MS;
}

export interface CacheState {
    /** 距上一次请求的空闲时长（ms；负数按 0） */
    idleMs: number;
    /** 用的 TTL 估计（ms） */
    ttlMs: number;
    /** TTL 来源：estimated = 动态估计；fallback = 兜底（24h，不在底栏显示） */
    ttlSource: 'estimated' | 'fallback';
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
    /** provider id（老调用方兼容用） */
    providerId?: string | null;
    /** TTL（动态估算或兜底；缺省 = cacheTtlOf(providerId) 默认兜底 24h） */
    ttlMs?: number;
    /** 兜底 TTL（ms；缺省 24h）；配置在 `<home>/bot/compact/compact.yaml` 的 `cacheTtlFallbackMs` */
    fallbackTtlMs?: number;
    /** TTL 来源；缺省 = 有显式 ttlMs 则 estimated、否则 fallback */
    ttlSource?: 'estimated' | 'fallback';
    /** 价目（USD / 1M tokens）→ missExtraCost / missMultiple；缺 = 不算钱 */
    rates?: { input?: number; cacheRead?: number };
}

export function cacheStateOf(input: CacheStateInput): CacheState {
    const hasExplicitTtl = input.ttlMs !== undefined && input.ttlMs > 0;
    const ttlMs = hasExplicitTtl ? input.ttlMs! : cacheTtlOf(input.providerId, input.fallbackTtlMs);
    const ttlSource = input.ttlSource ?? (hasExplicitTtl ? 'estimated' : 'fallback');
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
        ttlSource,
        expiresAt: input.lastRequestAt + ttlMs,
        expired,
        expiring,
        ...(estHitPct === undefined ? {} : { estHitPct }),
        ...(missExtraCost === undefined ? {} : { missExtraCost }),
        ...(missMultiple === undefined ? {} : { missMultiple }),
    };
}
