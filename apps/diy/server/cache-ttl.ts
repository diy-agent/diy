// cache-ttl.ts —— 缓存 TTL 的**数据驱动估算**（2026-12-30 与用户商定的算法；替代固定 TTL 表）。
//
// 背景 / 口径（2026-12-30 讨论 + 2026-12-31 用户纠偏「不是说按照新的算法进行 ttl 计算不用固定算法了嘛」）：
//   · 固定表（opencode-go=40m / 其它 5m）有两个问题：40m 来自旧数据（自证循环）；用户「见到过期就手动压缩」
//     把大 gap 的观察截断了（删失），尾巴样本不可信。
//   · 商定的算法 = 生存分析 / 条件失败率滚动窗口估计：
//       1) 逐请求看同一 (chat, bot) 的上一请求到本次的 idle = gap；
//          fail = cache_read / input < 0.5；hit 当右删失；
//       2) 剔除 known-reset / unexpected（前缀有意变了，不是 TTL 失效）；
//       3) 区间里发生压缩（manual / auto，人工或系统干预）→ 该观察删失（去掉，不当 fail 也不当 hit）；
//       4) 按 gap 分桶：贝叶斯平滑 f_b = (fail + A) / (n + A + B)（先验 p0≈2%，强度 20，抗小样本）；
//       5) isotonic 回归（PAVA）保证 f(t) 单调不降（缓存寿命只会随 idle 变差）；
//       6) 阈值 T = min { t : f(t) ≥ p* }（p* 默认 10%：愿意容忍的 miss 概率）；
//       7) 滚动窗口（默认最近 30 天）；某 provider 有效观察 < 100 → 退回固定表（冷启动兜底）。
//   · 结果按 provider 分组（TTL 是 provider 属性）；底栏「缓存剩余」与自动压缩触发共用同一份估计。
//
// 估算在服务端异步刷新（10 分钟一次，见 app.ts），运行期读内存快照（同步）。

import { parseModelKey } from '@diy-agent/model-runtime';

import { cacheTtlOf } from './cache-state';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 估算窗口：最近 30 天 */
export const CACHE_TTL_WINDOW_MS = 30 * DAY;
/** 某 provider 有效观察少于此数 → 退回固定 TTL 表（冷启动 / 小样本兜底） */
export const CACHE_TTL_MIN_OBSERVATIONS = 100;
/** 判缓存失效的命中率阈值：cache_read / input < 0.5 视为 fail */
export const CACHE_TTL_FAIL_HIT_RATIO = 0.5;
/** 可接受 miss 概率 p*（f(t) 首次 ≥ p* 的 t 即 T） */
export const CACHE_TTL_TARGET_FAIL_RATE = 0.1;
/** 最小 TTL 下限 / 上限（防止噪声给出极端值） */
export const CACHE_TTL_MIN_MS = 1 * MIN;
export const CACHE_TTL_MAX_MS = 24 * HOUR;

/** 分桶边界（毫秒）；覆盖 0–30d，越界样本并入最后一桶（≥30d 视为必然过期） */
export const CACHE_TTL_BIN_EDGES_MS: readonly number[] = [
    0,
    1 * MIN,
    2 * MIN,
    5 * MIN,
    10 * MIN,
    15 * MIN,
    20 * MIN,
    30 * MIN,
    40 * MIN,
    50 * MIN,
    60 * MIN,
    90 * MIN,
    120 * MIN,
    4 * HOUR,
    8 * HOUR,
    24 * HOUR,
    3 * DAY,
    7 * DAY,
    30 * DAY,
];

/** 贝叶斯平滑先验：p0 = 2%，强度 20（A=0.4, B=19.6；小样本桶 1 fail/1 观察仍 <10%，2 fail/3 次才过线） */
const PRIOR_FAIL = 0.02;
const PRIOR_STRENGTH = 20;
const PRIOR_A = PRIOR_FAIL * PRIOR_STRENGTH;
const PRIOR_B = (1 - PRIOR_FAIL) * PRIOR_STRENGTH;

export interface CacheTtlRequestRow {
    readonly chatId: string;
    readonly botId: string;
    readonly modelKey: string | null;
    /** 请求完成时刻（ms） */
    readonly at: number;
    /** 请求起始时刻（ms；缺省 = at） */
    readonly startedAt?: number;
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    /** prefix_verdict 裸 kind（append / known-reset / unexpected；缺省 = 无判定） */
    readonly prefixVerdictKind?: 'append' | 'known-reset' | 'unexpected';
    readonly id?: number;
}

