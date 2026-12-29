// workerLeases.ts —— worker 租约的 agent 工具（批 11 / u42；u78 改 Work 级）。
//
// 工具与 RPC `workerLeases.*` 同一套语义（设计 docs/plans/2026-12-27-worker-lease.md §5）：
//   · owner bot：acquire（派活）/ revoke / list / release（代收）
//   · worker：heartbeat / release / write（写 deliverable / receipt，必须带 fencing token）
//   · u78：租约一律是 **Work 级**（没有单条 WorkItem 租约）—— 一个 Work 同时只有一张 active 租约，
//     worker 覆盖该 Work 的全部 WorkItem；`worker_lease_write` 的 workitemId 只是「写在哪条条目上」。
//   · **workId 必填**（2026-12-28）：acquire / list / write 都要调用方显式传 workId（取自 vars.works
//     条目里的 id）—— 没有「当前聚焦 Work」默认值；宿主 `workIdOf` 按下发它并校验范围。
//
// 权限 / 持有者 / token 校验都在 store（leases.ts），工具层只做参数与「我是谁」的绑定。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkerLeaseHost } from '@diy-agent/work-contracts';

export function workerLeaseTools(host: WorkerLeaseHost): ToolSet {
    return {
        worker_lease_acquire: tool({
            description:
                '**何时用**：owner bot 要把一整个 Work 派给一个 worker 做（建 worker bot + Session + Work 级租约）。' +
                '**效果**：返回 lease（leaseId / workerBotId / sessionId / fencingToken / expiresAt）；' +
                '一个 Work 同时只有一张 active 租约（已有会被拒，先 revoke 或等过期）；worker 不能再派 worker（单级）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填；取自上下文 vars.works 条目里的 id）'),
            }),
            execute: async ({ workId }) => {
                const targetWork = await host.workIdOf(workId);
                return await host.store.acquireWorkerLease({ workId: targetWork, parentBotId: host.botId });
            },
        }),

        worker_lease_heartbeat: tool({
            description:
                '**何时用**：外部 / 手工场景给 worker 租约续期（推 expires_at）。正常 worker 会话由宿主自动续租' +
                '（会话在跑时事件驱动 + 每 60s 兜底定时），不用手动调。**参数**：leaseId + fencing token。' +
                '**效果**：返回续期后的 lease；token 不匹配 / 被回收 / 被新租约接管 → 拒；expired（失联但未被接管）可续回 active。',
            inputSchema: z.object({
                leaseId: z.string().min(1).describe('租约 id'),
                token: z.number().int().describe('fencing token（acquire 返回的那个）'),
            }),
            execute: async ({ leaseId, token }) =>
                await host.store.heartbeatWorkerLease({ leaseId, token, callerBotId: host.botId }),
        }),

        worker_lease_release: tool({
            description:
                '**何时用**：worker 干完了（或 owner 代收）→ 释放租约。**效果**：active → released；' +
                'worker 释放要带 token（owner / 人可省）。',
            inputSchema: z.object({
                leaseId: z.string().min(1).describe('租约 id'),
                token: z.number().int().optional().describe('fencing token（worker 释放时必带）'),
            }),
            execute: async ({ leaseId, token }) =>
                await host.store.releaseWorkerLease({
                    leaseId,
                    ...(token === undefined ? {} : { token }),
                    callerBotId: host.botId,
                }),
        }),

        worker_lease_revoke: tool({
            description:
                '**何时用**：owner bot 回收一条租约（worker 卡住 / 干错了 / 要重派）。**效果**：active → revoked；' +
                '同 Work 可再 acquire（新 token，旧的写不进去）。worker 不能 revoke。',
            inputSchema: z.object({
                leaseId: z.string().min(1).describe('租约 id'),
                reason: z.string().optional().describe('回收原因（给人看）'),
            }),
            execute: async ({ leaseId, reason }) =>
                await host.store.revokeWorkerLease({
                    leaseId,
                    ...(reason === undefined ? {} : { reason }),
                    callerBotId: host.botId,
                }),
        }),

        worker_lease_list: tool({
            description:
                '**何时用**：看某个 Work 的租约。**效果**：回 leases 数组（读前先懒判过期）；`workId` 必填。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填；只看这个 Work 的租约）'),
                status: z.enum(['active', 'released', 'expired', 'revoked']).optional().describe('按状态筛'),
            }),
            execute: async ({ workId, status }) => {
                const targetWork = await host.workIdOf(workId);
                const filter = {
                    workId: targetWork,
                    ...(status === undefined ? {} : { status }),
                };
                return { leases: await host.store.listWorkerLeases(filter) };
            },
        }),

        worker_lease_write: tool({
            description:
                '**何时用**：worker 写某条 WorkItem 的 deliverable（交付正文）/ receipt（做了什么 + 证据）。' +
                '**必须带 fencing token**：只认该 Work 当前（最新 token）租约 + 持有者自己；被回收 / 被新租约接管 / 旧 token → 拒；' +
                'expired（失联但未被接管）仍可补写（记 warn）。' +
                '（租约是 Work 级 —— 覆盖该 Work 的全部 WorkItem，写哪条由 `workitemId` 指定）' +
                '**效果**：返回写后的 workitem 字段；不负责标 done（done 走 workitem_upsert，验收/打回归人）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work（任务）id（必填；取自上下文 vars.works 条目里的 id）'),
                workitemId: z.string().min(1).describe('写在哪条 WorkItem 上'),
                token: z.number().int().describe('fencing token（acquire 返回的那个）'),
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
