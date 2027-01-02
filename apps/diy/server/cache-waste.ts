// cache-waste.ts —— 「缓存失效多花钱」（Work #357 u2）。
//
// 口径（2027-01-02 用户拍板）：
//   · 失效请求：`cache_read / input < 0.5`（与 TTL 估计同一 fail 线 CACHE_TTL_FAIL_HIT_RATIO）；
//   · 失效多花（单请求，USD）= (input − cache_read) × (input价 − cacheRead价) × 峰谷倍率 ÷ 1e6；
//     · 模型无价目（没有 rates.cost）→ 不计钱（extra = 0），但仍算 failed；
//     · 有 input 价、没 cacheRead 价 → cacheRead 价按 input 价 ÷ 10 统一估（用户口径）；
//   · 按天聚合（本地日期 YYYY-MM-DD）+ 最近 30 天；占比 = 当日 extra ÷ 当日总 cost；阈值 10%；
//   · 只看失效请求的「多花」——普通请求的非缓存部分本来就要花，不算多花（2027-01-02 用户确认）。
//
// 纯函数：不读库、不看钟（`now` 由调用方给）—— 单测能钉住每个数字。
// 读库（`agent_turn_requests` 最近 30 天）在 app.ts 的 `readCacheWasteOf` 里。

/** 模型价目（结构同 ModelRates；不直引 botsdk 内部路径，跨群只认结构） */
export interface CacheWasteModelRates {
    readonly input: number;
    readonly output?: number;
    readonly cacheRead?: number;
}

/** 算价器的倍率口（结构同 ModelPricing.multiplierOf；只取 factor） */
export interface CacheWastePricing {
    multiplierOf(
        model: { readonly providerId?: string; readonly modelId: string },
        at?: Date,
    ): { readonly factor: number };
}

/** 统计窗口：最近 30 天（含今天） */
export const CACHE_WASTE_WINDOW_DAYS = 30;
/** 失效判据：cache_read / input 低于它 = 失效（与 TTL 估计的 fail 线同一个数） */
export const CACHE_WASTE_FAIL_RATIO = 0.5;
/** 阈值：当日「失效多花 ÷ 总花费」≥ 它 = 多花钱（10%） */
export const CACHE_WASTE_THRESHOLD = 0.1;
/** 模型没有 cacheRead 价目时的统一倍数估计：cacheRead 价 = input 价 ÷ 它（默认 10） */
export const CACHE_WASTE_CACHE_READ_RATE_DIVISOR = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 一条请求行（`agent_turn_requests` 的四个数字 + 模型键） */
export interface CacheWasteRequestRow {
    readonly modelKey: string | null;
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    readonly cost: number;
    readonly at: number;
}

/** 按天的一格：缓存失效多花钱 */
export interface CacheWasteDay {
    /** 本地日期 YYYY-MM-DD */
    date: string;
    /** 当天请求数 / 失效（cache_read ÷ input < failRatio）的条数 */
    requests: number;
    failed: number;
    /** 失效多花（USD） */
    extraUsd: number;
    /** 当天总花费（USD，已记录的 cost 之和） */
    costUsd: number;
    /** extraUsd ÷ costUsd（costUsd ≤ 0 ⇒ 0） */
    ratio: number;
}

/** 缓存失效多花钱快照（进 triggers 快照） */
export interface CacheWasteSnapshot {
    windowDays: number;
    /** 失效判据：cache_read / input < failRatio */
    failRatio: number;
    /** 阈值：当日占比 ≥ 它 = 多花钱 */
    threshold: number;
    /** 最近 windowDays 天（按日期升序；没有请求的日子不给） */
    days: CacheWasteDay[];
    total: { requests: number; failed: number; extraUsd: number; costUsd: number; ratio: number };
    /** 汇总占比 ≥ 阈值 */
    over: boolean;
}

/** 模型价目（`modelRatesOf` 的返回形状） */
export interface CacheWasteRates {
    readonly providerId: string;
    readonly modelId: string;
    readonly cost?: CacheWasteModelRates;
}

export interface CacheWasteInput {
    readonly rows: readonly CacheWasteRequestRow[];
    /** modelKey → 价目（`modelRatesOf`；没有 = undefined） */
    readonly ratesOf: (modelKey: string) => CacheWasteRates | undefined;
    readonly pricing: CacheWastePricing;
    /** 现在（决定「最近 N 天」的窗口）；缺省 Date.now() */
    readonly now?: number;
    readonly windowDays?: number;
    readonly failRatio?: number;
    readonly threshold?: number;
}

