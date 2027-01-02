// src/shared/context/select-kept-boundary.ts
// 🎯 压缩边界的**唯一判据**（##442，2026-10-27 用户拍板「最大精简」）。
//
// ── 算法（只有这三步）──
//   ① 从最后一条往前累加 token，累到再加就超 `retainTokens` 为止（保留尽可能长的尾段）；
//      `retainTokens` 缺省 = `W × 0.16`；2026-12-16 起的压缩路径按「最近 keepTurns 轮」换算
//      （keepTurns=0 → `dropAll` 整段丢）
//   ② 切点吸附到最近的 **user 消息**；有 turn 字段时再吸附到**轮首**
//      （消息边界 + 轮首 ⇒ tool call/result 不可能被拆，消息级 ≡ 轮级）；
//   ③ 压完仍超触发线 ⇒ 不压（空转判据；`force` / `skipRetainedCheck` 跳过它）。
//
// 触发线 = `W − max(W × 0.1, 16000)`（零旋钮：给输出/摘要留 10%，小窗口至少留 16k）。
//
// ── 来源与选择依据（2026-10-26/27 调研 dsh / opencode v2 / pi）──
//   · 保留比例 0.16：dsh `compaction-basic` 的 DEFAULT_RETAIN_RATIO；128k→20k、
//     256k→41k、1M→160k，正好落在 opencode 固定 15k / pi 固定 20k 的小窗口量级。
//   · 触发式 `W − max(10%,16k)`：opencode v2 的 `W − max(10%,16k)`（pi 是 W−16384），
//     比 dsh 的 `min(0.8W,...)` 更小窗口友好；用户 2026-10-27 选「零旋钮」，故不配置。
//   · 切点落 user/轮首：三家共识「选的时候就只许落在合法位置」（dsh 配对断言 /
//     opencode 吸附 user / pi 切点白名单）；diy 用 turnId，比 opencode 更精确。
//   · 不保头：dsh/opencode/pi 都没有。保头会让 `keptFromTurnId` 永远指向第 1 轮，
//     边界锚点无法前进（##266 实测）。
//   · 不做事后配平：事后补一个方向就会漏另一个方向（##444 `Tool result is missing`）。
//   · 固定 0.16 而不是 0.5：0.5 在 128k 上只腾出 43%（每 12 步压一次），1M 上留 500k
//     原文（浪费）；用户 2026-10-27 明确「0.16 按 dsh 来」。
//
// ── 调用链（改之前先看这里）──
//   selectKeptBoundary（本文件） → history-limit.selectCompactableRange（适配）
//   → local-agent.appliedHistoryRange（只有 triggered 事件才写 turns 边界）
//   → local-agent.compact（审计/内存态） → preflight（0.8W 最后保险）
//   边界落盘在 turns.jsonl v3（retainTokens/windowTokens/cut.turnId/ref）。
//
// ── 已知未完成（别误以为已做）──
//   · `summary.mode: model` 的**自动摘要生成**还没接进压缩事务；当前摘要为空时
//     通知会明确说「model 模式摘要未生成」，不要把它当 self。
//   · system + runtime 体积上限（dsh 65536 字节 / pi 不限）只写在注释，未改行为。
//   · step 7：turns 唯一边界、compact-state/日志纯审计、segment.json 尚未收敛。
//
// 纯函数：禁止 import node:*（core / UI / 单测共用同一份判据）。

import { ratioTokensOf } from './compact-settings.js';

/** 边界计算只需要「多大」与「这条是不是 user」 */
export interface BoundaryMessage {
    /** 该条消息的估算 token 数 */
    tokens: number;
    /** 这条是不是 user 消息（切点只许落在这里） */
    user?: boolean;
    /** 属于哪一轮（有它时切点必须落在**轮首**，保证消息级 ≡ 轮级） */
    turn?: string;
}

export interface KeptBoundary {
    /** 保留区起点下标（这条及之后保留；它之前全部丢弃） */
    cut: number;
    /** 丢掉的消息条数（= `cut`） */
    dropped: number;
    /** 保留段实际的 token 数（可能 > 保留量：一条消息/一轮本身超大时） */
    retainedTokens: number;
    /** `none` = 什么都没丢 · `drop` = 真的丢了 `dropped` 条 */
    kind: 'none' | 'drop';
}

/** 压完保留多少：窗口 × 0.16（dsh 同值；128k→20k、256k→41k、1M→160k） */
export const RETAIN_RATIO = 0.16;

