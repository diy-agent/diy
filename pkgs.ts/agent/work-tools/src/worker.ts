// worker.ts —— Work 执行者（worker）的 agent 工具（2026-12-30 执行者建模 v3 / Work #305）。
//
// 工具收敛（定稿 ⑦）：
//   · worker 侧撤掉 work_worker_heartbeat / work_worker_release / work_worker_revoke（生命周期状态机已删）；
//   · 也撤掉 work_worker_assign（派 / 换执行者统一走 works.spawn；底层 RPC works.worker.assign 保留）；
//   · 只留 work_worker_write（交付：写 deliverable / receipt，必须带 fencing token）。
//
// 权限 / 持有者 / token 校验都在 store（work/src/worker.ts），工具层只做参数与「我是谁」的绑定。

import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

import type { WorkWorkerHost } from '@diy-agent/work-contracts';

export function workerTools(host: WorkWorkerHost): ToolSet {
    return {
        work_worker_write: tool({
            description:
                '**何时用**：worker 写某条 WorkItem 的 deliverable / receipt（必须带 fencing token，只认当前执行者）。' +
                '不负责标 done（done 走 workitem_upsert）。',
            inputSchema: z.object({
                workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
                workitemId: z.string().min(1).describe('写在哪条 WorkItem 上'),
                token: z.number().int().describe('fencing token（spawn 返回的）'),
                deliverable: z.string().optional().describe('交付正文（不给=不改）'),
                receipt: z.string().optional().describe('回执：做了什么+证据（不给=不改）'),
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
