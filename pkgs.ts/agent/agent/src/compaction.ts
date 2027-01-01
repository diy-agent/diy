// compaction.ts —— 压缩策略接口 + 两种实现（不摘要 / 摘要）。
//
// 设计目标：**算法可换**。session 只负责"什么时候压、压完记账"，怎么压交给策略对象。
//   · `simpleCompactor` 只算边界（丢哪一段）；默认压缩就走它 —— **不摘要**
//     （2026-12-09 用户裁：默认「折叠 + 八维自查指令」找回记忆，改掉摘要的额外 LLM 调用）；
//   · `createSummaryCompactor` 在同一边界上摘要被丢弃的内容 —— **只有显式要摘要**时走
//     （面板把摘要开关打开 = `noSummary: false`；或 `compress` 工具带 `providedSummary`）；
//     ⚠️ 不要写成「默认摘要」：默认行为是不摘要 + keepTurns=0（换段时强制 0 轮，见 turn-engine 头）。
//
// 判据（2026-11-25 用户拍板「直接复用 @diy-agent/compaction」）：
//   · 触发线 = 窗口 − max(10%W, 16k)（什么时候压）
//   · 保留量 = 最近 keepTurns 轮的 token 估算（压到哪；keepTurns=0 → 一条不留）
//     ——— 2026-12-16 用户：可调保留轮次，默认 0，**自动与手工同一算法**
//   · 切点吸附 user + 轮首（不切半轮）
// 这里**不再有第二个旋钮**：原先的 `maxChars`（字符上限）已删 —— 字符与 token 在中英文之间
// 差 4 倍，同一个 24000 在中英会话里含义不同，等于一个没人能自圆其说的常量。
//
// 数据结构上只有一个要求：每条消息能回答"我属于哪一轮" —— TranscriptEntry 的 turn。

import { generateText, tool, type ModelMessage } from 'ai';
import { z } from 'zod';
import type { AttachmentRef } from '@diy-agent/attachment/types';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';
import type { EnvelopeParts } from './user-envelope';
import {
    estimateTokensOf,
    parseSummary,
    renderSummaryFallback,
    selectCompactableRange,
    summaryExtractionPrompt,
    summaryHasContent,
    DEFAULT_COMPACT_SETTINGS,
    ratioTokensOf,
    type CompactableMessage,
    type SummaryData,
} from '@diy-agent/compaction';

/** 上下文里的一条：消息 + 它从哪来 + 属于哪一轮 */
export interface TranscriptEntry {
    message: ModelMessage;
    /** 产生它的轮次；种子 / 未知为 undefined */
    turn?: number;
    /**
     * 它对应的房间公共条目序号（只有 `origin: 'public'` 的建议带）。
     * 用途只有一个：重启回放的水位 —— 「这条到底进没进过我的上下文」要靠它回答，
     * 靠文本比对或靠房间的 lastSeq 都会答错（见 session.logSeq）。
     *
     * ⚠️ **序号是房间自己的，不是全局的**（每个房间都从 1 开始）。所以它单独出现**不足以
     * 标识一条消息** —— 必须与 `chat` 一起看。2026-12-09 的事故：一个 bot 同时挂在三个
     * 房间里，三个房间的 seq 各从 1 数起，`hasInContext(seq)` 只比裸数字 ⇒ 别的房间的同号
     * 条目在，就判「这句已经在我上下文里了」，人说的话整句不进 prompt（三个房间互相吞）。
     */
    seq?: number;
    /**
     * 这条公共条目来自**哪个会话**（与 `seq` 合成唯一标识）。
     *
     * 只有 `origin: 'public'` 的有；`self` / `note` 是本 session 自己的产出，不属于任何会话条目。
     */
    chat?: string;
    /** 旧数据的键（2026-12-14 之前落库的 `room`；读端用 `chat ?? room`） */
    room?: string;
    /**
     * public = 房间公共层（人话、别人的结论）
     * self   = 自己这一轮跑出来的内容（含 tool / reasoning）
     * note   = 压缩留下的占位说明
     */
    origin: 'public' | 'self' | 'note';
    /**
     * 这条 user 消息的 `content` 已经是**最终给模型的字节**（例如每步注入的 `vars:` 变量增量块），
     * 载入时不要当「信封之前的老消息」套一层 chat 信封。
     *
     * `turn-engine` 构造时会把没有 `envelope` 的旧 user 消息升级成信封（u222 c1）；增量块不是
     * 发言、也不是 YAML 信封，升级后会变成 `chat: from system:legacy` 包住原文，换轮 / 重启重放就坏了。
     */
    verbatim?: boolean;
    /**
     * 这条 user 消息的**信封三段**（chat / notify）：附件说明要追加进 chat 正文时靠它重建。
     *
     * 只在能重建的场合才带（房间投递那条路径）；`message.content` 就是它渲染出的字节。
     * 为什么不直接改 `message.content` 字串：那样只能改出「YAML + 裸文本」，整份就不是合法
     * YAML 了（a1 直接破 —— 看 `user-envelope.ts::renderParts`）。
     */
    envelope?: EnvelopeParts;
    /**
     * 压缩说明条（`origin: 'note'`）里的**摘要正文**（已去掉「更早的 N 条」那行标签）。
     *
     * 为什么要单独存一份：说明条现在也是信封（`notify:` 一段，a1 要求每条 user 消息
     * 都是合法 YAML），正文不再能从 `message.content` 直接剥前缀拿到。
     */
    summary?: string;
    /**
     * 这条消息带的附件（只存 ref，**不存字节**）。
     *
     * 为什么不把图片 part 直接写进 `message`：transcript 会进 `.jsonl` checkpoint，
     * 一张 2 MB 截图的 base64 会让会话文件永久膨胀，而且每条历史都带一份。
     * 字节在组装 messages 时才读（见 `session-images.ts`）。
     */
    attachments?: readonly AttachmentRef[];
}

export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    /**
     * 缓存读（命中）tokens；缺省 = 上游没报。
     *
     * `inputTokens` **已含**它（上游口径），两个桶只作拆分说明，不要相加成总输入。
     * 缺省不能当 0：计价侧看到 0 会按「零缓存命中」收全价，实际只是上游没说。
     */
    cacheReadTokens?: number;
    /** 缓存写 tokens；缺省 = 上游没报（同上，不可测） */
    cacheWriteTokens?: number;
}

export interface CompactionBudget {
    /**
     * 压缩后保留的最近**轮数**（0 = 压到头、一条不留）。**自动与手工都看它**
     * （2026-12-16 用户：手工和自动的算法要一致）。
     *
     * 自动压缩的**触发**仍看 token 水位（triggerTokens），**压到哪**由这个数决定 ——
     * 两条路走同一个判据（`simpleCompactor` → `selectCompactableRange`）。
     */
    keepTurns: number;
}