export interface CacheTtlCompactionRow {
    readonly chatId: string;
    readonly botId: string;
    /** 压缩发生的时刻（ms） */
    readonly at: number;
}

export interface CacheTtlProviderStat {
    readonly provider: string;
    readonly ttlMs: number;
    readonly estimated: boolean;
    readonly observations: number;
    readonly failures: number;
    /** 各桶（用于排障 / 图） */
    readonly bins?: ReadonlyArray<{ fromMs: number; toMs: number; n: number; fail: number; rate: number }>;
}

export interface CacheTtlEstimate {
    readonly computedAt: number;
    /** provider → TTL（ms）；'' = 未知 provider */
    readonly byProvider: Readonly<Record<string, number>>;
    readonly details: Readonly<Record<string, CacheTtlProviderStat>>;
}

export interface EstimateCacheTtlOptions {
    readonly now?: number;
    readonly windowMs?: number;
    readonly minObservations?: number;
    readonly targetFailRate?: number;
    /** 无数据 / 小样本时的兜底 TTL（ms；缺省 24h；来自 `<home>/cache.json`） */
    readonly fallbackMs?: number;
}

function providerOf(modelKey: string | null): string {
    if (modelKey === null || modelKey === '') return '';
    try {
        return parseModelKey(modelKey).provider ?? '';
    } catch {
        return '';
    }
}

/** 找区间 (prevAt, curAt] 内有没有同 (chat,bot) 的压缩（时间排序数组 + 线性前进游标） */
function makeCompactionLookup(compactions: readonly CacheTtlCompactionRow[]) {
    const byKey = new Map<string, number[]>();
    for (const c of compactions) {
        const key = `${c.chatId}\u0000${c.botId}`;
        const list = byKey.get(key);
        if (list === undefined) byKey.set(key, [c.at]);
        else list.push(c.at);
    }
    for (const list of byKey.values()) list.sort((a, b) => a - b);
    return (chatId: string, botId: string, afterAt: number, untilAt: number): boolean => {
        const list = byKey.get(`${chatId}\u0000${botId}`);
        if (list === undefined || list.length === 0) return false;
        // 二分找第一个 > afterAt
        let lo = 0;
        let hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (list[mid]! > afterAt) hi = mid;
            else lo = mid + 1;
        }
        return lo < list.length && list[lo]! <= untilAt;
    };
}

/** PAVA（isotonic 回归，非降）：返回与 values 等长的单调非降序列 */
export function isotonicNonDecreasing(values: readonly number[], weights: readonly number[]): number[] {
    const blocks: Array<{ sumWv: number; sumW: number; len: number }> = [];
    for (let i = 0; i < values.length; i += 1) {
        const w = weights[i]! > 0 ? weights[i]! : 1;
        blocks.push({ sumWv: values[i]! * w, sumW: w, len: 1 });
        while (blocks.length >= 2) {
            const a = blocks[blocks.length - 2]!;
            const b = blocks[blocks.length - 1]!;
            if (a.sumWv / a.sumW <= b.sumWv / b.sumW) break;
            a.sumWv += b.sumWv;
            a.sumW += b.sumW;
            a.len += b.len;
            blocks.pop();
        }
    }
    const out: number[] = [];
    for (const b of blocks) {
        const v = b.sumWv / b.sumW;
        for (let i = 0; i < b.len; i += 1) out.push(v);
    }
    return out;
}

