// loop-report.ts —— 单 Agent loop 的结构化结果出口（`loop_report` 工具 + 停止条件）。
//
// 与 `step_next` 同一模式：工具 `execute` 同步回调宿主，宿主受理后（`ok:true`）本轮就停在
// 这一步（`loopReportStopWhen` 认 `ok:true`）—— 区别是后续由宿主按 Policy 决定，
// 而不是模型自己给下一轮指令。
//
// 每轮只受理一次（宿主判）：同一轮第二份报告回 `ok:false` → 不停轮，模型看得到错误自行收尾。

import { tool } from 'ai';
import { z } from 'zod';

import type { RunStopWhen } from '@diy-agent/agent';
import type { LoopReportHost } from '@diy-agent/entity-runtime';

/** 「本轮结果」的控制工具名 */
export const LOOP_REPORT_TOOL = 'loop_report';

/** 工具结果是否「已受理」（`{ ok: true }`）：只有受理了才停这一轮 */
function reportAccepted(output: unknown): boolean {
    return typeof output === 'object' && output !== null && (output as { ok?: unknown }).ok === true;
}

/**
 * loop 模式的停止条件：最近一步里 `loop_report` 已受理（`ok:true`）时停在这一步。
 *
 * 与 `stepNextStopWhen` 同一挂点（`RunOptions.stopWhen`，由装配方注入）—— 引擎不认识工具名。
 */
export const loopReportStopWhen: RunStopWhen = ({ steps }) => {
    const last = steps[steps.length - 1];
    return (
        last?.toolResults?.some((r) => r.toolName === LOOP_REPORT_TOOL && reportAccepted(r.output)) ?? false
    );
};

export function loopReportTool(host: LoopReportHost) {
    return tool({
        description:
            '汇报本轮结果（每轮结束前调用一次；受理后本轮立即结束，宿主按循环策略决定下一轮）：\n' +
            'status：`continue` = 本轮报完（下一步由策略定）/ `blocked` = 卡住、停循环等人。\n' +
            'summary：一句话小结。output：策略要的结构化事实（例如 review 的 `{verdict:"pass"|"fail", issues}`、' +
            '交付的 `{delivered:true}`）——模型只报事实，完成与否由策略判。\n' +
            '每轮只报一次；受理后不要再调其他工具。全部完成后也由策略结束，不要跳过阶段。',
        inputSchema: z.object({
            status: z.enum(['continue', 'blocked']),
            summary: z.string().min(1),
            output: z.record(z.string(), z.unknown()).optional(),
        }),
        execute: async ({ status, summary, output }) =>
            host.report({ status, summary, ...(output === undefined ? {} : { output }) }),
    });
}
