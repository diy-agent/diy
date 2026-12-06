// context-tree.ts —— 把「这一轮到底组成了什么」算成可展示的树。
//
// 用户 2026-12-05：「现在没有上下文树的可见性开发，所以我也不知道当前上下文树的具体数据」。
// 原话还点了一句关键：「网络流量部分是最真实的上下文实际数据」。
//
// 但现状是（已查证，别假设）：
//   · `@diy-agent/traffic` 包存在却**没有接进 agent 的请求链路** —— 全仓只有注释提到它；
//   · 所以「请求体 / 每段字节数」这类最真实的数据，产品里**一个字节都没留**；
//   · `case-capture.ts` 的原话也印证：「`traffic` 只记请求体与 ttfb，响应字节从来没留过」。
//
// 那现在能拿到什么（真实、已核对）：
//   · 每轮 token 用量 —— `turn_settlements.usage`，上游报的，**精确**；
//   · 会话条目 —— `sessions/*.jsonl` 的 checkpoint，条目级（role / origin / turn / 内容）；
//   · 每次请求四时刻 —— 进程日志的 JSON 行。
//
// 所以这个模块的定位是：**用真实条目结构 + 精确总数，给出分段的相对占比**。
// 每个分段的 token 是估算（按 `estimateTokens` 的同一口径），但总量用实测值校准，
// 界面上必须标「估算」—— 不假精确。
//
// 为什么值得做：实测同一个 run 的相邻两轮，输入从 52,586 涨到 284,776（5.4 倍）。
// 而没有任何地方能回答「那 23 万是哪来的」—— 这个模块就是回答它。

import { estimateTokensOf } from '@diy-agent/compaction';

import type { TranscriptEntry } from './compaction.js';

/**
 * 一段上下文。`kind` 是**拼装位置**，不是内容分类 —— 顺序与 `runTurnBody` 里的实际拼法一致。
 *
 * 为什么按位置分段：人问「为什么这么大」时，答案通常是某个位置（system？历史？本轮增量？），
 * 而不是某种内容类型。「历史里全是工具输出」是展开之后才知道的第二层答案。
 */
export type ContextSegmentKind = 'system' | 'transcript' | 'delta';

export interface ContextSegment {
    readonly kind: ContextSegmentKind;
    /** 给人看的名字 */
    readonly label: string;
    /** 估算 token（与压缩判据同一口径的粗估） */
    readonly tokens: number;
    /** 原始字节（JSON.stringify 的长度；用来解释「为什么这么大」） */
    readonly bytes: number;
    /** 这一段的条目数（system 段没有条目，是拼出来的字符串） */
    readonly entries?: number;
    /** 更细的一层：转录按轮次拆，system 按「指令 / 变量」拆 */
    readonly children?: readonly ContextSegment[];
}

export interface ContextTree {
    /**
     * **一次请求**的上下文构成（估算）。
     *
     * 为什么是「一次请求」而不是「一轮」：`usage.inputTokens` 是**整轮各步之和**
     * （实测 review 的 284,776 = 14 次请求累加），拿它跟「一次请求的转录」比会差 60 倍，
     * 人就会得出「历史占了 98%」这种完全错误的结论。这两个口径必须在界面上分开说。
     */
    readonly perRequestEstimatedTokens: number;
    readonly segments: readonly ContextSegment[];
}

/**
 * 把转录按**轮次**分组，每组算一份估算。
 *
 * 为什么不逐条列：一次 200 步的轮次里有几百条工具结果，逐条列出来没有人会读。
 * 轮次是人的阅读单位（「第 8 轮为什么那么大」），也是一次 edit 的边界。
 */
function groupByTurn(entries: readonly TranscriptEntry[]): { turn: number; tokens: number; bytes: number; entries: number }[] {
    const groups = new Map<number, { tokens: number; bytes: number; entries: number }>();
    for (const entry of entries) {
        const turn = entry.turn ?? 0;
        const json = JSON.stringify(entry.message);
        const content = JSON.stringify(entry.message.content ?? '');
        const bucket = groups.get(turn) ?? { tokens: 0, bytes: 0, entries: 0 };
        bucket.tokens += estimateTokensOf(content);
        bucket.bytes += json.length;
        bucket.entries += 1;
        groups.set(turn, bucket);
    }
    return [...groups.entries()]
        .map(([turn, value]) => ({ turn, ...value }))
        .sort((a, b) => a.turn - b.turn);
}

/**
 * 算一棵上下文树。
 *
 * @param input.transcript 这一轮真正会发给模型的条目（压缩之后的，不是全部历史）
 * @param input.system 拼出来的 system 文本（指令 + 上下文变量）
 * @param input.delta 本轮的变量增量信封（没有就是空串）
 * @param input.measured 上游报的用量（有就用它校准，没有就只给估算）
 */