export interface CompactionInput {
    entries: readonly TranscriptEntry[];
    budget: CompactionBudget;
    turn: number;
    turnId: string;
    /**
     * 模型上下文窗口（token）—— 自动压缩的**唯一输入**（触发线与保留量都由它派生）。
     * 未知 = 不压：猜一个窗口会让「要么永远不触发、要么一上来就压光历史」。
     */
    windowTokens?: number;
    /** 上一轮的实测用量（真实 token）；刚启动 / 首轮没有 */
    usage?: TokenUsage;
    /**
     * 触发线比例（`W × ceilingRatio`；缺省 0.90，与轮内护栏同一条线 / 同一份配置）。
     * 旧 `triggerTokens` 已删（Work #334）。
     */
    ceilingRatio?: number;
    /** 手动触发：跳过"其实不用压"的早退 */
    force?: boolean;
    /**
     * 摘要由调用方直接给（bot 自己在这一轮里写好的 summary）：有它就**不调 LLM**，
     * 原样写进折叠说明 —— 压缩 bot 化后（点「压缩」→ 消息叫醒 → bot 调 compress 工具）
     * 走这条路。自动压缩不给它，仍由摘要策略现生成。
     *
     * 空串不算「给了」之外的特殊情况：按失败记（summaryError），压缩照常落盘 ——
     * 与 LLM 摘要失败同一口径（折叠是功能，摘要是质量）。
     */
    providedSummary?: string;
    /**
     * 用户撤掉这次压缩。只对**会等外部 IO** 的策略（摘要）有意义：
     * 确定性的折叠是同步的，压根没机会在中途取消。
     */
    signal?: AbortSignal;
}

/**
 * 压缩结果附带的说明（#334 u5 统一的 note 出口）：
 *   · `collapsed` —— 折叠说明（放 transcript 头部：更早的 N 条已折叠 + 找回指引 [+ 摘要]）
 *   · `selfcheck` —— 自查指令（放 transcript 尾部：让 bot 去 history 找回状态）
 *
 * 两个 kind 走同一条落地路径（`turn-engine.applyCompactNotes`，原 `applyCollapsedNote` /
 * `appendSelfcheckNote` 两条硬编码合并）；`selfcheck` note 就是「清除 + 叫他自己去找历史」的组合。
 */
export interface CompactionNote {
    kind: 'collapsed' | 'selfcheck';
    /** note 全文（写进 `notify: [{ kind: 'compact', summary }]`） */
    content: string;
    /** collapsed 才用：不含头部（[更早的 N 条…]）的摘要正文；存进 entry.summary 供下轮沿用；'' = 没摘要 */
    summary?: string;
}

export interface CompactionResult {
    entries: TranscriptEntry[];
    /** 整段丢弃几条（判据只整轮丢，不折条） */
    dropped: number;
    /** 压缩要附带的说明（#334 u5 统一 note 出口；策略 / turn-engine 均可填） */
    notes?: CompactionNote[];
    /** 被丢弃的条目，用于摘要提取（自定义策略可省略） */
    removedEntries?: TranscriptEntry[];
    /** 摘要正文；session 会将其并入压缩说明。可能来自本次生成，也可能沿用旧摘要 */
    summary?: string;
    /** 本次有没有**新生成**摘要（沿用旧摘要 / 失败都是 false） */
    summarized: boolean;
    /** 本次摘要为什么没成（LLM 报错 / 解析失败 / 空输出）；undefined = 没试或成功 */
    summaryError?: string;
    /**
     * 摘要调用**自己**花掉的 token（含重试累计；只有真调了模型且上游报了用量才有）。
     *
     * 与 `CompactEvent.usage` 分开：那个记的是上一轮主请求的用量，看不出压缩自身花多少。
     */
    summaryUsage?: TokenUsage;
    /**
     * 失败发生在哪一段（只与 `summaryError` 同时在）：
     *   · `call`     —— 调用段：请求失败 / 模型没按 `submit_summary` 返回（可重试，属「消息错误」）
     *   · `validate` —— 校验段：摘要为空 / 没缩小源（属「压缩操作错误」，重试也没用）
     *
     * 分开的理由：两者挤在一个字符串里时，调用方只能猜该退避重试还是该放弃。
     */
    errorStage?: 'call' | 'validate';
}

/**
 * 压缩账里的**位置**字段（从压缩结果派生）。
 *
 * 为什么不叫 `cutSeq`：同一次压缩里「切点」能指两件事 —— 被删段最后一条的 seq，
 * 或保留段第一条的 seq。叫 `retainedFromSeq` 只有一个含义：**保留侧从哪条开始**。
 * 读账的人不必回头翻实现。
 */
export interface CompactPosition {
    /**
     * 保留段里第一条带 `seq` 的条目的 seq。
     *
     * 为什么是「第一条带 seq 的」而不是「第一条」：`seq` 只有 `origin:'public'` 的条目才有
     * （`self` / `note` 没有），transcript 按 seq 递增，所以第一条带 seq 的就是最小的那一条。
     * 一条都没有 ⇒ 字段缺省（不是 0：0 是个合法 seq，会误导）。
     *
     * ⚠️ 与 diy1 的 `cutSeq` **差一条**：diy1 存的是被丢段**最后一条**的 seq
     * （`bot/src/compaction.ts` 的 `lastDropped?.seq`），这里存的是保留侧**第一条**。
     * 两者可互推（`retainedFromSeq` = 第一个 `> cutSeq` 的 seq），但**不能混用**：
     * 将来若复用 diy1 的 `applyPriorBoundary`（它按 `seq > cutSeq` 找切点），
     * 必须先把这里的值换成「被丢段末条」再传，否则会少保留一条。
     * 也**别用 `retainedFromSeq - 1` 反推** —— 那假设了 seq 连续，而房间日志的序号在本会话里
     * 有空洞（pending 推进、别人插话都会跳号）。反推只能按「取小于它的最大 seq」。
     */
    retainedFromSeq?: number;
    /** 被丢段覆盖的轮号范围（只统计带 turn 的条目；一个都没有 ⇒ 两个字段都缺省） */
    turnFrom?: number;
    turnTo?: number;
}

/**
 * 从压缩结果算出位置字段。**纯函数**：不读磁盘、不查历史 checkpoint、不算累计 collapsed、
 * 不看摘要成没成（位置与摘要成败无关），也不改任何状态。
 *
 * 这些约束是刻意留的：一旦它开始读历史，就成了第二个状态源，而这正是本次重设计要消掉的东西。
 */
export function deriveCompactPosition(result: {
    entries: readonly TranscriptEntry[];
    removedEntries?: readonly TranscriptEntry[] | undefined;
}): CompactPosition {
    const retainedFromSeq = result.entries.find((entry) => typeof entry.seq === 'number')?.seq;
    const turns = (result.removedEntries ?? [])
        .map((entry) => entry.turn)
        .filter((turn): turn is number => typeof turn === 'number');
    return {
        ...(retainedFromSeq === undefined ? {} : { retainedFromSeq }),
        ...(turns.length === 0 ? {} : { turnFrom: Math.min(...turns), turnTo: Math.max(...turns) }),
    };
}

export interface Compactor {
    readonly name: string;
    /** 不需要压缩时返回 null */
    compact(input: CompactionInput): CompactionResult | Promise<CompactionResult | null> | null;
}

