// workerLeases.ts —— worker 租约的 agent 工具（批 11 / u42）。
//
// 工具与 RPC `workerLeases.*` 同一套语义（设计 docs/plans/2026-12-27-worker-lease.md §5）：
//   · owner bot：acquire（派活）/ revoke / list / release（代收）
//   · worker：heartbeat / release / write（写 deliverable / receipt，必须带 fencing token）
//   · `worker_lease_write` 的 workId：任务房宿主给了 workId；worker 的 Session 房没有 Work ——
//     从自己名下的租约反查（租约上记着 work_id）。
//
// 权限 / 持有者 / token 校验都在 store（leases.ts），工具层只做参数与「我是谁」的绑定。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkerLeaseHost } from '@diy-agent/work-contracts';

/** 从租约里反查 workId（worker Session 房没有 host.workId 时用）；整 Work 租约（workitemId=null）也覆盖任意 WorkItem */
async function resolveWorkId(host: WorkerLeaseHost, workitemId: string): Promise<string> {
    if (host.workId !== undefined && host.workId !== '') return host.workId;
    const leases = await host.store.listWorkerLeases({ workerBotId: host.botId });
    const active = leases.filter((item) => item.status === 'active');
    const lease =
        active.find((item) => item.workitemId === workitemId) ??
        active.find((item) => item.workitemId === null) ??
        [...leases].reverse().find((item) => item.workitemId === workitemId) ??
        leases.at(-1);
    if (lease === undefined) {
        throw new Error(`找不到 worker ${host.botId} 在 WorkItem ${workitemId} 上的租约（先 acquire）`, {
            cause: { code: 'worker-lease/no-active' },
        });
    }
    return lease.workId;
}

export function workerLeaseTools(host: WorkerLeaseHost): ToolSet {
    return {
        worker_lease_acquire: tool({
            description:
                '**何时用**：owner bot 要把某条 WorkItem - 或整个 Work - 派给一个 worker 做（建 worker bot + Session + 租约）。' +
                '**效果**：返回 lease（leaseId / workerBotId / sessionId / fencingToken / expiresAt）；' +
                'workitemId 不填 = **整 Work 租约**（worker 领整个 Work，覆盖它的全部 WorkItem）；' +
                '同 workitem / 同 Work 整-Work 已有 active 租约会被拒（先 revoke 或等过期）；worker 不能再派 worker（单级）。',
            inputSchema: z.object({
                workitemId: z.string().min(1).optional().describe('被指派的 WorkItem id（如 `u3`）；不填 = 整 Work 租约'),
                workId: z.string().min(1).optional().describe('Work（任务）id；缺省用当前房间的 Work'),
            }),
            execute: async ({ workitemId, workId }) => {
                const targetWork = workId ?? host.workId;
                if (targetWork === undefined || targetWork === '') {
                    throw new Error('worker_lease_acquire 需要 workId（当前房间没有 Work）', {
                        cause: { code: 'worker-lease/no-work' },
                    });
                }
                return await host.store.acquireWorkerLease({
                    workId: targetWork,
                    ...(workitemId === undefined ? {} : { workitemId }),
                    parentBotId: host.botId,
                });
            },
        }),

        worker_lease_heartbeat: tool({
            description:
                '**何时用**：worker 给租约续期（推 expires_at）。**参数**：leaseId + fencing token。' +
                '**效果**：返回续期后的 lease；token 不匹配 / 已过期 / 不是自己的租约 → 拒。',
            inputSchema: z.object({
                leaseId: z.string().min(1).describe('租约 id'),
                token: z.number().int().describe('fencing token（acquire 返回的那个）'),
            }),
            execute: async ({ leaseId, token }) =>
                await host.store.heartbeatWorkerLease({ leaseId, token, callerBotId: host.botId }),
        }),

        worker_lease_release: tool({
            description:
                '**何时用**：worker 干完了（或 owner 代收）→ 释放租约。**效果**：active → released + 清 assignee；' +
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
                '**何时用**：owner bot 回收一条租约（worker 卡住 / 干错了 / 要重派）。**效果**：active → revoked + 清 assignee；' +
                '同 WorkItem 可再 acquire（新 token，旧的写不进去）。worker 不能 revoke。',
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
                '**何时用**：看租约（当前房间的 / 某条 WorkItem 的 / 自己的）。**效果**：回 leases 数组（读前先懒判过期）。',
            inputSchema: z.object({
                workitemId: z.string().optional().describe('只看这条 WorkItem 的租约'),
                status: z.enum(['active', 'released', 'expired', 'revoked']).optional().describe('按状态筛'),
            }),
            execute: async ({ workitemId, status }) => {
                const filter = {
                    ...(host.workId === undefined ? { workerBotId: host.botId } : { workId: host.workId }),
                    ...(workitemId === undefined ? {} : { workitemId }),
                    ...(status === undefined ? {} : { status }),
                };
                return { leases: await host.store.listWorkerLeases(filter) };
            },
        }),

        worker_lease_write: tool({
            description:
                '**何时用**：worker 写这条 WorkItem 的 deliverable（交付正文）/ receipt（做了什么 + 证据）。' +
                '**必须带 fencing token**：只认当前 active 租约 + 持有者自己，旧 token / 被别人接管 → 拒。' +
                '（整 Work 租约覆盖该 Work 的全部 WorkItem，可以写任意一条）' +
                '**效果**：返回写后的 workitem 字段；不负责标 done（done 归 worker 的 workitem_upsert / 人验收）。',
            inputSchema: z.object({
                workitemId: z.string().min(1).describe('WorkItem id'),
                token: z.number().int().describe('fencing token（acquire 返回的那个）'),
                deliverable: z.string().optional().describe('交付正文（不给 = 不改）'),
                receipt: z.string().optional().describe('回执：做了什么 + 证据（不给 = 不改）'),
            }),
            execute: async ({ workitemId, token, deliverable, receipt }) => {
                const workId = await resolveWorkId(host, workitemId);
                return await host.store.writeWorkerOutput({
                    workId,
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
