// tools/compress.ts —— `compress_context` 工具：**压缩由 bot 自己的一轮发起**（2026-12-01 用户定）。
//
// 为什么不做成「后台动作」（之前的样子）：
//   用户点「压缩」后的期望时序是
//     ① 立刻看到一张系统卡（点了）
//     ② **bot 真跑一轮**（会话里看得见它在做）
//     ③ 这一轮里调工具，把压缩做完
//     ④ 工具结果渲染成结果卡
//   后台动作只有 ①④，中间那段不存在 —— 于是界面上看不到"谁在做、做到哪"，
//   也享受不到轮次链路已有的 delta / 工具行 / 错误重试。
//
// 工具本身**不做业务**：压缩逻辑（摘要、校验、fold）仍在 session 侧（`forceCompact`），
// 这里只负责「让它成为一次可被看见的调用」，并把结果整理成能直接渲染的形状。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

/** 一次压缩的结果（工具返回值；同时也是结果卡的数据源） */
export interface CompressOutcome {
    dropped: number;
    before: { entries: number; chars: number };
    after: { entries: number; chars: number };
    durationMs: number;
    /** 本次有没有**新生成**摘要 */
    summarized: boolean;
    summaryChars?: number;
    /** 摘要没成的原因（压缩本身仍生效） */
    summaryError?: string;
}

/**
 * @param run 真正执行压缩（由房间提供：它知道是哪条会话）
 */
export function compressTool(
    run: (input: { summary: string; keepTurns?: number }) => Promise<CompressOutcome>,
): ToolSet {
    return {
        compress_context: tool({
            description:
                '压缩当前会话的上下文：把较早的历史折叠成摘要，只保留最近若干轮。' +
                '**由系统事件（用户点了压缩）触发时才调用**；平时不要主动调 —— 上下文快满时系统会自己处理。',
            inputSchema: z.object({
                summary: z
                    .string()
                    .describe('你写好的接续摘要（会被放进上下文头部，替代被折叠的那段历史）。写成后续接手的人能直接继续干活的样子。'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('保留最近几轮（缺省按房间预算，通常 2）'),
            }),
            execute: async (input) => run(input),
        }),
    };
}