export interface CompactEvent {
    at: number;
    strategy: string;
    turn: number;
    turnId: string;
    /**
     * 这次是**谁**发起压的：`auto` = 轮首水位 / 超窗自救（对话里没人点过按钮），
     * `manual` = 人点压缩面板、或 bot 调 compress 工具。
     *
     * 界面靠它区分：自动那一次也要在时间线上落一张同形的结论卡（2026-12-12 用户裁：
     * 「自动压缩和手工压缩 UI 一致」），否则自动压了历史却什么都没显示。
     */
    origin?: 'auto' | 'manual';
    /**
     * **为什么压**（自动压缩的来源说明；2026-12-19 用户：自动压缩要看得到原因与来源）：
     * 人话一句（「轮首水位到触发线」/「上下文超窗」/「工具定义变了（AI SDK 拼进请求前缀…）」）。
     * 手动 / compress 工具不给（缺省）。
     */
    reason?: string;
    /**
     * 稳定的原因枚举（#321 §4.4）：`context-watermark` / `cache-ttl-estimated` /
     * `cache-ttl-fallback` / `cache-hit-drop` / `manual` / `forced-uncontrolled` /
     * `prefix-overflow` / `prefix-break`。旧事件缺省 = 未记录。
     */
    reasonCode?: string;
    /**
     * 触发决策的数据（#321 §4.4；向后兼容、可选）：如 `idleMs` / `ttlMs` / `ttlSource` /
     * `providerTtl`（estimated/observations/incidents/fallbackMs）/ `bucketHitRate` / `missProb`。
     */
    data?: Record<string, unknown>;
    /**
     * 触发这次压缩的**模块名**（自动压缩才有）：`turn-engine`（轮首水位 / 超窗自救）/
     * `context-guard`（轮内水位）/ `bot-runtime`（不可控前缀变更）……
     * 自动压缩结论卡与账本用它回答「谁干的」。
     */
    source?: string;
    durationMs: number;
    budget: CompactionBudget;
    before: { entries: number; chars: number; tokens: number };
    after: { entries: number; chars: number; tokens: number };
    dropped: number;
    /** 本次是否新生成摘要 */
    summarized: boolean;
    /** 最终落进压缩说明的摘要正文（新生成的，或沿用的旧摘要） */
    summary?: string;
    /** 摘要失败原因；undefined = 成功或没试。压缩本身仍算成功 */
    summaryError?: string;
    usage?: TokenUsage;
    /** 摘要调用自己的用量（压缩本身的损耗；见 `CompactionResult.summaryUsage`） */
    summaryUsage?: TokenUsage;
    /** 本次压缩的位置 / 轮号范围（结算行同源；自查指令按它写范围） */
    position?: CompactPosition;
}

/*
 * 缺省保留轮数 = **0**（用户 2026-12-09 裁：压缩默认不取摘要、保留 0 轮；2026-12-16 复核）。
 *
 * 0 的真语义 = **真 0 轮**（`dropAll`：一条不留）—— 不是「留最后 1 轮」。
 * 用户可在系统设置「设置 → 压缩 → 默认保留轮次」调成 N；自动与手工都按它压。
 */
export const DEFAULT_BUDGET: CompactionBudget = { keepTurns: 0 };

/**
 * 尾部 `keepTurns` 轮的 token 估算 —— 保留轮次的保留量（**自动与手工共用**）。
 *
 * 「保留最近 N 轮」换算成 token 后交给同一份判据（`selectCompactableRange` 的
 * `retainTokens` 覆盖），切在哪一步不许自己另算。
 * 无轮号的条目各自算一轮，否则「保 2 轮」会变成「保住整段种子」。
 * 返回 0 = 保留 0 轮（真 0 轮，由判据的 `dropAll` 分支整段丢）。
 */
export function retainTokensForTurns(entries: readonly TranscriptEntry[], keepTurns: number): number {
    // 保留 0 轮 = **一条不留**（2026-12-12 用户要的「真 0 轮」实验）：
    // 以前返回 `Math.max(1, 0)` = 1 token，于是切点往前吸到最近的 user ⇒ 实际留最后 1 轮。
    // 返回 0 交给判据的 `dropAll` 分支处理（不吸附、cut 落末尾）。
    if (!(keepTurns > 0)) return 0;
    let acc = 0;
    let seen = 0;
    let last: number | undefined;
    let started = false;
    for (let i = entries.length - 1; i >= 0; i--) {
        const turn = entries[i]!.turn;
        if (!started || turn === undefined || turn !== last) {
            started = true;
            seen += 1;
            last = turn;
            if (seen > keepTurns) break;
        }
        acc += estimateTokensOf(JSON.stringify(entries[i]!.message.content ?? ''));
    }
    return Math.max(1, acc);
}

export function estimateChars(entries: readonly TranscriptEntry[]): number {
    let total = 0;
    for (const entry of entries) total += JSON.stringify(entry.message).length;
    return total;
}

/**
 * 当前**主请求**的 token 估算（与判据同一口径：CJK 感知的粗估）。
 *
 * 2026-12-07 起图片不再进入主请求：用户附件只留描述 + path，模型要看图走 read_image 的
 * 独立、无历史 vision 子请求。因此这里**不再按 bytes 估算图片**；图片 token 只发生在
 * read_image 那一次调用里，不计入主上下文水位。
 */
export function estimateTokens(entries: readonly TranscriptEntry[]): number {
    let total = 0;
    for (const entry of entries) total += estimateTokensOf(JSON.stringify(entry.message.content ?? ''));
    return total;
}

/**
 * 确定性压缩基线：把判据直接交给 `@diy-agent/compaction` 的 `selectCompactableRange`
 * （diy1 同一份：触发线 / 保留量 / 吸附 user+轮首 / 空转判据全在那里）。
 *
 * 本函数只负责两件事：把 `TranscriptEntry[]` 映射成判据要的三样（role / content / turn），
 * 以及把「丢哪一段」翻译成结果。**不自己算边界** —— 两份判据是 diy 之前最大的分叉来源。
 *
 * 不负责生成摘要，由 `createSummaryCompactor` 包装。
 */
