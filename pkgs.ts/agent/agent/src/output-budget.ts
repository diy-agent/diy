// output-budget.ts —— 这一轮**能要多少输出**：按窗口剩余算，而不是照抄模型的 limit.output。
//
// 为什么（2026-12-01 实证，本房间那一轮）：模型 deepseek-v4.1-flash 声明 output 上限 384000、
// 窗口 1048576。会话长到 664947 token 时，请求仍然写 `max_tokens: 384000` ——
// 664947 + 384000 = 1048947 > 1048576，上游直接 400：
//   「This model configuration accepts at most 1048576 combined input and output tokens.」
// 也就是说：**我们自己发了一个必然被拒的请求**，白花一次往返，人只看到一大段英文。
//
// 压缩判据（轮首 / 轮内水位）量的都是**输入**，它并不知道输出还要占窗口的一部分；
// 于是「输入没到压缩线」与「输入 + 输出超窗」可以同时成立 —— 这一层补的就是这个差。
//
// 三条边界：
//   · 窗口未知 ⇒ 不做任何推算（原样返回 limit.output）—— 与压缩判据同一条规矩，不猜；
//   · 只在**剩余不够**时才缩，够就一个字都不改（缩输出会让模型写不完就断）；
//   · 缩到最小值以下 ⇒ 报 `too-tight`，由调用方决定（压一轮再来，而不是发一个注定被拒的请求）。

/** 扣掉的余量：system / 工具定义 / 估算误差都在这里，别指望 `inputTokens` 精确 */
const RESERVE_RATIO = 0.02;
const RESERVE_MIN = 8_192;
/** 低于这个数就别发了：几百 token 的输出只会把话截断，不如先压上下文 */
export const MIN_OUTPUT_TOKENS = 1_024;

export interface OutputBudgetInput {
    /** 模型声明的输出上限（目录里的 `limit.output`） */
    readonly limitOutput: number;
    /** 上下文窗口（token）；未知 = 不推算 */
    readonly windowTokens?: number;
    /** 本次请求的输入估算（token） */
    readonly inputTokens: number;
}

export interface OutputBudget {
    readonly maxOutputTokens: number;
    /** 缩过没有（日志 / 界面据此说明「不是模型写的上限」） */
    readonly clamped: boolean;
    readonly reason: 'no-window' | 'fits' | 'clamped' | 'too-tight';
    /** 这次推算的中间数（日志用；不懂就别显示） */
    readonly detail?: { windowTokens: number; inputTokens: number; reserve: number; remaining: number };
}

/** 余量随窗口走（1M 窗口 2% ≈ 21k；小窗口也用 8k 兜底） */
export function reserveTokensOf(windowTokens: number): number {
    return Math.max(RESERVE_MIN, Math.round(windowTokens * RESERVE_RATIO));
}

export function outputBudgetOf(input: OutputBudgetInput): OutputBudget {
    const windowTokens = input.windowTokens;
    if (windowTokens === undefined || !(windowTokens > 0)) {
        return { maxOutputTokens: Math.max(1, Math.floor(input.limitOutput)), clamped: false, reason: 'no-window' };
    }
    const reserve = reserveTokensOf(windowTokens);
    const remaining = Math.floor(windowTokens - input.inputTokens - reserve);
    const detail = { windowTokens, inputTokens: Math.round(input.inputTokens), reserve, remaining };

    if (remaining >= input.limitOutput) {
        return { maxOutputTokens: input.limitOutput, clamped: false, reason: 'fits', detail };
    }
    if (remaining >= MIN_OUTPUT_TOKENS) {
        return { maxOutputTokens: remaining, clamped: true, reason: 'clamped', detail };
    }
    // 连最小输出都放不下：这一轮该先压缩，不该发
    return { maxOutputTokens: MIN_OUTPUT_TOKENS, clamped: true, reason: 'too-tight', detail };
}
