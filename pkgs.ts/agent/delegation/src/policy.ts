// policy.ts —— 上层委派策略（SubagentPolicyPort 的业务实现）：
// 开工前校「父任务能不能接活 / 树深」，发消息前校「只在父子链内通信」。
//
// 下层（@diy-agent/subagent）完全不认识任务 / 委派 —— 这些判断都通过端口注入。
import type { AllowDecision, SubagentPolicyPort, SubagentRecord } from '@diy-agent/subagent-contracts';

import type { DelegationStorePort, MaybePromise } from './store.js';

export interface DelegationPolicyDeps {
    store: DelegationStorePort;
    /** 任务在委派树里的祖先深度（根 = 0；组合根按 work_links delegates 现算） */
    depthOf?: (taskId: string) => MaybePromise<number>;
    /** 任务是否已关闭（关闭的任务不能接活 / 派活） */
    isClosed?: (taskId: string) => MaybePromise<boolean>;
    /** 最大树深（默认 1：父可派子，子不能再派孙） */
    maxDepth?: number;
}

/** 某任务的直接父（按委派记录；没有 = undefined） */
async function parentOfTask(store: DelegationStorePort, taskId: string): Promise<string | undefined> {
    const rows = await store.listDelegations({ childTaskId: taskId });
    const latest = [...rows].sort((a, b) => a.createdAt - b.createdAt || a.attempt - b.attempt).at(-1);
    return latest?.parentTaskId;
}

/** 沿委派记录向上找祖先（含自己）；带 seen 防环 */
async function lineageOf(
    store: DelegationStorePort,
    taskId: string,
): Promise<{ ancestors: Set<string>; chain: string[] }> {
    const ancestors = new Set<string>([taskId]);
    const chain = [taskId];
    let current = taskId;
    for (;;) {
        const parent = await parentOfTask(store, current);
        if (parent === undefined || ancestors.has(parent)) break;
        ancestors.add(parent);
        chain.push(parent);
        current = parent;
    }
    return { ancestors, chain };
}

export function createDelegationPolicy(deps: DelegationPolicyDeps): SubagentPolicyPort {
    const maxDepth = deps.maxDepth ?? 1;
    return {
        allowStart: async (
            request,
            ctx: { parent: SubagentRecord },
        ): Promise<AllowDecision> => {
            const parentId = ctx.parent.id;
            if (deps.isClosed !== undefined && (await deps.isClosed(parentId))) {
                return { allow: false, reason: `父任务已关闭，不能再派活：${parentId}` };
            }
            if (deps.depthOf !== undefined) {
                const depth = (await deps.depthOf(parentId)) + 1;
                if (depth > maxDepth) {
                    return {
                        allow: false,
                        reason: `委派树深超过上限（maxDepth=${String(maxDepth)}）：父任务 ${parentId} 深度 ${String(depth - 1)}`,
                    };
                }
            }
            const meta = request.meta;
            if (meta !== undefined && typeof meta['requestId'] !== 'string') {
                return { allow: false, reason: '委派缺少幂等键 requestId' };
            }
            return { allow: true };
        },

        allowSend: async (request, ctx: { from: SubagentRecord; to: SubagentRecord }): Promise<AllowDecision> => {
            if (ctx.from.id === ctx.to.id) {
                return { allow: false, reason: '不能给自己发消息' };
            }
            const fromLine = await lineageOf(deps.store, ctx.from.id);
            if (fromLine.ancestors.has(ctx.to.id)) return { allow: true };
            const toLine = await lineageOf(deps.store, ctx.to.id);
            if (toLine.ancestors.has(ctx.from.id)) return { allow: true };
            return {
                allow: false,
                reason: `委派权限：只能在父子链内通信（${ctx.from.id} → ${ctx.to.id} 不在同一父子链）`,
            };
        },
    };
}
