// worker.ts —— Work 执行者（worker）的 agent 工具（2026-12-30 Work #281：执行者并回 Work，1:1）。
//
// 工具与 RPC `works.worker.*` 同一套语义：
//   · owner bot：assign（派活）/ revoke / release（代收）
//   · worker：heartbeat / release / write（写 deliverable / receipt，必须带 fencing token）
//   · **workId 必填**：没有「当前聚焦 Work」默认值；宿主 `workIdOf` 按下发它并校验范围。
//   · 旧名 `worker_lease_*` / `delegation_*` 已删除（不兼容转发）。
//
// 权限 / 持有者 / token 校验都在 store（work/src/worker.ts），工具层只做参数与「我是谁」的绑定。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkWorkerHost } from '@diy-agent/work-contracts';

export function workerTools(host: WorkWorkerHost): ToolSet {
    return {
        work_worker_assign: tool({
            description:
                '**何时用**：owner bot 要把一个 Work 交给 worker 做（建 worker bot + Session，写进 Work 的执行者列；1:1）。' +
                '**效果**：返回 worker（workId / workerBotId / sessionId / fencingToken / expiresAt）；' +
                '一个 Work 同时只有一个 active 执行者（已有会被拒，先 revoke 或等过期）；worker 不能再派 worker（单级）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填；取自上下文 vars.works 条目里的 id）'),
                requestId: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('幂等键（同一个 requestId 已指派过 → 直接返回当前执行者）'),
            }),
            execute: async ({ workId, requestId }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.assignWorker({
                    workId: targetWork,
                    parentBotId: host.botId,
                    ...(requestId === undefined ? {} : { requestId }),
                });
            },
        }),

        work_worker_heartbeat: tool({
            description:
                '**何时用**：外部 / 手工场景给 worker 续期（推 expires_at）。正常 worker 会话由宿主自动续期' +
                '（会话在跑时事件驱动 + 每 60s 兜底定时），不用手动调。**效果**：返回续期后的 worker；' +
                'token 不匹配 / 被回收 / 被新执行者接管 → 拒；expired（失联但未被接管）可续回 active。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                token: z.number().int().describe('fencing token（assign 返回的那个）'),
            }),
            execute: async ({ workId, token }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.heartbeatWorker({ workId: targetWork, token, callerBotId: host.botId });
            },
        }),

        work_worker_release: tool({
            description:
                '**何时用**：worker 干完了（或 owner 代收）→ 释放执行者。**效果**：active → released；' +
                'worker 释放要带 token（owner / 人可省）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                token: z.number().int().optional().describe('fencing token（worker 释放时必带）'),
            }),
            execute: async ({ workId, token }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.releaseWorker({
                    workId: targetWork,
                    ...(token === undefined ? {} : { token }),
                    callerBotId: host.botId,
                });
            },
        }),

        work_worker_revoke: tool({
            description:
                '**何时用**：owner bot 回收当前执行者（worker 卡住 / 干错了 / 要重派）。**效果**：active → revoked；' +
                '同 Work 可再 assign（新 token，旧的写不进去）。worker 不能 revoke。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id'),
                reason: z.string().optional().describe('回收原因（给人看）'),
            }),
            execute: async ({ workId, reason }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.revokeWorker({
                    workId: targetWork,
                    ...(reason === undefined ? {} : { reason }),
                    callerBotId: host.botId,
                });
            },
        }),

        work_worker_write: tool({
            description:
                '**何时用**：worker 写某条 WorkItem 的 deliverable（交付正文）/ receipt（做了什么 + 证据）。' +
                '**必须带 fencing token**：只认该 Work 当前（最新 token）执行者 + 持有者自己；被回收 / 被新执行者接管 / 旧 token → 拒；' +
                'expired（失联但未被接管）仍可补写（记 warn）。' +
                '**效果**：返回写后的 workitem 字段；不负责标 done（done 走 workitem_upsert，验收/打回归人）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填；取自上下文 vars.works 条目里的 id）'),
                workitemId: z.string().min(1).describe('写在哪条 WorkItem 上'),
                token: z.number().int().describe('fencing token（assign 返回的那个）'),
                deliverable: z.string().optional().describe('交付正文（不给 = 不改）'),
                receipt: z.string().optional().describe('回执：做了什么 + 证据（不给 = 不改）'),
            }),
            execute: async ({ workId, workitemId, token, deliverable, receipt }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.writeWorkerOutput({
                    workId: targetWork,
                    workitemId,
                    workerBotId: host.botId,
                    fencingToken: token,
                    ...(deliverable === undefined ? {} : { deliverable }),
                    ...(receipt === undefined ? {} : { receipt }),
                });
            },
        }),
    };
}
