// tools/step-result.ts —— `submit_step_result`：工作流一步的**唯一出口**。
//
// ── 为什么不是「让模型最后说一句结论，宿主解析」──
// 用户 2026-12-01 裁决：LLM 对话要**函数化** —— 一步的结局必须是一个**结构化返回值**，
// 由引擎直接读，而不是从正文里正则捞「结论：通过 / 打回」。理由：
//   · 自由文本里模型爱加前缀（「以下是结论：」）或改写措辞（「通过」「已经通过」），
//     解析永远在猜；导流成 tool 之后，拿不到合规参数 = 这一步就不算完成（判定干净）。
//   · 同源先例：压缩的 `submit_summary`（compaction.ts，`toolChoice` 强制），
//     以及 job 的结局（state / exitCode 也是数据不是文本）。
//
// ── 语义 ──
//   · 工具只**记录**一步的结局，不推进、不发消息 —— 推进由引擎在 turn 收尾时统一做
//     （一个出口，不产生第二份状态）。
//   · 不是当前步骤的 bot 调用它 = 拒（否则一个旁观的 bot 能把别人的步判掉）。

import { tool } from 'ai';
import { z } from 'zod';

/** 一步的判定（目前只有两态；`hold` 留给审批/ask 节点） */
export const STEP_VERDICTS = ['pass', 'reject'] as const;
export type StepVerdict = (typeof STEP_VERDICTS)[number];

export interface AcceptanceMark {
    readonly id: string;
    readonly done: boolean;
    readonly note?: string;
}

export interface StepResultInput {
    readonly roomId: string;
    readonly botId: string;
    readonly verdict: StepVerdict;
    readonly reason: string;
    /** 这一步满足了哪些验收项（bot 自己勾，人再验） */
    readonly acceptance?: readonly AcceptanceMark[];
}

export interface StepResultHost {
    /** 宿主收到的结构化结局（server 侧直接交给工作流引擎） */
    readonly onResult: (input: StepResultInput) => Promise<void> | void;
    /** 这一轮是不是「当前步骤」的 bot（不是则拒绝调用） */
    readonly isCurrent: (botId: string) => boolean;
    readonly roomId: string;
    readonly botId: string;
}

export function stepResultTool(host: StepResultHost) {
    return tool({
        description:
            '提交**这一步**的结论（工作流中唯一合法的结束方式）。' +
            'verdict=pass 表示这一步做完了、交给下一步；verdict=reject 表示没通过、打回给上一步重新做。' +
            'reason 用一句话写清判据（打回时必须写清哪里不对）。' +
            'acceptance 可选：把你这一轮**已经满足**的验收项按 id 标上（做了就勾、附一句怎么验的），' +
            '人在验证阶段会看它 —— 不要替人决定「验收通过」。' +
            '**必须在这轮结束前调用它**；没有调用 = 这一轮不算完成。',
        inputSchema: z.object({
            verdict: z.enum(STEP_VERDICTS).describe('pass=通过、进入下一步；reject=打回上一步'),
            reason: z.string().describe('一句话结论（打回时必须写清问题）'),
            acceptance: z
                .array(
                    z.object({
                        id: z.string().describe('验收项 id（需求文档里的那一条）'),
                        done: z.boolean().describe('这一步是否满足了它'),
                        note: z.string().optional().describe('怎么验的 / 结果如何（写给人看）'),
                    }),
                )
                .optional()
                .describe('这一步满足了哪些验收项；不传 = 不改动它们'),
        }),
        execute: async (input) => {
            if (!host.isCurrent(host.botId)) {
                throw new Error(`当前步骤不是 ${host.botId}，不能替它提交结论`);
            }
            await host.onResult({
                roomId: host.roomId,
                botId: host.botId,
                verdict: input.verdict,
                reason: input.reason,
                ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
            });
            return { ok: true };
        },
    });
}
