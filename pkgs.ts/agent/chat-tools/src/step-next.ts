// step-next.ts —— `step_next`：一轮做一件事，做完自己排下一轮。
//
// 它不是普通业务工具，是一次**主动交接**：承接受理后当前轮就收在这一步（`agent.ts` 的
// `stopWhen` 认 `STEP_NEXT_TOOL` 这个名字、只看 `ok:true`），宿主把 instruction 作为下一轮的
// 输入再激活同一个 bot（同会话、上下文保留、新 turnId）。由此两条推论：
//   · 受理（`{ok:true}`）⇒ 本轮结束，下一轮自己会来；
//   · 不受理（`{ok:false}`，例如这一轮已经排过 / 连续轮数到顶）⇒ **本轮不停**，模型还看得到
//     这句错误，自己决定收尾还是向用户汇报。
//
// 全程不等下一轮：宿主同步受理（只把消息排进队列），这里只拿回执。

import { tool } from 'ai';
import { z } from 'zod';

import type { RunStopWhen } from '@diy-agent/agent';
import type { NextTurnHost } from '@diy-agent/entity-runtime';

/** 「安排下一轮」的控制工具名（工具名/受理形状归本工具包，核心引擎不认识它） */
export const STEP_NEXT_TOOL = 'step_next';

/** `step_next` 的工具结果是否「已受理」（`{ ok: true }`）：只有受理了才停这一轮 */
function stepNextAccepted(output: unknown): boolean {
    return typeof output === 'object' && output !== null && (output as { ok?: unknown }).ok === true;
}

/**
 * 配套的停止条件：装配根注入 `RunOptions.stopWhen`（`TurnEngine` → `runAgent`），
 * 当最近一步里 `step_next` 已受理时停在这一步。
 *
 * 引擎只负责「条件命中 ⇒ 停在这一步并把 finishReason 归一为 stop」；它不知道工具名与
 * `{ ok: true }` 形状 —— 这是本工具包（及其装配方）自己的知识。
 */
export const stepNextStopWhen: RunStopWhen = ({ steps }) => {
    const last = steps[steps.length - 1];
    return last?.toolResults?.some((result) => result.toolName === STEP_NEXT_TOOL && stepNextAccepted(result.output)) ?? false;
};

export function stepNextTool(host: NextTurnHost) {
    return tool({
        description:
            '安排下一轮工作：当前这一轮做完了，但用户要的事还没完时调用。\n' +
            'instruction 写成行动契约（三四句话）：① 下一轮做什么（带路径 / 命令 / 标识）；' +
            '② 通过 / 不通过的硬判据（怎么验）；③ 通过去哪、不通过退回哪。\n' +
            '本轮有偏离 / 受阻 / 遗留问题就写进 note（会随 instruction 一起带进下一轮）。\n' +
            'instruction 原文会原样渲染成界面上的「已安排下一轮」卡（Markdown，可含 a2ui-express / mermaid 围栏），' +
            '同时也原封不动作为下一轮你收到的 notify —— 所以怎么排版、放不放给人看的步骤图示，全由你的技能 / 规范决定。\n' +
            '**受理后当前这一轮立即结束**，系统会带着这条 instruction 再激活你（同一个会话，上下文都在）；' +
            '回执里有 n / left（第几轮、还剩几次额度）。\n' +
            '整个要求都完成了就不要调用（直接汇报结果）；需要用户决定用 ask，不要用这个。',
        inputSchema: z.object({
            instruction: z.string().min(1).describe('下一轮要做的具体工作（做什么 + 硬判据 + 通过/退回去向）'),
            note: z
                .string()
                .min(1)
                .optional()
                .describe('本轮偏离 / 受阻 / 已知问题的备注（可选，随 instruction 带进下一轮）'),
        }),
        execute: async ({ instruction, note }) =>
            host.schedule({ instruction, ...(note === undefined ? {} : { note }) }),
    });
}