/** 触发线预留：窗口的 10% 或 16k token，取大者（零旋钮） */
export const TRIGGER_RESERVE_RATIO = 0.1;
export const TRIGGER_RESERVE_MIN = 16_000;

/** 触发线 = 窗口 − max(10%, 16k) */
export function triggerTokensOf(windowTokens: number): number {
    if (!(windowTokens > 0)) return 0;
    return Math.max(0, Math.floor(windowTokens - Math.max(windowTokens * TRIGGER_RESERVE_RATIO, TRIGGER_RESERVE_MIN)));
}

/**
 * 统一触发线：窗口默认线（W − max(10%W, 16k)）与配置上限（compact.json triggerTokens）取 min。
 * 配置只能把线往下压，不能把窗口顶爆；窗口未知时若给了配置就用配置。
 */
export function effectiveTriggerTokensOf(windowTokens: number | undefined, limitTokens?: number): number {
    const cap = limitTokens !== undefined && limitTokens > 0 ? Math.floor(limitTokens) : undefined;
    if (windowTokens === undefined || !(windowTokens > 0)) return cap ?? 0;
    const derived = triggerTokensOf(windowTokens);
    if (derived <= 0) return cap ?? 0;
    return cap === undefined ? derived : Math.min(derived, cap);
}

/**
 * 压缩用的窗口 = 消息预算 = 窗口 − 输出预留。
 *
 * 窗口是 **input + output 共享**的（deepseek 等：`input + max_tokens ≤ window`），所以压缩判据
 * 必须先把「这一轮要预留多少输出」扣掉，再拿剩下的当输入预算（dsh 的 `messageBudget` 同口径）。
 * 没扣的后果：1M 窗口按 943k 触发，而实际可用输入只有 ~664k → 请求按 400 死掉（2026-12-03 实测）。
 *
 * **小窗口退回整窗口**：扣完连触发线自己的固定余量（`TRIGGER_RESERVE_MIN`）都放不下时，
 * 用缩小后的窗口算触发线会得出「永远不压 / 压了也空转」的退化结果；这种窗口本来就装不下多少输入，
 * 由请求侧的 `outputBudgetOf`（max_tokens 收窄）兜底，压缩这边保持原判据即可。
 */
export function compactBudgetOf(windowTokens: number, reservedOutputTokens: number): number {
    if (!(windowTokens > 0)) return 0;
    const budget = Math.floor(windowTokens - Math.max(0, reservedOutputTokens));
    return budget > TRIGGER_RESERVE_MIN ? budget : Math.floor(windowTokens);
}

/**
 * 水位触发线（dsh 式，Work #357）：`min(W × ceilingRatio, W − 输出预留 − 余量)`。
 *
 * dsh compaction-basic 的原式：`messageBudget = W − reservedCompletionTokens`；
 * `pressureBudget = messageBudget − headroomTokens`；`threshold = min(W × thresholdRatio, pressureBudget)`。
 * 两项取小：比例是硬上限（0.9 → 1M 窗 900k）；「给这次请求要写的输出 + 估算余量留够位置」
 * 是第二道保险（输出预留大 / 小窗口时它更紧）。
 *
 * W ≤ 0 ⇒ 0（约定 0 = 不触发）；W − 预留 − 余量 ≤ 0（小窗配了大预留）⇒ 退回比例项（不把线压成 0）。
 */
export function compactTriggerTokensOf(
    windowTokens: number,
    ceilingRatio: number,
    outputReserveTokens: number,
    headroomTokens: number,
): number {
    if (!(windowTokens > 0)) return 0;
    const byRatio = ratioTokensOf(windowTokens, ceilingRatio);
    const byBudget = Math.floor(windowTokens - Math.max(0, outputReserveTokens) - Math.max(0, headroomTokens));
    return byBudget > 0 ? Math.min(byRatio, byBudget) : byRatio;
}

/** 保留量 = 窗口 × 0.16 */
export function retainTokensOf(windowTokens: number): number {
    if (!(windowTokens > 0)) return 0;
    return Math.max(1, Math.floor(windowTokens * RETAIN_RATIO));
}

const none = (): KeptBoundary => ({ cut: 0, dropped: 0, retainedTokens: 0, kind: 'none' });

