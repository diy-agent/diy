// context-guard.ts —— 压缩触发判定（**发请求前**统一口径，Work #350）。
//
// 口径（2027-01-02 用户拍板）：
//   · 判定只有一个入口 `shouldCompact(facts)`：水位 / 缓存 TTL / 命中率降幅 —— 不区分轮首与轮中
//     （调用方在**每次发请求前**用同一份事实调它）；
//   · 水位线（dsh 式，Work #357）= `min(W × ceilingRatio, W − 输出预留 − 余量)`（缺省 0.90 / 64k / 16k；
//     小窗口的第二项 ≤ 0 退回比例项）；调用方不给 watermarkTriggerTokens 时才退回 `W × ceilingRatio`；
//   · 缓存类触发的最少上下文 = 100k（`CACHE_COMPACT_MIN_TOKENS`）；
//   · 旧「轮内折叠视图」护栏（watermarkOf / guardMessages / foldedIds）已删 ——
//     轮内到线不再折视图，而是同一条触发判定 → 压缩（压完原请求接着发）。
//   · `foldToolText` 仍是 `history.messages` 的 `toolView: 'folded'` 用的折叠实现（独立工具，不参与触发）。

import type { ModelMessage } from 'ai';

import { DEFAULT_COMPACT_SETTINGS, estimateTokensOf, ratioTokensOf } from '@diy-agent/compaction';

/** 折叠文本时的参数（旧 #334 u3；`history.messages` toolView:'folded' 用） */
interface FoldTextCtx {
    readonly minChars: number;
    readonly headChars: number;
    readonly tailChars: number;
    readonly resumeOf?: (toolCallId: string) => string | undefined;
}

/** foldToolText 的固定参数（原来的 3 个配置字段已删：它们对压缩行为没有影响） */
const FOLD_MIN_CHARS = 2000;
const FOLD_HEAD_CHARS = 200;
const FOLD_TAIL_CHARS = 200;

/** 缓存过期触发的上下文最小规模：太小的上下文压缩收益覆盖不了语义损失（讨论里的 >100k 口径） */
export const CACHE_COMPACT_MIN_TOKENS = 100_000;

/** 命中率降幅触发的阈值 p*（期望 miss 概率 ≥ 它 = 降幅到边缘；与 cache-ttl §4.2 同值） */
export const CACHE_HIT_DROP_TARGET_FAIL_RATE = 0.1;

/**
 * 缓存过期触发判定（与 token 水位统一入口，纯函数）：
 * idle ≥ TTL 且上下文规模够大（≥ minTokens）才值得压缩。
 */
export function cacheExpiredTriggerOf(input: {
    cacheTtlMs?: number;
    idleMs?: number;
    totalTokens: number;
    minTokens?: number;
}): boolean {
    const ttl = input.cacheTtlMs;
    const idle = input.idleMs;
    if (ttl === undefined || !(ttl > 0) || idle === undefined) return false;
    return idle >= ttl && input.totalTokens >= (input.minTokens ?? CACHE_COMPACT_MIN_TOKENS);
}

/**
 * 统一压缩触发判定（`shouldCompact`，Work #350）：**发请求前**判一次 —— 水位 / 缓存过期 /
 * 命中率降幅走同一条判定，不区分轮首与轮中。
 *
 * 优先级：水位（更硬，顶窗口）→ 缓存过期（idle ≥ TTL 且上下文够大）→ 命中率降幅。
 * 纯函数：不读钟、不读盘，所有事实由调用方给。
 */
/** 压缩原因的稳定枚举（#321 §4.4；压缩卡 / 账本 / 排障共用） */
export type CompactReasonCode =
    | 'context-watermark'
    | 'cache-ttl-estimated'
    | 'cache-ttl-fallback'
    | 'cache-hit-drop'
    | 'manual'
    | 'prefix-changed'
    | 'model-changed'
    | 'forced-uncontrolled'
    | 'prefix-overflow'
    | 'prefix-break';

export type ShouldCompactTrigger = 'context-watermark' | 'cache-ttl' | 'cache-hit-drop';

