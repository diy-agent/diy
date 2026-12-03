// tools/compress.ts —— `compress` 工具：把 bot 这一轮写好的摘要落盘（折叠历史 + 记折叠账）。
//
// 为什么压缩要走工具（2026-12-01 用户拍板，##58）：旧路径是点按钮 → 后台偷偷调一次 LLM，
// 人看不见 bot 到底读了什么、总结成什么样。新路径：点「压缩」只发一条普通消息把 bot 叫醒，
// 它自己读历史、写摘要，再把 summary 当参数传给这个工具落盘 —— 读了什么、总结成什么样，
// 都是它这一轮的可回看输出；工具只负责「写」，不负责「想」。
//
// 结论卡（压了多少 / 摘要可展开）由房间在工具执行成功后落库（宿主给的回调里做），
// 工具返回值只对模型说话：成了说清压了多少，没成说清为什么。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

/** 工具执行结果（宿主包过一层，把「没得压」也变成不报错的回执） */
export type CompressOutcome =
    | {
          ok: true;
          /** 折叠了几条 */
          dropped: number;
          before: { entries: number; chars: number };
          after: { entries: number; chars: number };
          keepTurns: number;
          /** 摘要是否写进折叠说明（空串摘要 = false，见 summaryError） */
          summarized: boolean;
          summaryError?: string;
      }
    | { ok: false; reason: string };

/**
 * 宿主回调：房间把「压这个成员 + 落结论卡」包成这个接口，工具只管参数和回执。
 * 不传 = 没有这个工具（而不是给了再失败）。
 */
export interface CompressHost {
    /** 不传 summary = 「摘要」开关关着：只折叠，不生成摘要（不调 LLM） */
    compress(input: { summary?: string; keepTurns?: number }): Promise<CompressOutcome>;
}

export function compressTool(host: CompressHost | undefined): ToolSet[string] | undefined {
    if (host === undefined) return undefined;
    return tool({
        description:
            '压缩会话上下文（把较早的历史折叠成一份**交给下一个接手者用的检查点**）。' +
            '**只在收到「要开始压缩了」的系统消息时调用**：先自己读全当前上下文、按指令里的分节模板写好检查点，' +
            '再把它作为 summary 参数传进来 —— 工具只落盘（替换历史 / 记折叠账），不替你读历史、也不替你写。' +
            '如果压缩指令说「不写摘要」，就**不要传 summary**（只折叠）。' +
            '折叠从**下一轮**生效（本轮请求已按旧上下文发出），结果里会写清压了多少。' +
            '**调用后这一轮就收尾**：正文回一句结果即可，不要再执行其他步骤（不要跑 git / 读文件 / 做任务）。',
        inputSchema: z.object({
            summary: z
                .string()
                .min(1)
                .optional()
                .describe('检查点正文（中文，按指令里的 ## 分节模板写；只有正文，无前言）；压缩指令说「不写摘要」时可省略'),
            keepTurns: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe('保留最近几轮（0 = 压到头）；不填 = 指令里给你的值 / 房间缺省'),
        }),
        execute: async ({ summary, keepTurns }) => {
            const outcome = await host.compress({
                ...(summary === undefined ? {} : { summary }),
                ...(keepTurns === undefined ? {} : { keepTurns }),
            });
            if (!outcome.ok) return `没压成：${outcome.reason}`;
            const lines = [
                `已压缩：折叠 ${outcome.dropped} 条` +
                    `（${outcome.before.entries} → ${outcome.after.entries} 条 / ` +
                    `${outcome.before.chars} → ${outcome.after.chars} 字符），保留最近 ${outcome.keepTurns} 轮。`,
            ];
            if (outcome.summarized) {
                lines.push('摘要已写进折叠说明；结论卡已发到会话里（人能看到摘要全文）。');
            } else if (outcome.summaryError === undefined) {
                // 没传 summary = 按要求不写摘要：这不算失败，也別说成「没写成」
                lines.push('按指令未生成摘要（只折叠）。');
            } else {
                lines.push(`摘要没写成（${outcome.summaryError}）：折叠已生效，沿用旧摘要。`);
            }
            // 「到此结束」必须写死：不写的话模型会把它当开工信号，顺手再跑一堆无关步骤
            lines.push('折叠从下一轮生效。**压缩到此结束**：正文回一句结果就收尾，不要再执行任何其他步骤。');
            return lines.join('\n');
        },
    }) as ToolSet[string];
}
