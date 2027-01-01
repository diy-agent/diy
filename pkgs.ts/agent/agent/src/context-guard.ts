// context-guard.ts —— **轮内水位**：这一步要发的东西会不会把窗口顶爆。
//
// 为什么需要它（2026-11-27 实证，task-mwlxxv3u）：
//   压缩只在**轮首**按「窗口 − max(10%,16k)」判一次（`session.ts::runTurn` 开头）。
//   可一轮最多 200 步、每步都全量重发，单条工具输出上限 50KB（≈1.7 万 token）——
//   几十个工具结果就能把请求从 20 万堆到 100 万以上。实测 opencode-go/deepseek-v4.1-flash：
//   窗口确确实实是 100 万（60 万 token 的请求都能过），而轮首 20 万时压缩不触发，
//   于是那样一轮跑到中途被网关回 `context_length_exceeded`，整轮作废；
//   更糟的是失败前每一步都已落 transcript ⇒ 下一轮起步即爆。
//
// 所以闸门要装在**每一步**上：本轮请求的估算超过**压缩那把尺子**的触发线，就把**最早的工具输出**
// 换成一行说明（结构 / toolCallId / 配对关系全部保留），降到**压缩的保留量**为止。
//
// 三条边界，别越过：
//   · **只影响这一次请求**（返回值只传给 `streamText`）：transcript、界面、下一轮全都不变 ——
//     丢历史是压缩的活，不是这里的活；
//   · **不动工具调用参数**（`write` 的 content 也是大块，但那是一次写的原始意图，删了工具就白跑了）；
//   · **不猜窗口**：`windowTokens` 未知 ⇒ 返回 null（与压缩判据同一条规矩）。

import type { ModelMessage, ToolResultPart } from 'ai';

import { DEFAULT_COMPACT_SETTINGS, estimateTokensOf, ratioTokensOf } from '@diy-agent/compaction';

/**
 * 两个阀值来自 `CompactSettings`（Work #334，2027-01-01）：
 *   · 触发线 = `W × ceilingRatio`（缺省 0.90）—— 轮内护栏与轮首压缩同一条线；
 *   · 折到 = `W × foldToRatio`（缺省 0.16）—— 轮内护栏折完的目标；
 *   · 平时不折：只有总量到 ceiling 才折，折完「折点锁住」（`foldedIds` 只增不减），
 *     再超 ceiling 才再折一档。
 */

/** 太小的工具输出折了没意义，反而多一行噪音（缺省值；可被 CompactSettings.minCollapsibleChars 覆盖） */
const MIN_COLLAPSIBLE_CHARS = DEFAULT_COMPACT_SETTINGS.minCollapsibleChars;

/** 折后正文留的头 / 尾字符数（缺省；可被 CompactSettings.foldHeadChars / foldTailChars 覆盖） */
const FOLD_HEAD_CHARS = DEFAULT_COMPACT_SETTINGS.foldHeadChars;
const FOLD_TAIL_CHARS = DEFAULT_COMPACT_SETTINGS.foldTailChars;

/** 折叠文本时的参数（#334 u3）：只有正文 ≥ minChars 才折，留前 headChars + 后 tailChars 字符 */
interface FoldTextCtx {
    readonly minChars: number;
    readonly headChars: number;
    readonly tailChars: number;
    readonly resumeOf?: (toolCallId: string) => string | undefined;
}

/** 缓存过期触发的上下文最小规模：太小的上下文压缩收益覆盖不了语义损失（讨论里的 >100k 口径） */
export const CACHE_COMPACT_MIN_TOKENS = 100_000;

/** 命中率降幅触发的阈值 p*（期望 miss 概率 ≥ 它 = 降幅到边缘；与 cache-ttl §4.2 同值） */
export const CACHE_HIT_DROP_TARGET_FAIL_RATE = 0.1;