/** 宿主注入的缓存 TTL 估计事实（#321 §4.2/4.3/4.4；app 侧从 cacheTtlEstimate 构造） */
export interface CacheTtlFacts {
    ttlMs: number;
    source: 'estimated' | 'fallback';
    provider: string;
    estimated: boolean;
    observations: number;
    incidents: number;
    fallbackMs: number;
    lowerMs: number;
    /** 当前 gap 的期望 miss 概率 f(gap)；无估计 / 无样本 = undefined */
    missProbAt: (gapMs: number) => number | undefined;
    /** 当前 gap 所在桶的历史命中率（原始）；无估计 / 无样本 = undefined */
    bucketHitRateAt: (gapMs: number) => number | undefined;
    /** 降幅触发阈值 p*（f(gap) ≥ 它 = 已到降幅边缘） */
    targetFailRate: number;
}

export interface ShouldCompactFacts {
    /** 上下文占用（token）：上一轮最后一步实测 usage.inputTokens 与上下文估算的较大值 */
    usedTokens: number | null;
    /** 模型窗口上限（token）；null = 未知（水位不判） */
    windowTokens: number | null;
    /** 窗口占比触发线比例（W×ceilingRatio；缺省 0.90） */
    ceilingRatio?: number;
    /**
     * 水位触发线（token）—— 调用方按 dsh 式算好传进来：
     * `min(W × ceilingRatio, W − 输出预留 − 余量)`。给了就用它，不给才用 `W × ceilingRatio`。
     */
    watermarkTriggerTokens?: number;
    /** 距上一次模型请求**结束**的空闲时长（ms） */
    idleMs?: number;
    /** 模型 prompt cache TTL（ms；宿主注入的估计值或配置兜底） */
    cacheTtlMs?: number;
    /** TTL 来源：estimated = 动态估计；fallback = 配置兜底 */
    cacheTtlSource?: 'estimated' | 'fallback';
    /** provider / 估计详情（压缩卡数据） */
    cacheProvider?: string;
    cacheProviderTtl?: { estimated: boolean; observations: number; incidents: number; fallbackMs: number; lowerMs?: number };
    /** 当前 gap 的期望 miss 概率 f(gap)（cache-hit-drop 用） */
    cacheHitMissProb?: number;
    /** 降幅触发阈值 p*（缺省 0.1） */
    cacheHitTarget?: number;
    /** 当前 gap 所在桶的历史命中率 */
    cacheBucketHitRate?: number;
    /** 缓存过期判定的上下文规模（token）；缺省 = usedTokens */
    cacheTokens?: number;
    /** 缓存过期触发的最少上下文 token（缺省 100k） */
    cacheMinTokens?: number;
}

export interface ShouldCompactDecision {
    /** 触发原因；null = 不压 */
    trigger: ShouldCompactTrigger | null;
    /** 稳定原因枚举；null = 不压 */
    reasonCode: CompactReasonCode | null;
    /** 压缩卡 / 排障要的数据（触发时才有） */
    data: {
        usedTokens?: number;
        triggerTokens?: number;
        idleMs?: number;
        ttlMs?: number;
        ttlSource?: 'estimated' | 'fallback';
        provider?: string;
        providerTtl?: { estimated: boolean; observations: number; incidents: number; fallbackMs: number; lowerMs?: number };
        bucketHitRate?: number;
        missProb?: number;
        missProbThreshold?: number;
    };
}