export const simpleCompactor: Compactor = {
    name: 'simple-drop',

    compact({ entries, budget, windowTokens, usage, force = false, ceilingRatio }): CompactionResult | null {
        if (entries.length === 0) return null;
        // ① 什么时候压：没到触发线就不动（quota 同一条线：W × ceilingRatio，缺省 0.90）。
        //    窗口未知 ⇒ 自动不压（不猜数）。
        //    取两者较大值：估算只看 transcript（不含 tools / system），实测是上一轮的，
        //    宁可早压一次也不赌「下一条工具结果刚好不超」。
        const triggerTokens = ratioTokensOf(
            windowTokens ?? 0,
            ceilingRatio ?? DEFAULT_COMPACT_SETTINGS.ceilingRatio,
        );

        if (!force) {
            if (!(triggerTokens > 0)) return null;
            const used = Math.max(usage?.inputTokens ?? 0, estimateTokens(entries));
            if (used < triggerTokens) return null;
        }
        // ② 压到哪：判据全在 `selectCompactableRange`（保留量 / 吸附 user + 轮首 / 空转判据）。
        // 每条的成本交进判据；主请求里只有文本，图片已移到 read_image 的独立请求。
        const costOf = (entry: TranscriptEntry): number =>
            estimateTokensOf(JSON.stringify(entry.message.content ?? ''));
        const messages: CompactableMessage[] = entries.map((entry) => ({
            role: entry.message.role,
            content: entry.message.content,
            ...(entry.turn === undefined ? {} : { turn: String(entry.turn) }),
        }));
        /*
         * 压到哪 = **保留最近 keepTurns 轮**（2026-12-16 用户：可调保留轮次，默认 0；
         * 手工与自动同一算法）。判据本体仍是 `selectCompactableRange`（user / 轮首吸附那份），
         * 这里只把「轮数」换算成它要的「保留量」：
         *   · keepTurns <= 0 → 真 0 轮 = `dropAll`（一条不留）；
         *   · keepTurns > 0  → 尾部 keepTurns 轮的 token 估算（`retainTokensForTurns`）。
         *
         * 为什么不再按「压缩上限（triggerTokens）」当保留量（12-12 的旧口径）：用户
         * 2026-12-16 要「可调保留轮次」，且手工与自动必须一致 —— 触发线只回答「什么时候压」，
         * 保留轮次回答「压到哪」，两个问题分开。
         *
         * `skipRetainedCheck` 的理由：判据的「压完仍超触发线 ⇒ 不压」只对「压到 ≤ 上限」的
         * 口径成立；按轮次保留时，保留区多大由轮次说了算，不能拿触发线把它否掉。
         */
        const keepTurns = budget.keepTurns;
        const rangeOpts = {
            windowTokens: windowTokens ?? 0,
            // 不传 force：上面那个 if 已经用它跳过了触发线早退；切点完全由 keepTurns 决定 ——
            // 不再有「force 时至少多丢一轮」的旁路（否则「保 N 轮」会被 force 破坏）。
            costOf: (_message: CompactableMessage, index: number) => costOf(entries[index]!),
            ...(triggerTokens > 0 ? { triggerTokens } : {}),
            ...(keepTurns > 0
                ? { retainTokens: retainTokensForTurns(entries, keepTurns) }
                : { dropAll: true }),
            skipRetainedCheck: true,
        };
        const range = selectCompactableRange(messages, rangeOpts);
        if (range === null || range.cut <= 0) return null;
        const removedEntries = entries.slice(0, range.cut);
        // 被丢的全是旧的压缩说明（`note`）= 没有新的东西可丢（再压一次也是同样的说明）
        // ⇒ 不压。否则「保留 N 轮」压完后再触发一次，会反复丢 note 再补 note（空转）。
        if (removedEntries.every((entry) => entry.origin === 'note')) return null;
        return {
            entries: entries.slice(range.cut),
            dropped: range.cut,
            removedEntries,
            summarized: false,
        };
    },
};

/**
 * LLM 摘要策略：复用确定性的折叠 / 整轮丢弃边界，只对实际丢弃的内容做摘要。
 * 摘要模型或解析失败时保留原压缩结果（不会因摘要失败阻断对话）。
 */
export function createSummaryCompactor(options: {
    modelKey: () => string;
    sessionId: string;
    /** provider 策略表（实例注入；走默认模型发摘要请求时用） */
    providerStrategies: ProviderStrategies;
    /** 测试 / 自定义装配注入；缺省走当前模型 */
    generateSummary?: (prompt: string, signal?: AbortSignal) => Promise<string>;
}): Compactor {
    return {
        name: 'summary-fold-drop',
        async compact(input) {
            const result = await simpleCompactor.compact(input);
            if (result === null || result.removedEntries === undefined || result.removedEntries.length === 0) {
                return result;
            }
            // 把前次压缩说明一并作为摘要上下文，避免新摘要覆盖旧摘要后丢失更早信息。
            const priorNote = input.entries.find((entry) => entry.origin === 'note');
            const priorWasRemoved = priorNote !== undefined && result.removedEntries.includes(priorNote);
            const priorText = priorNote === undefined ? '' : messageText(priorNote.message);
            // 摘要输入按条目类型裁剪（tool 结果只留一行、跳过 reasoning），不是把整条 message
            // JSON 拼成一串 —— 实测会话语料 63% 是工具输出（5.14MB / 8.12MB），那样 60k 预算
            // 全被工具日志占满、人说过的话最先被截掉（见 condenseEntriesForSummary）。
            const droppedText = condenseEntriesForSummary(result.removedEntries);
            const source = [priorWasRemoved ? '' : priorText, droppedText].filter(Boolean).join('\n\n');
            const turns = turnCountOf(result.removedEntries);
            const clipped =
                source.length > 60_000
                    ? `${source.slice(0, 20_000)}\n[…中间内容省略…]\n${source.slice(-40_000)}`
                    : source;

            // 失败一律「压缩照常生效 + 如实记错误」：压不下去会直接超窗，那是功能故障；
            // 摘要没生成只是质量问题，不能反悔压缩。但**失败在哪一段**要分开记（见 errorStage）。
            let summaryUsage: TokenUsage | undefined;
            const quotaOf = (usage: TokenUsage | undefined): void => {
                if (usage === undefined) return;
                summaryUsage = {
                    inputTokens: (summaryUsage?.inputTokens ?? 0) + usage.inputTokens,
                    outputTokens: (summaryUsage?.outputTokens ?? 0) + usage.outputTokens,
                    ...(summaryUsage?.cacheReadTokens === undefined && usage.cacheReadTokens === undefined
                        ? {}
                        : { cacheReadTokens: (summaryUsage?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0) }),
                    ...(summaryUsage?.cacheWriteTokens === undefined && usage.cacheWriteTokens === undefined
                        ? {}
                        : { cacheWriteTokens: (summaryUsage?.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0) }),
                };
            };
            const usageField = (): { summaryUsage?: TokenUsage } =>
                summaryUsage === undefined ? {} : { summaryUsage };
            const degraded = (reason: string, stage: 'call' | 'validate'): CompactionResult =>
                priorText === ''
                    ? { ...result, summaryError: reason, errorStage: stage, ...usageField() }
                    : { ...result, summary: priorText, summaryError: reason, errorStage: stage, ...usageField() };

            // 调用方自带摘要（compress 工具的 summary 参数）：边界已经算好，直接用它当
            // 折叠说明，下面整段 LLM 摘要（含有界重试）一次都不走。空串 = 摘要没成，
            // 与 LLM 失败同一口径：折叠照做、沿用旧摘要、如实记错。
            if (input.providedSummary !== undefined) {
                const text = input.providedSummary.trim();
                if (text === '') return degraded('summary 为空（没有可写进折叠说明的摘要）', 'validate');
                return { ...result, summary: text, summarized: true };
            }

            // 注入路径（测试）仍走「JSON 文本 + parseSummary」：它的语义是「假模型」，
            // 不该被迫理解 tool calling。生产路径给原始历史，靠 system 指令 + 强制工具收口。
            const prompt = options.generateSummary === undefined ? clipped : summaryExtractionPrompt(clipped, turns);

            // 有界重试：调用段失败 / 校验不过都值得再试一次（模型偶尔答歪）；
            // 两次都不行就降级（折叠照做），不无限重试 —— 一轮对话里不能卡在这。
            const MAX_ATTEMPTS = 2;
            let stage: 'call' | 'validate' = 'call';
            let reason = '摘要未生成';
            for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
                let data: SummaryData | null = null;
                try {
                    const attemptResult = await summarizeOnce(prompt, input.signal);
                    quotaOf(attemptResult.usage);
                    data = attemptResult.data;
                } catch (error) {
                    // 没按工具返回的抛错也带着这次调用的用量（真花掉了，记进账）
                    if (error !== null && typeof error === 'object' && 'usage' in error) {
                        quotaOf((error as { usage?: TokenUsage }).usage);
                    }
                    // 用户取消：**不是**「摘要失败」—— 整次压缩要作废（否则变成"悄悄按新边界压了、
                    // 只是没有摘要"，与用户按下取消时的预期相反）。抛出去，由 session 回滚。
                    if (input.signal?.aborted === true) throw error;
                    stage = 'call';
                    reason = errorText(error);
                    continue;
                }
                if (data === null) {
                    stage = 'call';
                    reason = `模型没有按 ${SUMMARY_TOOL_NAME} 返回结构化结果`;
                    continue;
                }
                const invalid = validateSummary(data, clipped.length);
                if (invalid !== null) {
                    stage = 'validate';
                    reason = invalid;
                    continue;
                }
                return {
                    ...result,
                    summary: renderSummaryFallback({ ...data, turns }),
                    summarized: true,
                    ...usageField(),
                };
            }
            return degraded(reason, stage);
        },
    };

    /** 一次摘要调用：生产走「强制 tool call」，注入走「JSON 文本」 */
    async function summarizeOnce(
        prompt: string,
        signal: AbortSignal | undefined,
    ): Promise<{ data: SummaryData | null; usage?: TokenUsage }> {
        if (options.generateSummary !== undefined) {
            return { data: parseSummary(await options.generateSummary(prompt, signal)) };
        }
        const { modelOf } = await import('@diy-agent/model-runtime');
        const res = await generateText({
            model: modelOf(options.modelKey(), {
                sessionId: options.sessionId,
                providerStrategies: options.providerStrategies,
            }),
            system: SUMMARY_SYSTEM,
            prompt,
            tools: {
                [SUMMARY_TOOL_NAME]: tool({
                    description: '提交压缩后的结构化摘要（唯一出口）',
                    inputSchema: summaryToolSchema,
                }),
            },
            // 关键：不是 auto，是「必须调这个工具」。实测三种模型（deepseek 直连 / opencode-go
            // 的 thinking 与 flash）在这个设置下 finishReason='tool-calls'、text=''，
            // 参数直接就是结构化摘要 —— 不需要再解析自由文本。
            toolChoice: { type: 'tool', toolName: SUMMARY_TOOL_NAME },
            // 这一层不重试（SDK 的 3 次会把一次额度满拖成 3 倍等待）；重试在**上面那层**（校验不过重跑）
            maxRetries: 0,
            ...(signal === undefined ? {} : { abortSignal: signal }),
        });
        // 用量先取出来：哪怕这次没按工具返回（抛错重试），这次调用也是真花掉的。
        const usage = usageOfLanguageModel(res.usage);
        const call = res.toolCalls.find((candidate) => candidate.toolName === SUMMARY_TOOL_NAME);
        if (call === undefined) {
            const error = new Error(`模型没调用 ${SUMMARY_TOOL_NAME}（finishReason=${res.finishReason}）`);
            if (usage !== undefined) (error as Error & { usage?: TokenUsage }).usage = usage;
            throw error;
        }
        return { data: coerceSummary(call.input), ...(usage === undefined ? {} : { usage }) };
    }
}