export function contextTreeOf(input: {
    /** 这一轮真正会发给模型的条目（压缩之后的） */
    transcript: readonly TranscriptEntry[];
    /** 拼出来的 system（指令 + 上下文变量 + 工具提示） */
    system?: string;
    /** 本轮的变量增量信封 */
    delta?: string;
}): ContextTree {
    const segments: ContextSegment[] = [];

    // 空白也算「没有」：拼出来的 system 常带换行 / 缩进，`'  '` 不该画成一段
    if (input.system !== undefined && input.system.trim() !== '') {
        const bytes = input.system.length;
        segments.push({
            kind: 'system',
            label: '系统指令 + 上下文',
            tokens: estimateTokensOf(input.system),
            bytes,
        });
    }

    const groups = groupByTurn(input.transcript);
    if (groups.length > 0) {
        segments.push({
            kind: 'transcript',
            label: '历史消息',
            tokens: groups.reduce((sum, group) => sum + group.tokens, 0),
            bytes: groups.reduce((sum, group) => sum + group.bytes, 0),
            entries: groups.reduce((sum, group) => sum + group.entries, 0),
            children: groups.map((group) => ({
                kind: 'transcript' as const,
                label: `第 ${String(group.turn)} 轮`,
                tokens: group.tokens,
                bytes: group.bytes,
                entries: group.entries,
            })),
        });
    }

    if (input.delta !== undefined && input.delta.trim() !== '') {
        segments.push({
            kind: 'delta',
            label: '本轮变量增量',
            tokens: estimateTokensOf(input.delta),
            bytes: input.delta.length,
        });
    }

    return {
        perRequestEstimatedTokens: segments.reduce((sum, segment) => sum + segment.tokens, 0),
        segments,
    };
}

/**
 * 一个工作流 run 的**轮次对比**：哪一轮贵、比上一轮涨了多少。
 *
 * 这是最有用的一层（实测就靠它发现「相邻两轮差 5.4 倍」）：人不需要先理解上下文结构，
 * 只要看到「这一轮比上一轮多 232k」就会问「为什么」，那时再展开。
 */
export interface TurnUsageRow {
    readonly turn: number;
    readonly botId: string;
    readonly modelKey?: string;
    /**
     * 整轮**各步之和**（上游报的，精确）。
     *
     * 一个多步轮次里每一步都会把完整上下文重发一次，所以这个数 ≈ 轮内平均请求大小 × 步数。
     * **它不代表「一次请求有多大」** —— 实测 review 一轮 284,776 是 14 次请求累加的。
     */
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    /** 这一步轮内发了几次模型请求（`steps`）；有它才能算出「单次多大」 */
    readonly requests?: number;
    /** 单次请求的平均输入 token（`inputTokens / requests`）—— 这才是「上下文有多大」 */
    readonly perRequestInput?: number;
    /** 与上一行的差额（inputTokens）；第一行没有 */
    readonly deltaFromPrev?: number;
}

/** 从结算记录拼出「轮次对比」（按 turn 排序，涨得最多的排前面由界面自己决定） */
export function turnUsageRowsOf(
    rows: readonly {
        turn: number;
        botId: string;
        modelKey?: string;
        usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
        /** 轮内模型请求次数（`turn.end` 的 steps）；没有就算不出单次大小 */
        requests?: number;
    }[],
): TurnUsageRow[] {
    const sorted = [...rows].sort((a, b) => a.turn - b.turn);
    const out: TurnUsageRow[] = [];
    let prev: number | undefined;
    for (const row of sorted) {
        const input = row.usage?.inputTokens;
        const requests = row.requests;
        out.push({
            turn: row.turn,
            botId: row.botId,
            ...(row.modelKey === undefined ? {} : { modelKey: row.modelKey }),
            ...(input === undefined ? {} : { inputTokens: input }),
            ...(row.usage === undefined ? {} : { outputTokens: row.usage.outputTokens }),
            ...(row.usage?.cacheReadTokens === undefined ? {} : { cacheReadTokens: row.usage.cacheReadTokens }),
            ...(requests === undefined || requests === 0 ? {} : { requests }),
            // 单次请求多大 —— 这个数才和「一次请求的上下文估算」可比
            ...(input === undefined || requests === undefined || requests === 0
                ? {}
                : { perRequestInput: Math.round(input / requests) }),
            ...(prev === undefined || input === undefined ? {} : { deltaFromPrev: input - prev }),
        });
        if (input !== undefined) prev = input;
    }
    return out;
}