/** 纯函数：从历史请求 + 压缩事件估各 provider 的 TTL（T = min{t : f(t) ≥ p*}） */
export function estimateCacheTtl(
    requests: readonly CacheTtlRequestRow[],
    compactions: readonly CacheTtlCompactionRow[] = [],
    options: EstimateCacheTtlOptions = {},
): CacheTtlEstimate {
    const now = options.now ?? Date.now();
    const windowMs = options.windowMs ?? CACHE_TTL_WINDOW_MS;
    const minObs = options.minObservations ?? CACHE_TTL_MIN_OBSERVATIONS;
    const target = options.targetFailRate ?? CACHE_TTL_TARGET_FAIL_RATE;
    const cutoff = now - windowMs;
    const hasCompaction = makeCompactionLookup(compactions);

    // 按 (chat, bot) 分组的窗口内请求，按 at 升序
    const groups = new Map<string, CacheTtlRequestRow[]>();
    for (const r of requests) {
        if (r.at < cutoff) continue;
        const key = `${r.chatId}\u0000${r.botId}`;
        const list = groups.get(key);
        if (list === undefined) groups.set(key, [r]);
        else list.push(r);
    }
    const buckets = new Map<string, { counts: number[]; fails: number[] }>();
    const binCount = CACHE_TTL_BIN_EDGES_MS.length - 1;
    const totalByProvider = new Map<string, number>();

    for (const [key, list] of groups) {
        list.sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0));
        for (let i = 1; i < list.length; i += 1) {
            const prev = list[i - 1]!;
            const cur = list[i]!;
            const started = cur.startedAt ?? cur.at;
            const gap = started - prev.at;
            if (!(gap > 0)) continue;
            // 压缩干预 → 删失（该观察不计入 f(t)）
            if (hasCompaction(cur.chatId, cur.botId, prev.at, cur.at)) continue;
            // 前缀有意变了（known-reset）/ 前缀异常（unexpected）→ 不是 TTL 失效，剔除
            if (cur.prefixVerdictKind === 'known-reset' || cur.prefixVerdictKind === 'unexpected') continue;
            if (!(cur.inputTokens > 0)) continue;
            const provider = providerOf(cur.modelKey);
            const fail = cur.cacheReadTokens / cur.inputTokens < CACHE_TTL_FAIL_HIT_RATIO ? 1 : 0;
            totalByProvider.set(provider, (totalByProvider.get(provider) ?? 0) + 1);
            // 分桶：最后一个边界是 30d，>=30d 并入最后一桶
            let bin = 0;
            while (bin < binCount - 1 && gap >= CACHE_TTL_BIN_EDGES_MS[bin + 1]!) bin += 1;
            let b = buckets.get(provider);
            if (b === undefined) {
                b = { counts: new Array<number>(binCount).fill(0), fails: new Array<number>(binCount).fill(0) };
                buckets.set(provider, b);
            }
            b.counts[bin]! += 1;
            b.fails[bin]! += fail;
        }
    }

    const byProvider: Record<string, number> = {};
    const details: Record<string, CacheTtlProviderStat> = {};
    const allProviders = new Set<string>([...buckets.keys(), ...totalByProvider.keys()]);
    for (const provider of allProviders) {
        const b = buckets.get(provider);
        const observations = totalByProvider.get(provider) ?? 0;
        const fallback = cacheTtlOf(provider === '' ? undefined : provider, options.fallbackMs);
        if (b === undefined || observations < minObs) {
            byProvider[provider] = fallback;
            details[provider] = { provider, ttlMs: fallback, estimated: false, observations, failures: 0 };
            continue;
        }
        const failures = b.fails.reduce((a, x) => a + x, 0);
        // 只对**有观察**的桶做平滑 + isotonic（空桶不参与，否则先验权重会把交叉点拖低）
        const observed = b.counts
            .map((n, idx) => ({ idx, n, fail: b.fails[idx]! }))
            .filter((x) => x.n > 0);
        const rates = observed.map((x) => (x.fail + PRIOR_A) / (x.n + PRIOR_A + PRIOR_B));
        const weights = observed.map((x) => x.n + PRIOR_A + PRIOR_B);
        const iso = isotonicNonDecreasing(rates, weights);
        let crossing: number | null = null;
        for (let i = 0; i < observed.length; i += 1) {
            if (iso[i]! >= target) {
                crossing = Math.max(
                    CACHE_TTL_MIN_MS,
                    Math.min(CACHE_TTL_MAX_MS, CACHE_TTL_BIN_EDGES_MS[observed[i]!.idx]!),
                );
                break;
            }
        }
        const ttlMs = crossing ?? fallback;
        byProvider[provider] = ttlMs;
        details[provider] = {
            provider,
            ttlMs,
            estimated: crossing !== null,
            observations,
            failures,
            bins: b.counts
                .map((n, idx) => ({
                    fromMs: CACHE_TTL_BIN_EDGES_MS[idx]!,
                    toMs: CACHE_TTL_BIN_EDGES_MS[idx + 1]!,
                    n,
                    fail: b.fails[idx]!,
                    rate: (b.fails[idx]! + PRIOR_A) / (n + PRIOR_A + PRIOR_B),
                }))
                .filter((x) => x.n > 0),
        };
    }
    return { computedAt: now, byProvider, details };
}

/** 估算结果 → 某 provider 的 TTL（ms；没估过 → 配置兜底，默认 24h） */
export function cacheTtlFor(
    estimate: CacheTtlEstimate | undefined,
    providerId?: string | null,
    fallbackMs?: number,
): number {
    const id = providerId?.trim() ?? '';
    if (estimate !== undefined) {
        const hit = estimate.byProvider[id];
        if (hit !== undefined) return hit;
    }
    return cacheTtlOf(id === '' ? undefined : id, fallbackMs);
}