/** 摘要工具名：模型必须调用它，参数就是结构化摘要 */
const SUMMARY_TOOL_NAME = 'submit_summary';

/**
 * 摘要工具的参数 schema（模型必须按它填，SDK 负责校验）。
 *
 * 为什么不用「让模型输出 JSON 再解析」：自由输出时模型爱在 JSON 前后加话
 * （「以下是摘要：」/ 代码围栏），解析失败率不低，而失败后又只能降级成空摘要。
 * 强制工具调用让「格式」成为协议的一部分：拿不到合规参数就是调用失败，判定干净。
 */
const summaryToolSchema = z.object({
    focus: z
        .string()
        .describe(
            '现在聚焦的那一条 + 为什么是它 + 停在哪种判断上（一句话带编号/标题；没有就空串）。' +
                '不要复述整张WorkItem清单 —— 它每轮都会单独给到手',
        ),
    conclusions: z
        .array(z.string())
        .describe('已得出、后续仍需要的关键结论（含目标与已定决策、已完成事项；每条一句话）'),
    changes: z.array(z.object({ path: z.string(), what: z.string() })).describe('改动过的文件及其要点（路径原样）'),
    // 自己建的 worktree / 分支 / PR：压缩后最容易被当成「别人的」那类事实（见 #682）
    created: z
        .array(
            z.object({
                kind: z.enum(['worktree', 'branch', 'pr', 'other']),
                name: z.string(),
                note: z.string(),
            }),
        )
        .describe('你自己建的 worktree / 分支 / PR（不是仓库里存在的全部）'),
    todos: z.array(z.string()).describe('尚未完成、紧接着要做的（每步一句）'),
    open: z.array(z.string()).describe('卡住 / 尚未决定、需要用户拍板的问题（保留原话）'),
});

/**
 * 摘要的**系统措辞**（2026-12-03 对齐 dsh / opencode 的压缩提示词，与手动压缩的检查点同口径）。
 *
 * 规则来源：dsh（terse bullets / 不提及压缩 / 旧检查点合并）与 opencode（不摘设置类 /
 * 精确保留路径命令错误串 / 只带未决问题）。结构仍是「强制 tool-call + 五个字段」——
 * 换自由文本会让校验与渲染回到不可靠的老路，字段本身已覆盖七维度的落位（见下方说明）。
 */
const SUMMARY_SYSTEM =
    '你是会话压缩助手。把「即将被丢弃的会话历史」压成一份交给下一个接手者的检查点，只通过 ' +
    `${SUMMARY_TOOL_NAME} 工具提交；不要输出任何解释、前言或正文。\n\n` +
    '写法要求（逐条照做）：\n' +
    '- 简洁单行要点，不要散文；只保留对继续工作有用的，宁缺毋滥。\n' +
    '- 不摘设置类内容：AGENTS.md / 环境 / 任务设置 / 工程守则（接手者会单独拿到最新版），不要复述。\n' +
    '- 路径、命令、错误串、标识符、数字原样保留。\n' +
    '- 用户明确说过的要求、偏好、纠正保留原话；已被更新历史回答或解决的旧问题不要重复。\n' +
    '- 工作状态这样放：**此刻在做哪一条、为什么是它**写 focus（一句话）；目标与已定决策、已完成的写 conclusions；' +
        '卡住 / 等拍板的写 open；接着要做的写 todos。\n' +
    '- 任务的WorkItem清单（账本）每轮都会重新给你，**不要在摘要里复述整张清单** —— 只写「为什么是这一条、停在哪」。\n' +
    '- 输入里如果已有 <summary> 块（之前的摘要）：合并它 —— 仍成立的事实保留、过时的丢掉，写一份统一结果，不要照抄也不要无视。\n' +
    '- 不要提及「压缩」「摘要」这件事本身。';

/** 工具入参（SDK 已按 schema 校验）→ SummaryData；turns 由调用方覆盖 */
function coerceSummary(input: unknown): SummaryData | null {
    if (input === null || typeof input !== 'object') return null;
    const raw = input as Record<string, unknown>;
    const strings = (value: unknown): string[] =>
        Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    const changes = Array.isArray(raw['changes'])
        ? raw['changes']
              .map((item) => item as { path?: unknown; what?: unknown })
              .filter((item) => typeof item.path === 'string')
              .map((item) => ({ path: String(item.path), what: String(item.what ?? '') }))
        : [];
    const kinds = ['worktree', 'branch', 'pr', 'other'] as const;
    const created = Array.isArray(raw['created'])
        ? raw['created']
              .map((item) => item as { kind?: unknown; name?: unknown; note?: unknown })
              .filter((item) => typeof item.name === 'string')
              .map((item) => ({
                  kind: kinds.find((kind) => kind === item.kind) ?? ('other' as const),
                  name: String(item.name),
                  note: typeof item.note === 'string' ? item.note : '',
              }))
        : [];
    return {
        turns: 0,
        focus: typeof raw['focus'] === 'string' ? raw['focus'].trim() : '',
        conclusions: strings(raw['conclusions']),
        changes,
        created,
        todos: strings(raw['todos']),
        open: strings(raw['open']),
    };
}