export interface WatermarkOptions {
    /** 模型窗口（token）；未知就别调本函数 */
    windowTokens: number;
    /**
     * 除 messages 之外已经占掉的量（system + 工具定义）。
     *
     * 压缩判据只看 transcript，但**真发出去的是三段之和** —— diy1 的预检就是这么量的
     *（`estimateRequest`: system + tools + messages）。不给 = 0（只看 messages）。
     */
    fixedTokens?: number;
    /** 触发比例（总量 ≥ W×ceilingRatio 才折）：缺省 0.90（轮首/轮内同一条线） */
    ceilingRatio?: number;
    /** 折到比例（一次压到 ≤ W×foldToRatio）：缺省 0.16 */
    foldToRatio?: number;
    /** 只折正文 ≥ 这个字符数的工具输出：缺省 2000 */
    minCollapsibleChars?: number;
    /** 折后正文保留的前 / 后字符数（#334 u3；缺省 foldHeadChars / foldTailChars = 200） */
    foldHeadChars?: number;
    foldTailChars?: number;
    /** 原文位置查询（toolCallId → resume，写进 truncated.resume）；给不了就不写 resume（#334 u3） */
    resumeOf?: (toolCallId: string) => string | undefined;
    /** 已折过的 toolCallId（折点锁住：只增不减）；缺省 = 从零开始 */
    foldedIds?: readonly string[];
}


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
 * 轮首自动压缩的统一触发（`shouldCompact`）：**水位 / 缓存过期走同一条判定**。
 *
 * 为什么收成一处（Work #321，2026-12-31）：以前轮内 `onWatermark` 会「真压一次」，
 * 但本轮后续请求仍用压缩前的旧快照发 → 换段登记被后面的请求越过 → 下一轮预检判成
 * `unexpected` → 兜底再删一次历史（turn 199 整轮被删）。现在轮内只记 pending，
 * 所有自动压缩都只在轮首由这里判一次。
 *
 * 优先级：水位（更硬，顶窗口）→ 缓存过期（idle ≥ TTL 且上下文够大）。
 * 纯函数：不读钟、不读盘，所有事实由调用方给。
 */
/** 压缩原因的稳定枚举（#321 §4.4；压缩卡 / 账本 / 排障共用） */
export type CompactReasonCode =
    | 'context-watermark'
    | 'cache-ttl-estimated'
    | 'cache-ttl-fallback'
    | 'cache-hit-drop'
    | 'manual'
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
    /**
     * 上一轮轮内打下的 pending 标记（轮内不真压，只记下来）。
     *
     * 语义：`watermark` = 轮内已真看出水位超线（transcript 只增 → 轮首仍成立）；
     * `cache-expired` = 轮内曾看到 idle ≥ TTL——但它之后已经发过请求（缓存已重建），
     * 轮首不再单独拿它触发，只当诊断信息。
     */
    pending?: 'watermark' | 'cache-expired';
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
        pending?: 'watermark' | 'cache-expired';
    };
}

export function shouldCompact(facts: ShouldCompactFacts): ShouldCompactDecision {
    const used = facts.usedTokens;
    const line = ratioTokensOf(facts.windowTokens ?? 0, facts.ceilingRatio ?? DEFAULT_COMPACT_SETTINGS.ceilingRatio);
    if (
        (used !== null && line > 0 && used >= line) ||
        (facts.pending === 'watermark' && used !== null)
    ) {
        return {
            trigger: 'context-watermark',
            reasonCode: 'context-watermark',
            data: {
                ...(used === null ? {} : { usedTokens: used }),
                ...(line > 0 ? { triggerTokens: line } : {}),
                ...(facts.pending === undefined ? {} : { pending: facts.pending }),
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
                ...(facts.pending === undefined ? {} : { pending: facts.pending }),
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
                ...(facts.pending === undefined ? {} : { pending: facts.pending }),
            },
        };
    }
    return { trigger: null, reasonCode: null, data: {} };
}

export interface WatermarkResult {
    messages: ModelMessage[];
    /** 折叠视图里被折掉的工具输出条数（累计，不只本步新折的） */
    collapsed: number;
    /** 折叠前（未折）/ 折叠视图的估算（token） */
    before: number;
    after: number;
    /** 折叠台账：已折的 toolCallId（只增不减；下一步原样传回 ⇒ 折点锁住） */
    foldedIds: string[];
}

/**
 * 水位的**诊断**（不论有没有折东西都给一份）。
 *
 * 为什么需要它：`guardMessages` 返回 null 有两种完全不同的意思 ——
 *   · 「没超线」（正常，不必管）；
 *   · 「**超线了，但一条都折不动**」（危险：原样发出去就是上游 400）。
 * 第二种以前在日志 / 事件里没有任何痕迹，于是人看到的只有一句英文报错，
 * 连「我们量到了吗」都答不上来（2026-12-07 那次就是这样，查了一整轮）。
 */
