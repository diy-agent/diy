// loop-report.ts —— 单 Agent loop 的结构化结果出口（`loop_report` 工具 + 停止条件）。
//
// 唯一轮末出口（`step_next` 已退役）：工具 `execute` 同步回调宿主，宿主受理后（`ok:true`）
// 本轮就停在这一步（`loopReportStopWhen` 认 `ok:true`）—— 后续由宿主按 Policy 决定，
// 而不是模型自己给下一轮指令。
//
// 每轮只受理一次（宿主判）：同一轮第二份报告回 `ok:false` → 不停轮，模型看得到错误自行收尾。

import { tool } from 'ai';
import { z } from 'zod';

import type { RunStopWhen } from '@diy-agent/agent';
import type { LoopReportHost } from '@diy-agent/agent-tools-contracts';

/** 「本轮结果」的控制工具名 */
export const LOOP_REPORT_TOOL = 'loop_report';

/** 工具结果是否「已受理」（`{ ok: true }`）：只有受理了才停这一轮 */
function reportAccepted(output: unknown): boolean {
    return typeof output === 'object' && output !== null && (output as { ok?: unknown }).ok === true;
}

/**
 * loop 模式的停止条件：最近一步里 `loop_report` 已受理（`ok:true`）时停在这一步。
 *
 * 与 `askStopWhen` 同一挂点（`RunOptions.stopWhen`，由装配方注入）—— 引擎不认识工具名。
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
            '循环能力工具：本轮结束时汇报结果，并决定要不要再来一轮（受理后本轮立即结束；每轮只报一次）。\n' +
            '仅当上下文 vars.loop.enabled 为 true（当前在循环轮中）才可调用；关闭时调用会返回错误。\n' +
            'status：`continue` = 本轮告一段落、还要下一轮 / `complete` = 已做完、结束循环 / ' +
            '`blocked` = 卡住或需要人决定、结束循环交还人。\n' +
            'summary：一句话小结（continue 时写清本轮做了什么与下一步打算）；' +
            'next：可选，下一轮开场的指令（逐字进入下一轮；由当前循环模式的策略决定怎么用）；output：可选的结构化事实。\n' +
            '不调用也可以：本轮正常结束后循环自动退出（开放循环）。每轮只报一次；受理后不要再调其他工具。',
        inputSchema: z.object({
            status: z.enum(['continue', 'complete', 'blocked']),
            summary: z.string().min(1),
            next: z
                .string()
                .optional()
                .describe('下一轮指令（status=continue 时可选）：下一轮开场的指令原文（策略负责放进下一轮）'),
            output: z.record(z.string(), z.unknown()).optional(),
        }),
        execute: async ({ status, summary, next, output }) =>
            host.report({
                status,
                summary,
                ...(next === undefined ? {} : { next }),
                ...(output === undefined ? {} : { output }),
            }),
    });
}