/**
 * 算保留边界（**唯一判据**）。
 *
 * @param retainTokens 保留量（缺省 `W × 0.16`；2026-12-16 起的压缩路径按最近 keepTurns 轮换算传进来）
 * @param triggerTokens 触发线 = `W − max(10%W, 16k)`；压完仍超它 ⇒ 不压
 * @param opts.force 手动压缩：跳过「压完仍超触发线」这条（内容再小也要真丢东西）
 * @param opts.dropAll 一条不留（跳过 user/轮首吸附，cut 落在末尾）。只有调用方明确要
 *   「真 0 轮」时才给；**2026-12-16 起 keepTurns=0（默认）就走它**（自动 / 手动同一份）。
 */
export function selectKeptBoundary(
    messages: readonly BoundaryMessage[],
    retainTokens: number,
    triggerTokens: number,
    opts: { force?: boolean; skipRetainedCheck?: boolean; dropAll?: boolean } = {},
): KeptBoundary {
    const n = messages.length;
    if (n === 0) return none();
    // 「保留 0 轮」：整段丢弃，不做 user/轮首吸附 —— 吸附的那一下正是
    // 「0 轮也留最后 1 轮」的来路（2026-12-12 实测）。
    if (opts.dropAll === true) return { cut: n, dropped: n, retainedTokens: 0, kind: 'drop' };
    if (!(retainTokens > 0)) return none();

    // ① 从尾往前累加，**累到再加就超上限为止**（保留尽可能长的、不超过上限的尾段）。
    //
    // 为什么不是「累加到 ≥ 保留量」（2026-12-12 实测）：保留量 = 压缩上限后，最后一轮比上限短时
    // 「累加到 ≥ 上限」会吞掉前面一整轮，切点反而退到 0（实测：两轮各 1500、上限 2000 ⇒ 切到 0，
    // 压了个寂寞）。「尾段 ≤ 上限」才是「压到 ≤ 上限」的正确说法：够长、又不超。
    let acc = 0;
    let i = n - 1;
    for (; i >= 0; i--) {
        const tokens = messages[i]!.tokens;
        if (i < n - 1 && acc + tokens > retainTokens) break;
        acc += tokens;
    }
    // ② 切点吸附到 user：**从 i+1 往后找**（messages[i] 是「再加就超」的那条，不保留），
    //    i+1 之后没有 user 时才往前找。
    //
    // 为什么不再一律往前（2026-12-12 实测）：目标改成「压到 ≤ 压缩上限」后，保留段往往落在
    // **最后一轮内部**；往前找 user 会退到上一轮开头的 user，把最后一轮也切掉。
    let cut = -1;
    for (let j = i + 1; j < n; j++) {
        if (messages[j]!.user) {
            cut = j;
            break;
        }
    }
    if (cut < 0) {
        for (let j = i; j >= 0; j--) {
            if (messages[j]!.user) {
                cut = j;
                break;
            }
        }
    }
    if (cut <= 0) return none();
    const cutTurn = messages[cut]!.turn;
    if (cutTurn) {
        let start = cut;
        while (start > 0 && messages[start - 1]!.turn === cutTurn) start--;
        // 轮首通常是开场 user；万一不是，退到该轮第一条 user
        for (let j = start; j <= cut; j++) {
            if (messages[j]!.user) {
                start = j;
                break;
            }
        }
        cut = start;
        if (cut <= 0) return none();
    }

    let retained = 0;
    for (let j = cut; j < n; j++) retained += messages[j]!.tokens;
    // ③ 压完仍超触发线 ⇒ 不压（手动 force 跳过；覆盖触发线的「测压缩」也跳过，见下）
    //
    // 为什么覆盖触发线时要跳过：这条判据的意图是「压了还是超线 = 白压」，对**窗口口径**成立；
    // 但配置里设的触发线是**测试旋钮**（用户 2026-12-10：「设成 2000 但没触发」）——
    // 会话最近一轮本身就几十万 token，保留区永远 ≥ 2000 ⇒ 永远不压。
    // 那时该丢的是**老消息**（真丢得掉），不是拿「压完还超」当理由什么都不做。
    if (!opts.force && opts.skipRetainedCheck !== true && retained >= triggerTokens) return none();

    return { cut, dropped: cut, retainedTokens: retained, kind: 'drop' };
}

/** 这次是否真的丢了东西（= 是不是一次压缩事件） */
export const hasDropped = (b: KeptBoundary): boolean => b.kind === 'drop';