export interface WatermarkDiagnosis {
    /** 触发线（窗口未知 = undefined） */
    trigger?: number;
    /** 折到（同上） */
    target?: number;
    /** 本步要发的估算（system + tools + messages） */
    before: number;
    /** 里面**能折**的字符数（tool-result 里的长文本）；0 = 涨的东西不在工具输出里 */
    foldableChars: number;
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
 * 超出水位就把最早的工具输出折叠掉；没超 ⇒ null（**什么都不做**，一个字节都不改）。
 *
 * 从**最早**的开始折：越早的工具结果越可能已经被模型消化、越后面的步骤还在用。
 */
export function guardMessages(messages: readonly ModelMessage[], options: WatermarkOptions): WatermarkResult | null {
    return watermarkOf(messages, options).result;
}

/**
 * 水位一次算完：折过的消息（可能为 null）+ 诊断。
 *
 * 两件事共用**一次**估算 —— 调用方要知道「没折是因为没超线，还是因为折不动」，
 * 而重算一遍就是再对几 MB 消息做一次 `JSON.stringify`。
 */
export function watermarkOf(
    messages: readonly ModelMessage[],
    options: WatermarkOptions,
): { result: WatermarkResult | null; diagnosis: WatermarkDiagnosis } {
    const diagnosis = diagnoseWatermark(messages, options);
    const { trigger, target } = diagnosis;
    if (trigger === undefined || target === undefined) return { result: null, diagnosis };
    if (!(trigger > 0)) return { result: null, diagnosis };
    const minChars = options.minCollapsibleChars ?? MIN_COLLAPSIBLE_CHARS;
    const fold: FoldTextCtx = {
        minChars,
        headChars: options.foldHeadChars ?? FOLD_HEAD_CHARS,
        tailChars: options.foldTailChars ?? FOLD_TAIL_CHARS,
        ...(options.resumeOf === undefined ? {} : { resumeOf: options.resumeOf }),
    };
    const locked = options.foldedIds ?? [];
    const before = diagnosis.before; // 量的是真发出去的量：system + tools + messages
    // 平时不折：没有台账、也没到 ceiling ⇒ 一个字节都不改
    if (locked.length === 0 && before < trigger) return { result: null, diagnosis };

    const foldedSet = new Set<string>(locked);
    /** 这一步**真的**被换成 marker 的 toolCallId（minChars 热改大后旧 locked 可能折不动 → 不算） */
    const actual = new Set<string>();
    let total = before;
    const next: ModelMessage[] = new Array<ModelMessage>(messages.length);

    // ① 折点锁住：台账里已折过的 tool 结果照旧折叠（即使本步没再超线）——
    //    否则视图每步在「折与不折」间摆动，前缀缓存就碎了。
    for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!;
        next[i] = message;
        if (message.role !== 'tool') continue;
        const folded = foldToolOutputs(message, foldedSet, fold, false);
        if (folded === null) continue;
        total -= folded.saved;
        next[i] = folded.message;
        for (const id of folded.ids) actual.add(id);
    }

    // ② 折叠视图仍然 ≥ ceiling ⇒ 从最早的未折工具输出起继续折，直到 ≤ foldTo 或没有可折
    //    （平时不折；「再超才再折一档」）。
    if (total >= trigger) {
        for (let i = 0; i < messages.length && total > target; i += 1) {
            const message = messages[i]!;
            if (message.role !== 'tool') continue;
            const folded = foldToolOutputs(message, foldedSet, fold, true);
            if (folded === null) continue;
            const delta = estimateMessagesTokens([next[i]!]) - estimateMessagesTokens([folded.message]);
            if (delta <= 0) continue;
            total -= delta;
            next[i] = folded.message;
            for (const id of folded.ids) {
                foldedSet.add(id);
                actual.add(id);
            }
        }
    }

    // 一条都折不动（本轮的增长不在工具输出里，比如全是模型自己写的大段文本）：
    // 不假装收过 —— 让调用方按原样发，由超窗 400 的自愈路径兜底
    // 计数按**真正折了的**（actual），不是「台账里有」：minChars 热改大后旧 locked 仍在视图里但没折 → 不计不报。
    const { count, ids } = countFolded(next, actual);
    if (count === 0) return { result: null, diagnosis };
    return { result: { messages: next, collapsed: count, before, after: total, foldedIds: ids }, diagnosis };
}