/**
 * 业务校验：schema 过了不等于这次摘要可用。
 *
 *   · 全空 —— 等于没摘要（模型"答了但什么都没说"）
 *   · 没缩小源 —— 这次压缩白丢历史（dsh 同判据：rejects a summary that does not shrink its source）
 */
function validateSummary(data: SummaryData, sourceChars: number): string | null {
    if (!summaryHasContent(data)) return '摘要为空（没有结论/改动/待办/未决）';
    const rendered = renderSummaryFallback(data);
    if (rendered.trim() === '') return '摘要渲染后为空';
    // 只在源**足够长**时才判「缩小」：摘要模版本身有几十字的固定开销（<summary> 包裹 + 四个
    // 小标题），一两句话的历史渲染出来必然比原文长 —— 那不是「没缩小」，是本来就没得压。
    // 真实压缩的源动辄几万字符（触发线 = 窗口 − 16k token），2000 字以下根本到不了这一步。
    if (sourceChars >= 2000 && rendered.length >= sourceChars) {
        return `摘要没有缩小源（${rendered.length} ≥ ${sourceChars} 字）`;
    }
    return null;
}

/**
 * 被丢段覆盖了几轮。
 *
 * 优先用条目自带的 `turn`（同一轮的消息共享 turn 号，Set 去重即轮数）——
 * **但这条不是总能成立**：pending 推进来的条目、以及 note 自己都没有 turn，
 * 于是 `Set.size === 0`，摘要头会写成 `<summary turns="0">`（实测房间 task-mwlxxv3u
 * 的摘要就是 turns="0"，看起来像「什么都没折」）。
 *
 * 退回顺序：条目 turn → 被丢段里「人说的话」条数（每轮至少一条）→ 1。
 * 宁可粗，也不能是 0：这一栏是给模型判断「我丢了多少历史」用的。
 */
function turnCountOf(removed: readonly TranscriptEntry[]): number {
    const turns = new Set(removed.map((entry) => entry.turn).filter((turn): turn is number => typeof turn === 'number'));
    if (turns.size > 0) return turns.size;
    const human = removed.filter((entry) => entry.message.role === 'user' && entry.origin !== 'note').length;
    return human > 0 ? human : 1;
}

function errorText(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    return text.trim() === '' ? '摘要生成失败' : text.split('\n')[0]!;
}

function messageText(message: ModelMessage): string {
    return typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
}

/**
 * 一次摘要调用的用量 → 本包 `TokenUsage`（只带上游真报了的桶；口径同 agent.ts::tokenUsageOf）。
 * 上游不报 = undefined（不是补 0：0 会被当「零命中」按全价算）。
 */
function usageOfLanguageModel(usage: unknown): TokenUsage | undefined {
    if (usage === null || typeof usage !== 'object') return undefined;
    const raw = usage as { inputTokens?: unknown; outputTokens?: unknown; inputTokenDetails?: unknown };
    const inputTokens = typeof raw.inputTokens === 'number' ? raw.inputTokens : undefined;
    const outputTokens = typeof raw.outputTokens === 'number' ? raw.outputTokens : undefined;
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    const details =
        raw.inputTokenDetails !== null && typeof raw.inputTokenDetails === 'object'
            ? (raw.inputTokenDetails as { cacheReadTokens?: unknown; cacheWriteTokens?: unknown })
            : undefined;
    const read = typeof details?.cacheReadTokens === 'number' ? details.cacheReadTokens : undefined;
    const write = typeof details?.cacheWriteTokens === 'number' ? details.cacheWriteTokens : undefined;
    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(read === undefined ? {} : { cacheReadTokens: read }),
        ...(write === undefined ? {} : { cacheWriteTokens: write }),
    };
}

/** 摘要输入每条裁剪预算（字符）：user 保原文，assistant 只留文本，工具结果只留一行 */
const SUMMARY_INPUT_BUDGET = { user: 4_000, assistant: 2_000, tool: 320 } as const;

/**
 * 把被丢段渲染成**摘要模型真正需要的文本**（按条目类型裁剪）。
 *
 * 为什么不直接 `JSON.stringify(entry.message.content)`：实测会话语料里 63% 是工具输出
 * （bot `01a27ce3…`：5.14MB tool-result / 8.12MB 总，而真正的对话文本只有 54KB）——
 * 把原文拼成 60k 再截断时，**人说过的话、定过的决策最先被截掉**，摘要模型读到的全是
 * 工具日志与 JSON 语法。这里：
 *   · user（含信封 / notify）：保留原文（每条截前 4000 字）；
 *   · assistant：只取 text part（跳过 reasoning 与 tool-call 参数那种大块）；
 *   · tool：工具结果只留一行（工具名 + 首行 + 总长度）；
 *   · note（旧摘要）：跳过 —— 由调用方单独作为 priorText 合并。
 */
export function condenseEntriesForSummary(entries: readonly TranscriptEntry[]): string {
    const lines: string[] = [];
    for (const entry of entries) {
        if (entry.origin === 'note') continue;
        const condensed = condenseEntry(entry);
        if (condensed !== null) lines.push(condensed);
    }
    return lines.join('\n');
}

function condenseEntry(entry: TranscriptEntry): string | null {
    const role = entry.message.role;
    const text = contentPartsText(entry.message.content).trim();
    if (text === '') return null;
    const limit = role === 'user' ? SUMMARY_INPUT_BUDGET.user : role === 'tool' ? SUMMARY_INPUT_BUDGET.tool : SUMMARY_INPUT_BUDGET.assistant;
    const clipped = text.length > limit ? `${text.slice(0, limit)}…（共 ${text.length} 字符）` : text;
    const label = role === 'user' ? '用户' : role === 'assistant' ? '助手' : role === 'tool' ? '工具' : '系统';
    const turn = entry.turn === undefined ? '' : `轮${entry.turn} `;
    return `[${turn}${label}] ${clipped}`;
}

/** message.content → 可读文本（跳过 reasoning；tool-result 只取一行摘要） */
function contentPartsText(content: ModelMessage['content']): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const out: string[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== 'object') continue;
        const part = raw as {
            type?: unknown;
            text?: unknown;
            toolName?: unknown;
            output?: unknown;
        };
        if (part.type === 'text' && typeof part.text === 'string') {
            out.push(part.text);
        } else if (part.type === 'tool-call' && typeof part.toolName === 'string') {
            // 参数（write 的 content 之类）往往是最大的块，只留「调了哪个工具」
            out.push(`→ 调用工具 ${part.toolName}`);
        } else if (part.type === 'tool-result') {
            out.push(toolResultLine(part.toolName, part.output));
        }
        // reasoning 跳过：思考不是要往下传的事实，而且常常很大
    }
    return out.join('\n');
}

