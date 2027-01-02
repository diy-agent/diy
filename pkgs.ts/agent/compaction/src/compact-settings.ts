// compact-settings.ts —— **压缩配置的唯一契约**（Work #350 重梳，2027-01-02 用户拍板）。
//
// 口径（2027-01-02 Work #357 起 7 个字段）：
//   · **一份配置文件、7 个字段**：`strategy` / `keepTurns` / `ceilingRatio` / `cacheTtlFallbackMs` /
//     `outputReserveTokens` / `headroomTokens` / `cacheHitDropAuto`；
//   · `strategy`：`recall`（找回记忆，缺省）｜ `summary`（摘要）—— 自动压缩的方式；
//     旧 `fold` / `recompute` 已删、不兼容；
//   · `keepTurns`（默认 0）：压缩后保留最近轮数（0 = 压到头）；自动 / 手动**同一参数**；
//   · `ceilingRatio`（默认 0.90）：水位触发比例（dsh 式：线 = min(W × 它, W − 输出预留 − 余量)）；
//   · `outputReserveTokens`（默认 64k）/ `headroomTokens`（默认 16k）：水位线给「这一次请求的输出」
//     留的额度（dsh 的 reservedCompletionTokens）与余量（dsh 的 headroomTokens）；取值 ≥ 0。
//   · `cacheTtlFallbackMs`（默认 24h）：无历史数据（或样本不足）时的缓存 TTL 兜底；
//     （原 `<home>/cache.json` 的 fallbackTtlMs 并进这里；cache.json 已删。）
//   · `cacheHitDropAuto`（默认 false）：命中率降幅是否自动触发压缩（默认只提示不自动压）。
//   · **逐字段默认**：没写的字段 = 缺省，写了的 = 用写的值；非法值 → 该字段回落缺省并记 issue；
//     文件不存在 = 全缺省（不抛，压缩配置不该挡住启动）。
//
// 文件位置：`<home>/bot/compact/compact.yaml`（读盘 / js-yaml 解析在 diy-runtime 与 app 层，
// 本文件是纯函数，禁止 import node:*）。

/** 压缩方式：找回记忆（recall，缺省）｜ 摘要（summary） */
export type CompactStrategy = 'recall' | 'summary';

export interface CompactSettings {
    strategy: CompactStrategy;
    keepTurns: number;
    ceilingRatio: number;
    cacheTtlFallbackMs: number;
    /** 输出预留（token；水位线的第二项 W − 它 − 余量；默认 64k） */
    outputReserveTokens: number;
    /** 余量（token；dsh 的 headroomTokens；默认 16k） */
    headroomTokens: number;
    /**
     * 「缓存命中率降幅」是否自动触发压缩（Work #357 u3）：**默认 false = 只提示不自动压**。
     * 该指标噪声大（一次换模型 / 压缩 / 源头冷启动就能把命中率拉下来），
     * 默认只展示在面板与快照里；人主动勾选才开启自动压缩。
     */
    cacheHitDropAuto: boolean;
}

/** 缓存 TTL 兜底合法范围：1 分钟 ~ 7 天（越界 / 非法回落 24h） */
export const CACHE_TTL_FALLBACK_MIN_MS = 60_000;
export const CACHE_TTL_FALLBACK_MAX_MS = 7 * 24 * 60 * 60_000;

// default-params-ok: 压缩配置缺省（Work #350：4 字段；折叠 / 截断旋钮已删）
export const DEFAULT_COMPACT_SETTINGS: CompactSettings = {
    strategy: 'recall',
    keepTurns: 0,
    ceilingRatio: 0.9,
    cacheTtlFallbackMs: 24 * 60 * 60_000,
    // 实测 output tokens max 26.5k（p99 4.7k）→ 64k 预留 ≈ 2× 历史最大；headroom 16k 给估算误差
    outputReserveTokens: 64_000,
    headroomTokens: 16_000,
    cacheHitDropAuto: false,
};

export interface CompactSettingsIssue {
    /** 出问题的键路径 */
    path: string;
    /** 人读说明（必带「已回落成什么」） */
    message: string;
}