export function shouldCompact(facts: ShouldCompactFacts): ShouldCompactDecision {
    const used = facts.usedTokens;
    const line =
        facts.watermarkTriggerTokens ??
        ratioTokensOf(facts.windowTokens ?? 0, facts.ceilingRatio ?? DEFAULT_COMPACT_SETTINGS.ceilingRatio);
    if (used !== null && line > 0 && used >= line) {
        return {
            trigger: 'context-watermark',
            reasonCode: 'context-watermark',
            data: {
                ...(used === null ? {} : { usedTokens: used }),
                ...(line > 0 ? { triggerTokens: line } : {}),
            },
        };
    }
    const ttl = facts.cacheTtlMs;
    const idle = facts.idleMs;
    const cacheTokens = facts.cacheTokens ?? used ?? 0;
    const ttlSource = facts.cacheTtlSource ?? 'estimated';
    const cacheData = {
        ...(idle === undefined ? {} : { idleMs: idle }),
        ...(ttl === undefined ? {} : { ttlMs: ttl }),
        ttlSource,
        ...(facts.cacheProvider === undefined ? {} : { provider: facts.cacheProvider }),
        ...(facts.cacheProviderTtl === undefined ? {} : { providerTtl: facts.cacheProviderTtl }),
        ...(facts.cacheBucketHitRate === undefined ? {} : { bucketHitRate: facts.cacheBucketHitRate }),
        ...(facts.cacheHitMissProb === undefined ? {} : { missProb: facts.cacheHitMissProb }),
        ...(facts.cacheHitMissProb === undefined
            ? {}
            : { missProbThreshold: facts.cacheHitTarget ?? CACHE_HIT_DROP_TARGET_FAIL_RATE }),
        ...(used === null ? {} : { usedTokens: cacheTokens }),
    };
    if (
        cacheExpiredTriggerOf({
            ...(ttl === undefined ? {} : { cacheTtlMs: ttl }),
            ...(idle === undefined ? {} : { idleMs: idle }),
            totalTokens: cacheTokens,
            ...(facts.cacheMinTokens === undefined ? {} : { minTokens: facts.cacheMinTokens }),
        })
    ) {
        return {
            trigger: 'cache-ttl',
            reasonCode: ttlSource === 'fallback' ? 'cache-ttl-fallback' : 'cache-ttl-estimated',
            data: {
                ...cacheData,
            },
        };
    }
    // 命中率降幅边缘（#321 §4.3）：当前 gap 的期望 miss 概率 f(gap) ≥ p*（默认 10%）
    if (
        cacheTokens >= (facts.cacheMinTokens ?? CACHE_COMPACT_MIN_TOKENS) &&
        facts.cacheHitMissProb !== undefined &&
        facts.cacheHitMissProb >= (facts.cacheHitTarget ?? CACHE_HIT_DROP_TARGET_FAIL_RATE)
    ) {
        return {
            trigger: 'cache-hit-drop',
            reasonCode: 'cache-hit-drop',
            data: {
                ...cacheData,
            },
        };
    }
    return { trigger: null, reasonCode: null, data: {} };
}

/**
 * 本步要发的消息估算（token）。
 *
 * 用 `estimateTokensOf`（CJK 1 字 1 token、其余 4 字符 1 token）：与压缩判据同一口径，
 * 两处各写一套就会漂成「压缩觉得没超、水位觉得超」。
 */
export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
    let total = 0;
    for (const message of messages) total += estimateTokensOf(JSON.stringify(message));
    return total;
}

/**
 * 拆开「bash 结果 YAML 头 + 正文」（#334 u3）：头（`---\n…\n---\n`，含 `truncated:` 字段）逐字保留，
 * **只折正文**。不像 bash 头（没有头 / 头里没 `truncated:`）⇒ null（整段当正文折）。
 */
function splitBashHead(text: string): { head: string; body: string } | null {
    if (!text.startsWith('---\n')) return null;
    const end = text.indexOf('\n---\n', 4);
    if (end < 0) return null;
    const head = text.slice(0, end + 5);
    if (!/\ntruncated:/.test(head)) return null;
    return { head, body: text.slice(end + 5) };
}

/** 头里原有 truncated.resume（比如 64KB 投递上限写进去的）—— 没有 = undefined */
function resumeOfHead(head: string): string | undefined {
    const m = /^[ \t]+resume:[ \t]*(.+)$/m.exec(head);
    if (m === null) return undefined;
    const raw = m[1]!.trim();
    const unquoted = /^".*"$/.test(raw) ? (JSON.parse(raw) as string) : raw;
    return unquoted === '' ? undefined : unquoted;
}

/** 头里已有的 truncated 记录（{ offset, size }；`truncated: false` / 没有 → undefined） */
function truncatedOfHead(head: string): { offset: number; size: number } | undefined {
    const block = /^truncated:\n((?:[ \t]+[^\n]*(?:\n|$))*)/m.exec(head);
    if (block === null) return undefined;
    const o = /^[ \t]+offset:[ \t]*(\d+)/m.exec(block[1]!);
    const s = /^[ \t]+size:[ \t]*(\d+)/m.exec(block[1]!);
    if (o === null || s === null) return undefined;
    return { offset: Number(o[1]), size: Number(s[1]) };
}

/** 正文在 `at` 位置是不是 64KB 上限插的 `<cut …/>` marker —— 是就返回它的长度 */
function cutMarkerLengthAt(body: string, at: number): number | undefined {
    if (!body.startsWith('<cut ', at)) return undefined;
    const end = body.indexOf('/>', at);
    return end < 0 ? undefined : end + 2 - at;
}

/** 把 bash 头里的 `truncated:` 块换成新记录（只改这一块，其余头字段逐字不动） */
function replaceTruncatedBlock(head: string, info: { offset: number; size: number; resume?: string }): string {
    const block = [
        'truncated:',
        `  offset: ${info.offset}`,
        `  size: ${info.size}`,
        ...(info.resume === undefined ? [] : [`  resume: ${info.resume}`]),
    ].join('\n');
    return head.replace(/^truncated:[^\n]*(?:\n[ \t]+[^\n]*)*/m, () => block);
}