/** 一条 tool-result → 一行摘要（工具名 + 首行 120 字 + 总长度） */
function toolResultLine(toolName: unknown, output: unknown): string {
    const name = typeof toolName === 'string' ? toolName : 'tool';
    let value = '';
    if (output !== null && typeof output === 'object') {
        const shaped = output as { type?: unknown; value?: unknown };
        if (shaped.type === 'text' && typeof shaped.value === 'string') value = shaped.value;
        else if (shaped.type === 'content' && Array.isArray(shaped.value)) {
            value = shaped.value
                .map((block) =>
                    block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
                        ? (block as { text: string }).text
                        : '',
                )
                .join('\n');
        }
    }
    if (value === '') return `[工具结果 ${name}]（空）`;
    const firstLine = value.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
    const head = firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
    return `[工具结果 ${name}] ${head}（共 ${value.length} 字符）`;
}

/**
 * 「摘要」模式下叫醒 bot 写检查点的那条系统指令（摘要模式 = 先叫醒 bot、它读原历史写完检查点再调 compress 落盘）。
 *
 * 2026-12-17 从 `entity-runtime/bot-runtime.ts` 移进这里：`TurnEngine.compactEstimate` 算
 * 摘要选项的预估时要用同一份文案算输入 tokens（口径同源）。
 */
export function compactInstruction(keepTurns: number): string {
    return [
        '[要开始压缩了] 系统指令：用户点了「压缩」。把当前上下文里较早的历史压成一份**交给下一个接手者用的检查点**' +
            `（不是给人看的报告），然后调用 compress 工具落盘：summary = 检查点正文，keepTurns = ${keepTurns}（0 = 全压）。`,
        '',
        '检查点按下面的分节写（简洁单行要点，不要散文；某节没内容写「（无）」，**不要漏节**）：',
        '## 目标 —— 一两句：用户要达成什么',
        '## 当前聚焦 —— 一条：现在做哪一项（带编号/标题）、为什么是它、停在哪种判断上',
        '## WorkItem与约束 —— 用户明确的要求 / 偏好 / 范围边界',
        '## 已定决策 —— 定了什么 + 为什么（含改过的主意、用户纠正）',
        '## 工作状态 —— 已完成 / 进行中 / 卡住，各自列点',
        '## 下一步 —— 有序列表：紧接着该做什么',
        '## 相关文件 —— ≤ 15 条，`路径`：为什么要看它；只列接手者需要的，不是读过的都列',
        '## 关键上下文 —— 不能从代码 / 文件里自己找回来的事实（坑、未决问题、数据位置）',
        '',
        '写法要求：',
        '- 只总结**用户和你真正说过、做过**的；AGENTS.md / 环境 / 任务设置 / 工程守则（GPG、UI 规范这类）接手者会单独拿到，不要复述。',
        '- 路径、命令、错误串、标识符、数字、函数签名**原样保留**。',
        '- 未回答 / 未解决的用户问题带下去（保留原话）；已被后来历史回答或解决的，不重复。',
        '- 上下文开头如果已有「更早的 N 条消息已折叠」的旧摘要：合并它 —— 仍成立的事实保留、过时的丢掉，写一份统一的检查点，不要无视也不要照抄。',
        '- **WorkItem清单不要复述**：任务的WorkItem清单（账本）每轮都会重新给你，抄一遍只会过期；' +
            '「当前聚焦」那一节要写的是「为什么是这一条、卡在哪」，不是清单本身。',
        '- 不要提及「压缩」「摘要」这件事本身；summary 里只有检查点正文，没有前言或解释。',
        '',
        // 2026-12-01 实测收敛：不写这一句，bot 会把它当开工指令 —— 压完再去跑 git / 读文件 / 记日志，
        // 一轮里多出一堆与压缩无关的步骤（用户报的「后面执行了很多步不知道干啥」）。
        '**这一轮只做压缩这一件事**：调完 compress 工具、把结果回一句就收尾 ——' +
            '不要跑 git、不要读文件、不要记日志、不要顺手做其他任务（这不是开发任务）。',
    ].join('\n');
}

/**
 * 无摘要模式的自查指令（2026-12-02 用户裁：无序颠倒 —— **已经压完了**，才告诉 bot 去查什么）。
 *
 * 与摘要模式的区别不是「写不写一段文字」，而是时序：无摘要时压缩已在受理那一刻完成，
 * 这一轮请求的输入只剩折叠后的短上下文（动机：不再拿原历史跑一次请求）。
 *
 * `trigger` 区分两条入口（2026-12-09：自动压缩也要走同一条路）：
 *   · `manual` —— 人点了压缩：这一轮只做恢复状态，不做别的；
 *   · `auto`   —— 轮首按水位压 / 超窗自救：这一轮还有用户的话要答，先找回状态再答。
 */
/** 折叠条数达到这个值才在自查里要求「先拉回历史主时间线」（少 = 折叠说明已够用） */
export const SELFCHECK_HEAVY_DROPPED = 8;

