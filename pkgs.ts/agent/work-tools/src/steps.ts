// steps.ts —— 动态步骤（work_steps；Work #283 试验）的 agent 工具。
//
// 与 RPC `works.steps.*` 同一套语义：list / add / update / notify / receipt / complete / cancel。
// workId 必须显式传（没有「当前 Work」默认值），宿主 workIdOf 校验范围；actor 绑定 host.botId。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkStepHost } from '@diy-agent/work-contracts';

const StepDataSchema = z.record(z.string(), z.unknown());

export function stepTools(host: WorkStepHost): ToolSet {
    return {
        work_step_list: tool({
            description:
                '**何时用**：看某个 Work 的动态步骤（work_steps：do|wait + type/data + after + dueAt + rev + status）。' +
                '**效果**：返回 { steps }（当前状态投影；历史在 work_events，可用 works.events 查）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填）'),
            }),
            execute: async ({ workId }) => {
                const targetWork = await host.workIdOf(workId);
                return { steps: await host.store.listWorkSteps(targetWork) };
            },
        }),

        work_step_add: tool({
            description:
                '**何时用**：要给一个 Work 加一条「还必须发生的事」——本地动作/闸门（do）或等回执（wait）。' +
                '**效果**：严格校验 type+data（未知键即错）；新建 open / rev=1，写 step.created 事件。' +
                'id 用可读 slug（review / debate-r2）；after 是前置 step id 数组（全部 done/cancelled 才可做）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('可读 slug（Work 内唯一，<=64 字：review / debate-r2）'),
                title: z.string().min(1).describe('人话：做什么 / 等什么'),
                type: z.enum(['do', 'wait']).describe('类型：do=本地动作/闸门；wait=等回执'),
                data: StepDataSchema.optional().describe(
                    'type 私有字段：do{verify?,acceptBy?:auto|human} / wait{to, expect?, retry?:{attempts,max,nextAt?}}',
                ),
                after: z.array(z.string().min(1)).optional().describe('前置 step id 数组（必须已存在；成环拒）'),
                dueAt: z
                    .number()
                    .int()
                    .nullable()
                    .optional()
                    .describe('截止时刻（毫秒；null=无期限）。open 超 dueAt 会被扫描器 escalate'),
            }),
            execute: async ({ workId, id, title, type, data, after, dueAt }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.addWorkStep({
                    workId: targetWork,
                    id,
                    title,
                    type,
                    ...(data === undefined ? {} : { data }),
                    ...(after === undefined ? {} : { after }),
                    ...(dueAt === undefined ? {} : { dueAt }),
                });
            },
        }),

        work_step_update: tool({
            description:
                '**何时用**：改一条步骤的 title / data / after / dueAt（语义变更）。' +
                '**效果**：rev++（新 request_id）；原来 waiting 退回 open、重试归零；旧 rev 回执作 stale。' +
                '传相同值不会误伤（直接返回原值）；after 成环会被拒。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('step id'),
                title: z.string().min(1).optional(),
                data: StepDataSchema.optional(),
                after: z.array(z.string().min(1)).optional(),
                dueAt: z.number().int().nullable().optional(),
            }),
            execute: async ({ workId, id, title, data, after, dueAt }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.updateWorkStep({
                    workId: targetWork,
                    id,
                    ...(title === undefined ? {} : { title }),
                    ...(data === undefined ? {} : { data }),
                    ...(after === undefined ? {} : { after }),
                    ...(dueAt === undefined ? {} : { dueAt }),
                });
            },
        }),

        work_step_notify: tool({
            description:
                '**何时用**：记录对一条 wait 步骤的一次通知——首次发出 sent / 到期催办 nudge / 升级 escalate。' +
                '**效果**：步骤置 waiting（sent/nudge 递增 attempts；nextAt 为下次催办时刻；escalate 清 nextAt），写 step.notified 事件。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('step id（须是 wait 类型）'),
                reason: z.enum(['sent', 'nudge', 'escalate']),
                nextAt: z.number().int().nullable().optional().describe('下次催办时刻（sent/nudge 用；escalate 忽略）'),
                note: z.string().optional().describe('备注（如消息 id / 目标）'),
            }),
            execute: async ({ workId, id, reason, nextAt, note }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.notifyWorkStep({
                    workId: targetWork,
                    id,
                    reason,
                    actor: host.botId,
                    ...(nextAt === undefined ? {} : { nextAt }),
                    ...(note === undefined ? {} : { note }),
                });
            },
        }),

        work_step_receipt: tool({
            description:
                '**何时用**：收到（或试图记录）一条 wait 步骤的回执。' +
                '**效果**：requestId 缺省 = 当前 `<workId>:<id>@r<rev>`（回执必须对得上当前 rev 才 accepted → 步骤→done）；' +
                '对不上只记 stale step.receipt 不改状态。同 requestId 重投幂等。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('step id'),
                requestId: z.string().min(1).optional().describe('回执带的 request_id（缺省 = 当前 rev 派生的那个）'),
                replyTo: z.string().min(1).optional().describe('回执回复的是哪条消息 id'),
                artifactVersion: z.number().int().optional().describe('复核的产物版本'),
                note: z.string().optional(),
            }),
            execute: async ({ workId, id, requestId, replyTo, artifactVersion, note }) => {
                const targetWork = await host.workIdOf(workId);
                const steps = await host.store.listWorkSteps(targetWork);
                const step = steps.find((s) => s.id === id);
                if (step === undefined) throw new Error(`step 不存在：${targetWork}/${id}`);
                return await host.store.recordWorkStepReceipt({
                    workId: targetWork,
                    id,
                    requestId: requestId ?? host.requestIdOf(step),
                    actor: host.botId,
                    ...(replyTo === undefined ? {} : { replyTo }),
                    ...(artifactVersion === undefined ? {} : { artifactVersion }),
                    ...(note === undefined ? {} : { note }),
                });
            },
        }),

        work_step_complete: tool({
            description:
                '**何时用**：一条 do 步骤（或人工裁决的 step）做完了。**效果**：open/waiting → done，写 step.done 事件；' +
                'after 前置未满足（不全 done/cancelled）会被拒。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('step id'),
                evidence: z.string().optional().describe('证据（如 exit=0 / commit / PR URL）'),
            }),
            execute: async ({ workId, id, evidence }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.completeWorkStep({
                    workId: targetWork,
                    id,
                    actor: host.botId,
                    ...(evidence === undefined ? {} : { evidence }),
                });
            },
        }),

        work_step_cancel: tool({
            description:
                '**何时用**：取消一条步骤（需求变了 / 不需要了）。**效果**：软取消（status=cancelled，行留事件留痕）；done 不能取消。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                id: z.string().min(1).describe('step id'),
                reason: z.string().optional().describe('取消原因'),
            }),
            execute: async ({ workId, id, reason }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.cancelWorkStep({
                    workId: targetWork,
                    id,
                    actor: host.botId,
                    ...(reason === undefined ? {} : { reason }),
                });
            },
        }),
    };
}