/** 只算诊断（不发请求、不改任何东西） */
export function diagnoseWatermark(messages: readonly ModelMessage[], options: WatermarkOptions): WatermarkDiagnosis {
    const window = options.windowTokens;
    const fixed = Math.max(0, options.fixedTokens ?? 0);
    const before = fixed + estimateMessagesTokens(messages);
    const minChars = options.minCollapsibleChars ?? MIN_COLLAPSIBLE_CHARS;
    const foldableChars = countFoldableChars(messages, minChars);
    if (!(window > 0)) return { before, foldableChars };
    return {
        // 轮内 / 轮首同一把尺子：窗口 × ceilingRatio（缺省 0.90）
        trigger: ratioTokensOf(window, options.ceilingRatio ?? DEFAULT_COMPACT_SETTINGS.ceilingRatio),
        // ⚠️ 与 `before` **同口径**：before 含 fixed（真发出去的量），所以 target 也得是总量。
        // 若写成 `foldTo − fixed` 再跟含 fixed 的 before 比，system 会被扣两次 —— 折得过狠。
        target: ratioTokensOf(window, options.foldToRatio ?? DEFAULT_COMPACT_SETTINGS.foldToRatio),
        before,
        foldableChars,
    };
}

/** 轮内折叠策略名（换段签名的 `policy.name`） */
export const GUARD_FOLD_POLICY = 'fold';

/** 折叠视图的 `cutIndex`：最后一条含「被折 toolCallId」的消息下标（没有 = -1） */
export function guardFoldCutIndexOf(messages: readonly ModelMessage[], foldedIds: readonly string[]): number {
    if (foldedIds.length === 0) return -1;
    const set = new Set(foldedIds);
    let last = -1;
    for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!;
        if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type === 'tool-result' && set.has(part.toolCallId)) {
                last = i;
                break;
            }
        }
    }
    return last;
}

/**
 * 折叠视图的结构签名（#334）：`policy.name + cutIndex + sorted(foldedToolCallIds)`。
 * 不含文本 / 总 token 数：同样的折点与策略 ⇒ 同样的签名；追加新消息（没新折）不算变；
 * 折点变了 / 多折了 ⇒ 签名变 ⇒ 调用方登记换段（否则发前预检把折叠判成 unexpected）。
 */
export function guardFoldSigOf(
    foldedIds: readonly string[],
    cutIndex: number,
    policy: string = GUARD_FOLD_POLICY,
): string {
    const ids = [...foldedIds].sort();
    return `${policy}:${String(cutIndex)}:${ids.join(',')}`;
}

/** 正文长度（拆掉 bash YAML 头后；无头 = 整段）—— 折叠判据与「可折字符数」都用它（#334 u3） */
function bodyLengthOf(text: string): number {
    const parts = splitBashHead(text);
    return (parts === null ? text : parts.body).length;
}

/** 消息里**可折**的字符数（工具结果的长文本 + content 型里的长文本块；按正文口径） */
function countFoldableChars(messages: readonly ModelMessage[], minChars: number): number {
    let total = 0;
    for (const message of messages) {
        if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type !== 'tool-result') continue;
            const output = part.output as { type?: unknown; value?: unknown } | undefined;
            if (output === undefined || typeof output !== 'object') continue;
            if (output.type === 'text') {
                if (typeof output.value === 'string') {
                    const n = bodyLengthOf(output.value);
                    if (n >= minChars) total += n;
                }
                continue;
            }
            if (output.type !== 'content' || !Array.isArray(output.value)) continue;
            for (const block of output.value) {
                const text = (block as { type?: unknown; text?: unknown } | null)?.text;
                if (typeof text === 'string') {
                    const n = bodyLengthOf(text);
                    if (n >= minChars) total += n;
                }
            }
        }
    }
    return total;
}

/**
 * 把一条 tool 消息里的文本输出换成一行说明；没有可折的返回 null。
 *
 * 两种 output 形状都要能折（2026-12-08 补的第二条）：
 *   · `{type:'text', value}` —— 绝大多数工具；
 *   · `{type:'content', value:[{type:'text',text}, …]}` —— 自己拼 `toModelOutput` 的工具
 *     （历史上有 `view_image`，今天是任何多段输出的工具）。**只折里面的文本块**，
 *     媒体 / 非文本块原样留着：它们不该在这一层被删（2026-12-07 裁）。
 *
 * 为什么必须补 content 这条 —— 2026-12-07 那次 1.38M token 超窗的直接原因：
 * 水位**量到了**（4MB 请求），但那条 tool 结果是 content 型，`foldToolOutputs` 一条都折不动
 * ⇒ `collapsed === 0` ⇒ 返回 null「什么都不做」⇒ 原样发出去 ⇒ 上游 400。
 * 「量到了但折不动」与「没量到」在界面上长得一样（都是超窗报错），值得单独钉住。
 */