/** 本地日期 YYYY-MM-DD */
export function cacheWasteDateOf(at: number): string {
    const d = new Date(at);
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${String(d.getFullYear())}-${month}-${day}`;
}

/** 窗口起点（本地零点；最近 windowDays 天 = 今天 + 前 windowDays-1 天） */
export function cacheWasteCutoffOf(now: number, windowDays: number = CACHE_WASTE_WINDOW_DAYS): number {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return start.getTime() - (Math.max(1, windowDays) - 1) * DAY_MS;
}

/** 单条失效请求多花（USD）；非失效请求给 0（调用方只在 failed 时用） */
function extraUsdOf(
    row: CacheWasteRequestRow,
    rates: CacheWasteRates | undefined,
    pricing: CacheWastePricing,
): number {
    if (rates?.cost === undefined) return 0;
    const input = Math.max(0, row.inputTokens);
    const cacheRead = Math.max(0, Math.min(input, row.cacheReadTokens));
    const miss = input - cacheRead;
    if (miss <= 0) return 0;
    const inputRate = rates.cost.input;
    const cacheReadRate = rates.cost.cacheRead ?? inputRate / CACHE_WASTE_CACHE_READ_RATE_DIVISOR;
    if (!(inputRate > cacheReadRate)) return 0;
    const factor = pricing.multiplierOf({ providerId: rates.providerId, modelId: rates.modelId }, new Date(row.at)).factor;
    return (miss * (inputRate - cacheReadRate) * factor) / 1_000_000;
}

/**
 * 缓存失效多花钱：按天 30 天统计 + 汇总。
 *
 * 只统计 `at >= 窗口起点` 的行（调用方也可先按窗口过滤；这里再兜一层）。
 */
export function cacheWasteOf(input: CacheWasteInput): CacheWasteSnapshot {
    const windowDays = input.windowDays ?? CACHE_WASTE_WINDOW_DAYS;
    const failRatio = input.failRatio ?? CACHE_WASTE_FAIL_RATIO;
    const threshold = input.threshold ?? CACHE_WASTE_THRESHOLD;
    const now = input.now ?? Date.now();
    const cutoff = cacheWasteCutoffOf(now, windowDays);

    interface Acc {
        date: string;
        requests: number;
        failed: number;
        extraUsd: number;
        costUsd: number;
    }
    const byDate = new Map<string, Acc>();
    for (const row of input.rows) {
        if (!Number.isFinite(row.at) || row.at < cutoff) continue;
        const date = cacheWasteDateOf(row.at);
        let acc = byDate.get(date);
        if (acc === undefined) {
            acc = { date, requests: 0, failed: 0, extraUsd: 0, costUsd: 0 };
            byDate.set(date, acc);
        }
        const inputTokens = Math.max(0, Number(row.inputTokens) || 0);
        const cacheReadTokens = Math.max(0, Number(row.cacheReadTokens) || 0);
        const cost = Number.isFinite(row.cost) ? row.cost : 0;
        acc.requests += 1;
        acc.costUsd += cost;
        const failed = inputTokens > 0 && cacheReadTokens / inputTokens < failRatio;
        if (failed) {
            acc.failed += 1;
            const rates = row.modelKey === null ? undefined : input.ratesOf(row.modelKey);
            acc.extraUsd += extraUsdOf({ ...row, inputTokens, cacheReadTokens }, rates, input.pricing);
        }
    }

    const days: CacheWasteDay[] = [...byDate.values()]
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((acc) => ({
            date: acc.date,
            requests: acc.requests,
            failed: acc.failed,
            extraUsd: acc.extraUsd,
            costUsd: acc.costUsd,
            ratio: acc.costUsd > 0 ? acc.extraUsd / acc.costUsd : 0,
        }));

    const total = days.reduce(
        (sum, day) => ({
            requests: sum.requests + day.requests,
            failed: sum.failed + day.failed,
            extraUsd: sum.extraUsd + day.extraUsd,
            costUsd: sum.costUsd + day.costUsd,
            ratio: 0,
        }),
        { requests: 0, failed: 0, extraUsd: 0, costUsd: 0, ratio: 0 },
    );
    total.ratio = total.costUsd > 0 ? total.extraUsd / total.costUsd : 0;

    return {
        windowDays,
        failRatio,
        threshold,
        days,
        total,
        over: total.costUsd > 0 && total.ratio >= threshold,
    };
}