/**
 * 折叠一段工具输出文本（#334 u3）：
 *   · 有 bash YAML 头 ⇒ 头不动（ok / exit_code / duration_ms 等结构化元数据保留），只折正文；
 *     头里的 `truncated:` 改成 `{ offset, size, resume }`（字符口径，相对原文正文：
 *     `原文.slice(offset, offset + size)` = 被省略的那段）；
 *   · 无头 ⇒ 整段当正文折（没有 truncated 记录）；
 *   · 只有正文 ≥ minChars 才折，留前 headChars + 后 tailChars 字符；折不动 ⇒ null。
 */
function foldTextValue(text: string, fold: FoldTextCtx, toolCallId: string): string | null {
    const parts = splitBashHead(text);
    const body = parts === null ? text : parts.body;
    if (body.length < fold.minChars) return null;
    let offset = fold.headChars;
    let size = body.length - fold.headChars - fold.tailChars;
    if (size <= 0) return null;
    const resume = parts === null ? undefined : (resumeOfHead(parts.head) ?? fold.resumeOf?.(toolCallId));
    if (parts !== null) {
        // 之前已被 64KB 上限截过（头里已有 truncated 对象）：把这次的 offset/size 合成到**同一份原文**
        // （resume 指向的那份）坐标上。上一层的视图 = 原文[0:p] + <cut marker> + 原文[p+s:]（s = prior.size，
        // m = marker 长度，N = 原文长度 = 视图正文长度 + s − m）：
        //   · h ≤ p       → 原文 [h, N−t) 被省：offset = h, size = N−h−t
        //   · p < h ≤ p+m → 留头伸进 marker（原文 [p, N−t) 被省）：offset = p
        //   · h > p+m     → 留头越过 marker 进入原文后半：offset = h+s−m, size = |V|−h−t
        const prior = truncatedOfHead(parts.head);
        if (prior !== undefined) {
            const m = cutMarkerLengthAt(body, prior.offset);
            if (m !== undefined) {
                const origLen = body.length + prior.size - m;
                if (fold.headChars <= prior.offset) {
                    size = origLen - fold.headChars - fold.tailChars;
                } else if (fold.headChars <= prior.offset + m) {
                    offset = prior.offset;
                    size = origLen - fold.tailChars - offset;
                } else {
                    offset = fold.headChars + prior.size - m;
                    size = body.length - fold.headChars - fold.tailChars;
                }
                if (size <= 0) {
                    // 合成出非正（极端配置）—— 退回视图口径
                    offset = fold.headChars;
                    size = body.length - fold.headChars - fold.tailChars;
                }
            }
        }
    }
    const tail = resume === undefined ? '' : `；原文：${resume}`;
    const marker = `…[已省略 ${String(size)} 字符（offset ${String(offset)}）${tail}]…`;
    const foldedBody = `${body.slice(0, fold.headChars)}${marker}${body.slice(body.length - fold.tailChars)}`;
    if (parts === null) return foldedBody;
    const head = replaceTruncatedBlock(parts.head, {
        offset,
        size,
        ...(resume === undefined ? {} : { resume }),
    });
    return head + foldedBody;
}

/**
 * 工具输出文本 → 折叠视图（#334 u3/u4 共用的**一份实现**）：`history.messages` 的
 * `toolView: 'folded'` 都走它。折不动（正文不足 minChars / 没有可省的内容）⇒ null（调用方原样返回）。
 */
export function foldToolText(
    text: string,
    options: {
        minCollapsibleChars?: number;
        foldHeadChars?: number;
        foldTailChars?: number;
        /** 原文位置查询（toolCallId → resume）；给不了就不写 resume */
        resumeOf?: (toolCallId: string) => string | undefined;
        /** 折的是哪条 tool 输出（resumeOf 用） */
        toolCallId?: string;
    } = {},
): string | null {
    const fold: FoldTextCtx = {
        minChars: options.minCollapsibleChars ?? FOLD_MIN_CHARS,
        headChars: options.foldHeadChars ?? FOLD_HEAD_CHARS,
        tailChars: options.foldTailChars ?? FOLD_TAIL_CHARS,
        ...(options.resumeOf === undefined ? {} : { resumeOf: options.resumeOf }),
    };
    return foldTextValue(text, fold, options.toolCallId ?? '');
}