function isFiniteNumber(v: unknown): v is number {
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 宽松归一：非法 / 缺省的字段各自回落缺省值，并往 `issues` 里记一条（调用方可选择打日志）。
 */
export function normalizeCompactSettings(raw: unknown, issues?: CompactSettingsIssue[]): CompactSettings {
    const src: Record<string, unknown> =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const out: CompactSettings = { ...DEFAULT_COMPACT_SETTINGS };
    const push = (path: string, message: string): void => {
        issues?.push({ path, message: `${path}：${message}` });
    };

    if (src['strategy'] !== undefined) {
        const v = src['strategy'];
        if (v === 'recall' || v === 'summary') out.strategy = v;
        else
            push(
                'strategy',
                `取值非法（合法值：recall / summary${v === 'fold' || v === 'recompute' ? '；旧值 fold / recompute 已删、不兼容' : ''}）→ 已回落 ${DEFAULT_COMPACT_SETTINGS.strategy}`,
            );
    }

    if (src['keepTurns'] !== undefined) {
        const v = src['keepTurns'];
        if (isFiniteNumber(v) && v >= 0) out.keepTurns = Math.floor(v);
        else push('keepTurns', `要是非负整数 → 已回落 ${DEFAULT_COMPACT_SETTINGS.keepTurns}`);
    }

    if (src['ceilingRatio'] !== undefined) {
        const v = src['ceilingRatio'];
        if (isFiniteNumber(v) && v > 0 && v <= 1) out.ceilingRatio = v;
        else push('ceilingRatio', `要求 0 < ceilingRatio ≤ 1 → 已回落 ${DEFAULT_COMPACT_SETTINGS.ceilingRatio}`);
    }

    if (src['cacheTtlFallbackMs'] !== undefined) {
        const v = src['cacheTtlFallbackMs'];
        if (isFiniteNumber(v) && v >= CACHE_TTL_FALLBACK_MIN_MS && v <= CACHE_TTL_FALLBACK_MAX_MS) {
            out.cacheTtlFallbackMs = Math.floor(v);
        } else {
            push(
                'cacheTtlFallbackMs',
                `要求 ${CACHE_TTL_FALLBACK_MIN_MS} ~ ${CACHE_TTL_FALLBACK_MAX_MS} 毫秒 → 已回落 ${DEFAULT_COMPACT_SETTINGS.cacheTtlFallbackMs}`,
            );
        }
    }

    if (src['outputReserveTokens'] !== undefined) {
        const v = src['outputReserveTokens'];
        if (isFiniteNumber(v) && v >= 0) out.outputReserveTokens = Math.floor(v);
        else push('outputReserveTokens', `要求非负整数 → 已回落 ${DEFAULT_COMPACT_SETTINGS.outputReserveTokens}`);
    }

    if (src['headroomTokens'] !== undefined) {
        const v = src['headroomTokens'];
        if (isFiniteNumber(v) && v >= 0) out.headroomTokens = Math.floor(v);
        else push('headroomTokens', `要求非负整数 → 已回落 ${DEFAULT_COMPACT_SETTINGS.headroomTokens}`);
    }

    if (src['cacheHitDropAuto'] !== undefined) {
        const v = src['cacheHitDropAuto'];
        if (typeof v === 'boolean') out.cacheHitDropAuto = v;
        else push('cacheHitDropAuto', `要求布尔值 → 已回落 ${DEFAULT_COMPACT_SETTINGS.cacheHitDropAuto}`);
    }

    return out;
}

/**
 * 只取「跟缺省不同」的字段 —— 写盘用（稀疏文件：没填的默认，填过的保留）。
 * 没写 / 等于缺省 → 不落盘；读的时候缺字段自动用缺省。
 */
export function compactOverridesOf(settings: CompactSettings): Partial<CompactSettings> {
    const out: Partial<CompactSettings> = {};
    if (settings.strategy !== DEFAULT_COMPACT_SETTINGS.strategy) out.strategy = settings.strategy;
    if (settings.keepTurns !== DEFAULT_COMPACT_SETTINGS.keepTurns) out.keepTurns = settings.keepTurns;
    if (settings.ceilingRatio !== DEFAULT_COMPACT_SETTINGS.ceilingRatio) out.ceilingRatio = settings.ceilingRatio;
    if (settings.cacheTtlFallbackMs !== DEFAULT_COMPACT_SETTINGS.cacheTtlFallbackMs) {
        out.cacheTtlFallbackMs = settings.cacheTtlFallbackMs;
    }
    if (settings.outputReserveTokens !== DEFAULT_COMPACT_SETTINGS.outputReserveTokens) {
        out.outputReserveTokens = settings.outputReserveTokens;
    }
    if (settings.headroomTokens !== DEFAULT_COMPACT_SETTINGS.headroomTokens) {
        out.headroomTokens = settings.headroomTokens;
    }
    if (settings.cacheHitDropAuto !== DEFAULT_COMPACT_SETTINGS.cacheHitDropAuto) {
        out.cacheHitDropAuto = settings.cacheHitDropAuto;
    }
    return out;
}

/**
 * 窗口 × 比例 ⇒ token 数（向下取整）。
 * 窗口未知 / ≤0 ⇒ **0**（不猜数：调用方约定 0 = 不触发）。
 */
export function ratioTokensOf(windowTokens: number, ratio: number): number {
    if (!(windowTokens > 0) || !(ratio > 0)) return 0;
    return Math.max(1, Math.floor(windowTokens * ratio));
}