export function selfcheckInstruction(
    keepTurns: number,
    dropped: number,
    trigger: 'manual' | 'auto' = 'manual',
    /** 本房间 id：直接写进指令里（2026-12-19 u44）—— 不写的话 bot 会写 `vars.chat.chatId`，
     * 而 `run_code` 里根本没有 `vars` 变量（lab 实测 ReferenceError）。 */
    chatId?: string,
    /**
     * 结算行里的位置 / 范围（可选）：轮号范围写进指令，帮助 bot 知道去哪段找。
     * `digest` = 系统预取的最近上下文快照（u33）：最后一条用户消息 + 最后一条 bot 结论 ——
     * 有了它就不必默认整段拉 history.timeline（更可靠、更省）。
     */
    options: { position?: CompactPosition; digest?: string } = {},
): string {
    // 无摘要 = 不把状态写成摘要，但**要找到的东西一样不能少**（2026-12-02 用户要求）：
    // 把摘要模板的八个维度拿过来当「自查清单」，获取方式换成「先拉回历史原文，再按需查工具」。
    //
    // 2026-12-19（u41/u42，lab 实测一段自查）：
    // ① WorkItem账本 / 日志已经每轮动态挂在上下文（vars.works /
    //    vars.journal）—— 原句提示「任务日志 journal / 计划与任务树」，bot 于是连调
    //    workItems.list 好几步，读回来的东西它本来就有；
    // ② 原来只写了一句「原文没丢，可调 history.*」，不是硬性步骤 —— 实测 bot 一次都没调过
    //    history.*，最后那份「恢复出来的状态」全凭上下文印象。现在把「先拉回最近历史原文」
    //    写成第一步（必做），并写明至少要拿到最后一条用户消息 + 最后一条 bot 结论（最后一步 text）。
    const idLiteral = chatId === undefined ? '<本房间 chatId>' : `'${chatId}'`;
    const heavy = dropped >= SELFCHECK_HEAVY_DROPPED;
    const pos = options.position;
    const digestText = options.digest?.trim() ?? '';
    const hasDigest = digestText !== '';
    const rangeText =
        pos?.turnFrom === undefined || pos?.turnTo === undefined
            ? ''
            : `；被折叠的是第 ${String(pos.turnFrom)}–${String(pos.turnTo)} 轮`;
    return [
        trigger === 'auto'
            ? `[压缩已完成] 系统指令：上下文到了预算水位，系统自动压了一次 —— 这次**不生成摘要**，` +
                  `较老的历史已经折叠掉了（折叠 ${dropped} 条，按设置的保留轮次压的），你不需要再压缩。`
            : `[压缩已完成] 系统指令：用户点了「压缩」，这次**不生成摘要** —— 较老的历史已经折叠掉了` +
                  `（折叠 ${dropped} 条，按设置的保留轮次压的），你不需要再压缩。`,
        '',
        '接着干活之前，先**全面地**把当前状态找回来（旧对话已经看不到了）。',
        '',
        ...(hasDigest ? ['【系统预取的最近上下文】（压缩前自动提取，可直接用）', digestText, ''] : []),
        ...(hasDigest
            ? [
                  '**最近上下文已由系统预取（见上面「系统预取的最近上下文」）**：先看它（含着最后一条用户消息 + 最后一条 bot 结论）——通常不必再拉整段历史；',
                  `只有它不够时，才按需补更早原文：\`api.history.messages({ id: ${idLiteral}, turnFrom, turnTo, include: ['tools','reasoning'] })\` 或 \`api.history.search({ q: '关键词', filters: { chatId: ${idLiteral} } })\` 定位拿 ref → \`api.history.get({ ref })\` 原文${rangeText}；要整段看：\`api.history.timeline({ id: ${idLiteral} })\`（tier1 主时间线 + tier2 更早 user 发言，带预算）。`,
                  '   注意：`run_code` 里**没有 `vars` 变量**（写 `vars.chat.chatId` 会 ReferenceError）—— 房间 id 就是上面那个字串，或者从系统消息 `vars.chat.members.chatId` 抄。',
                  '被折叠的旧对话**原文没丢**（就靠上面那几个接口拿），别只凭印象猜；旧入口 `api.chat.sessionHistory({ id, q })` 仍可用。',
              ]
            : heavy
              ? [
                  '**第一步（必做，别跳过）——先把最近的历史原文拉回来**（按两档预算一次拿回，不是元数据）：',
                  `1. \`run_code\` 调 \`api.history.timeline({ id: ${idLiteral} })\` —— tier1 房间主时间线（user 发言 + agent 结论 + notice，工具 / 思考折成 steps-index 带 ref，缺省 ~30K token）+ tier2 更早的 user 发言（~10K），按时间正序：**至少看清最后一条用户消息 + 最后一条 bot 结论**${rangeText}；`,
                  `   细节（工具调用 / 思考 / 被折叠的原文）：\`api.history.messages({ id: ${idLiteral}, turnFrom, turnTo, include: ['tools','reasoning'] })\` 或 \`api.history.search({ q: '关键词', filters: { chatId: ${idLiteral} } })\` 定位拿 ref → \`api.history.get({ ref })\` 原文；结果里 \`older.remainingEntries > 0\` = 更早还有没装下的，用它们继续查。`,
                  '   注意：`run_code` 里**没有 `vars` 变量**（写 `vars.chat.chatId` 会 ReferenceError）—— 房间 id 就是上面那个字串，或者从系统消息 `vars.chat.members.chatId` 抄。',
                  '被折叠的旧对话**原文没丢**（就靠上面那几个接口拿），别只凭印象猜；旧入口 `api.chat.sessionHistory({ id, q })` 仍可用。',
              ]
            : [
                  `**这次折叠很少（${String(dropped)} 条${rangeText}）**：先读上下文里已有的折叠说明，多数情况够用；`,
                  `确实要看被折叠的原文时，再按需 \`api.history.messages({ id: ${idLiteral}, turnFrom, turnTo, include: ['tools','reasoning'] })\` 或 \`api.history.search({ q: '关键词', filters: { chatId: ${idLiteral} } })\` 取（不用整段拉主时间线）。`,
                  '   注意：`run_code` 里**没有 `vars` 变量**（写 `vars.chat.chatId` 会 ReferenceError）—— 房间 id 就是上面那个字串，或者从系统消息 `vars.chat.members.chatId` 抄。',
              ]),
        '',
        '**已经在上下文里动态挂载的东西，别再去查一遍**：WorkItem账本 `vars.works`（进行中 Work 的 map，含 items / counts / flow）、任务日志 `vars.journal`、挂载 `vars.mounts` —— 每轮都会重新给你，**不要调 `workItems.list` / `journal.list` 重读**（只有缺已验收条目这类数据时才用）。',
        '其余按需用工具补：`git status` / `git log` / 关键文件现状。',
        '按下面八个维度逐项确认，找不到的写「未知」，不要编：',
        '- 目标：用户要达成什么',
        '- 当前聚焦：现在做哪一项（带编号/标题）、为什么是它、停在哪种判断上',
        '- WorkItem与约束：明确的要求 / 偏好 / 范围边界',
        '- 已定决策：定了什么 + 为什么（含改过的主意、用户纠正）',
        '- 工作状态：已完成 / 进行中 / 卡住',
        '- 下一步：紧接着该做什么',
        '- 相关文件与关键上下文：接手要用的路径、未决问题',
        '',
        ...(trigger === 'auto'
            ? [
                  '**这些核对只在你脑子里做，不要写成状态汇报**（不要另起一段「目标 / 工作状态 / 下一步」的总结，',
                  '也不要因为要交代而停下来）。核完**直接从下一步动作接着干**：该跑的命令、该改的文件、该验的东西，接着做。',
              ]
            : [
                  '把找回的关键事实用要点记在正文里（**路径、命令、错误串、标识符原样保留**），',
                  '并且要写进拉回来的「最后一条用户消息 + 最后一条 bot 结论」（没写 = 没拉）；',
                  '只记接手用得上的，不要抄文件全文。',
              ]),
        '',
        '**不要调用 compress 工具**（压缩已经完成）。',
        trigger === 'auto'
            ? '先把状态找回来，再处理这一轮的用户消息（别跳过这一步凭印象答）；找回来之后**继续干活，不要就此收尾**。'
            : '这一轮只做「恢复状态」这一件事：查完、记一笔、回一句就收尾。',
    ].join('\n');
}

/**
 * 「压缩轮」指令（#348）：轮内水位到线 → 打断本轮 → 新开这一轮先压缩（轮首 shouldCompact）
 * 并按手工「找回记忆」口径把状态找回来；这一轮**只做恢复状态，回一句就收尾**（下一轮接着干）。
 */
export function compactRelayInstruction(input: { interruptedTurn: number; steps?: number }): string {
    const where = input.steps === undefined ? '' : `在 第 ${String(input.steps)} 步 `;
    return (
        `[上下文到线，本轮被打断] 系统：上一轮（第 ${String(input.interruptedTurn)} 轮）${where}上下文到了水位线，已被打断 —— ` +
        '系统会在本轮先压缩一次（不生成摘要）。\n' +
        '这一轮只做「找回状态」这一件事：按上下文里的自查指令把状态找回来，查完、回一句就收尾（下一轮接着干）。'
    );
}

/**
 * 「继续轮」指令（#348）：极简提醒 —— 被打断、原轮首消息、自己查、接着做完。
 */
export function continueRelayInstruction(input: { interruptedTurn: number; steps?: number; originText: string }): string {
    const where = input.steps === undefined ? '' : `在第 ${String(input.steps)} 步 `;
    const origin = input.originText.trim();
    return [
        `[接着被打断的那一轮] 系统：第 ${String(input.interruptedTurn)} 轮${where}被上下文水位打断，已压缩。`,
        '原轮首消息：',
        `> ${origin === '' ? '（没有原文）' : origin}`,
        '',
        '自己按需查（api.history.timeline / messages / search）——把【原轮首消息】这件事接着做完：已做过的别重做，从被打断处接上。',
    ].join('\n');
}