/** 某 provider 的 TTL 来源：动态估计（样本足够）还是兜底（不向用户展示剩余时间） */
export function cacheTtlSourceOf(
    estimate: CacheTtlEstimate | undefined,
    providerId?: string | null,
): 'estimated' | 'fallback' {
    const id = providerId?.trim() ?? '';
    return estimate?.details[id]?.estimated === true ? 'estimated' : 'fallback';
}

/** 空估算（启动 / 刷新前兜底：全走配置兜底） */
export function emptyCacheTtlEstimate(now = Date.now()): CacheTtlEstimate {
    return { computedAt: now, byProvider: {}, details: {} };
}

// ─── DB 读取（服务端定时刷新用） ───

interface ReadDb {
    prepare(sql: string): { all(...params: unknown[]): Promise<unknown[]> };
}

interface RawTtlRow {
    chat_id?: unknown;
    bot_id?: unknown;
    model_key?: unknown;
    at?: unknown;
    started_at?: unknown;
    input_tokens?: unknown;
    cache_read_tokens?: unknown;
    prefix_verdict?: unknown;
    id?: unknown;
}

function verdictKindOf(raw: unknown): CacheTtlRequestRow['prefixVerdictKind'] {
    if (typeof raw !== 'string' || raw === '') return undefined;
    try {
        const parsed = JSON.parse(raw) as { kind?: unknown };
        if (parsed.kind === 'append' || parsed.kind === 'known-reset' || parsed.kind === 'unexpected') {
            return parsed.kind;
        }
    } catch {
        /* 坏 JSON → 无判定 */
    }
    return undefined;
}

/** 从 DB 读最近窗口的请求 + 压缩，跑估算（异步；刷新用） */
export async function readCacheTtlEstimate(
    db: ReadDb,
    options: EstimateCacheTtlOptions = {},
): Promise<CacheTtlEstimate> {
    const now = options.now ?? Date.now();
    const windowMs = options.windowMs ?? CACHE_TTL_WINDOW_MS;
    const cutoff = now - windowMs;
    let hasStarted = false;
    let hasVerdict = false;
    try {
        const cols = (await db.prepare('PRAGMA table_info(agent_turn_requests)').all()) as Array<{ name?: unknown }>;
        const names = new Set(cols.map((c) => String(c.name ?? '')));
        hasStarted = names.has('started_at');
        hasVerdict = names.has('prefix_verdict');
    } catch {
        /* 旧库：按缺列处理 */
    }
    const sql =
        'SELECT ' +
        [
            'chat_id',
            'bot_id',
            'model_key',
            'at',
            'input_tokens',
            'cache_read_tokens',
            'id',
            hasStarted ? 'started_at' : 'NULL AS started_at',
            hasVerdict ? 'prefix_verdict' : 'NULL AS prefix_verdict',
        ].join(', ') +
        ' FROM agent_turn_requests WHERE cost IS NOT NULL AND at >= ? ORDER BY at, id';
    const rawRows = (await db.prepare(sql).all(cutoff)) as RawTtlRow[];
    const requests: CacheTtlRequestRow[] = [];
    for (const r of rawRows) {
        const at = Number(r.at);
        if (!Number.isFinite(at)) continue;
        const startedAt = typeof r.started_at === 'number' && Number.isFinite(r.started_at) ? r.started_at : undefined;
        const verdictKind = verdictKindOf(r.prefix_verdict);
        requests.push({
            chatId: String(r.chat_id ?? ''),
            botId: String(r.bot_id ?? ''),
            modelKey: typeof r.model_key === 'string' ? r.model_key : null,
            at,
            ...(startedAt === undefined ? {} : { startedAt }),
            inputTokens: Number(r.input_tokens ?? 0),
            cacheReadTokens: Number(r.cache_read_tokens ?? 0),
            ...(verdictKind === undefined ? {} : { prefixVerdictKind: verdictKind }),
            id: Number(r.id ?? 0),
        });
    }
    let compactions: CacheTtlCompactionRow[] = [];
    try {
        const compRows = (await db
            .prepare('SELECT chat_id, bot_id, at FROM agent_context_compactions WHERE at >= ?')
            .all(cutoff)) as Array<{ chat_id?: unknown; bot_id?: unknown; at?: unknown }>;
        compactions = compRows
            .map((c) => ({ chatId: String(c.chat_id ?? ''), botId: String(c.bot_id ?? ''), at: Number(c.at) }))
            .filter((c) => Number.isFinite(c.at));
    } catch {
        /* 旧库没有压缩表：无删失信息 */
    }
    return estimateCacheTtl(requests, compactions, options);
}