function foldToolOutputs(
    message: ModelMessage,
    foldedSet: Set<string>,
    fold: FoldTextCtx,
    acceptNew: boolean,
): { message: ModelMessage; folded: number; saved: number; ids: string[] } | null {
    if (message.role !== 'tool' || !Array.isArray(message.content)) return null;
    let folded = 0;
    /** 这次调用**实际**折了的 toolCallId（折不动的 locked 不进） */
    const ids: string[] = [];
    const content = message.content.map((part) => {
        if (part.type !== 'tool-result') return part;
        const already = foldedSet.has(part.toolCallId);
        // 折点锁住：台账里已折过的照旧折；没在台账里的只有「可继续折」时才折（新一档）
        if (!already && !acceptNew) return part;
        const out = foldToolResultOutput(part, fold);
        if (out === null) return part;
        folded += out.folded;
        ids.push(part.toolCallId);
        return out.part;
    });
    if (folded === 0) return null;
    const foldedMessage: ModelMessage = { ...message, content };
    // saved 用同一个估算函数量前后两份；文本与 marker 是同一把尺子，不自己拼字符口径。
    const saved = estimateMessagesTokens([message]) - estimateMessagesTokens([foldedMessage]);
    return { message: foldedMessage, folded, saved, ids };
}

/** 折叠视图里的折叠条数（按 toolCallId 计）与台账（实际折了的 id） */
function countFolded(view: readonly ModelMessage[], foldedSet: ReadonlySet<string>): { count: number; ids: string[] } {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const message of view) {
        if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type !== 'tool-result' || !foldedSet.has(part.toolCallId) || seen.has(part.toolCallId)) continue;
            seen.add(part.toolCallId);
            ids.push(part.toolCallId);
        }
    }
    return { count: ids.length, ids };
}

/**
 * 一条工具结果的 output → 折过的 tool-result part（没折动返回 null）。
 *
 * 结构（toolCallId / toolName / output.type / providerOptions）全部保留，只把长文本换 marker ——
 * 上游对 tool-result 的形状很挑，改形状换回来的是 400。
 */
function foldToolResultOutput(part: ToolResultPart, fold: FoldTextCtx): { part: ToolResultPart; folded: number } | null {
    const output = part.output as { type?: unknown; value?: unknown } | undefined;
    if (output === undefined || typeof output !== 'object') return null;
    if (output.type !== 'text' && output.type !== 'content') return null;
    if (output.type === 'text') {
        const value = output.value;
        if (typeof value !== 'string') return null;
        const folded = foldTextValue(value, fold, part.toolCallId);
        if (folded === null) return null;
        return {
            part: { ...part, output: { type: 'text', value: folded } },
            folded: 1,
        };
    }
    const blocks = output.value;
    if (!Array.isArray(blocks)) return null;
    let folded = 0;
    const next = blocks.map((block: unknown) => {
        if (block === null || typeof block !== 'object') return block;
        const textBlock = block as { type?: unknown; text?: unknown };
        if (textBlock.type !== 'text' || typeof textBlock.text !== 'string') return block;
        const foldedText = foldTextValue(textBlock.text, fold, part.toolCallId);
        if (foldedText === null) return block;
        folded += 1;
        return { ...textBlock, text: foldedText };
    });
    if (folded === 0) return null;
    return { part: { ...part, output: { ...output, value: next } as ToolResultPart['output'] }, folded };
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
 * 工具输出文本 → 折叠视图（#334 u3/u4 共用的**一份实现**）：轮内护栏与 `history.messages` 的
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
        minChars: options.minCollapsibleChars ?? MIN_COLLAPSIBLE_CHARS,
        headChars: options.foldHeadChars ?? FOLD_HEAD_CHARS,
        tailChars: options.foldTailChars ?? FOLD_TAIL_CHARS,
        ...(options.resumeOf === undefined ? {} : { resumeOf: options.resumeOf }),
    };
    return foldTextValue(text, fold, options.toolCallId ?? '');
}
