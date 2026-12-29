// tools/flow.ts —— Work 级工作流阶段动作（2026-12-28 批退役后从 `batch` 工具拆出来的唯一 flow 写入口）。
//
// 批时代阶段动作挂在批上（`batch({ action: advance|skip|reject|assess })`）；批退役后
// flow 游标在 Work 级（`work_tasks.flow_current`），工具只剩这一个动词面：`flow_move`。
// 纯判据在 protocol 的 `transitionFlow`；落库 + 事件由宿主（`WorkItemHost.moveFlow`）做。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { FlowMove } from '@diy-agent/protocol';
import type { WorkItemHost } from '@diy-agent/work-contracts';

const MOVE_LABEL: Record<FlowMove, string> = { advance: '推进', skip: '跳过', reject: '打回', assess: '评估' };

export function flowTools(host: WorkItemHost): ToolSet {
    return {
        flow_move: tool({
            description: [
                '**何时用**：这个 Work 选了工作流（flow）时，推进当前阶段（做完 / 跳过 / 打回 / 待评估选阶段）用。',
                '**workId 必填**（取自 `vars.works` 条目里的 `id`）—— 没有默认 Work。',
                '**普通态**（这个 Work 没选工作流）没有阶段可操作，别调它。',
                '',
                '`action`（干什么 + 效果）：',
                '· `advance` —— 当前阶段做完 → 下一阶段（末阶段 → 走完）——**效果**：游标推进 + 记一条 advance 事件。',
                '· `skip`    —— 当前阶段不做 → 跳过（同推进但不代表做过）——**效果**：记一条 skip 事件。',
                '· `reject`  —— 打回到更早阶段（`to` 必填：只能选当前阶段**之前**的；走完后可选任一阶段；可带 `reason`）。',
                '· `assess`  —— 待评估（换流 / 改模板后）→ 选一个实际阶段（`to` 必填；不给就选第一步）。',
                '**注意**：flow-loop / 验收不代你推进；阶段有 hint 告诉你要做到什么。',
            ].join('\n'),
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
                action: z.enum(['advance', 'skip', 'reject', 'assess']),
                to: z.string().optional().describe('`reject` / `assess` 用：目标阶段 id（flow 步骤，如 dev；assess 缺省 = 第一步）'),
                reason: z.string().optional().describe('`reject` 用：为什么打回（一句话，可选）'),
            }),
            execute: async (input) => {
                if (host.moveFlow === undefined) throw new Error('当前宿主不支持 flow 动作（缺 moveFlow 端口）');
                const workId = await host.workIdOf(input.workId);
                const flow = await host.taskFlow?.(workId);
                if (flow === undefined || flow.flowId === null) {
                    throw new Error('这个 Work 没有 flow（普通态：没选工作流）——没有阶段可操作；要流程化先在 Work 上选一条工作流');
                }
                const result = await host.moveFlow(workId, input.action, {
                    ...(input.to === undefined || input.to === '' ? {} : { target: input.to }),
                    ...(input.reason === undefined || input.reason === '' ? {} : { reason: input.reason }),
                });
                if (result === undefined) return { ok: false, error: 'flow 动作没有执行（宿主未返回结果）' };
                return {
                    ok: true,
                    action: input.action,
                    label: MOVE_LABEL[input.action],
                    current: result.flowCurrent,
                    message: result.message,
                };
            },
        }),
    };
}
