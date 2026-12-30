// context.ts —— 委派的「父子身份」：上下文贡献（vars.task.parent / children）+ 目标别名解析（to: parent / child）。
//
// 读的是委派快照（同步）：上下文 provider / 目标解析都是同步端口，必须当场答。
// 委派行上的 parentWorkId / childWorkId 是按 lease 关联投影出来的（不落 work_delegations 列）。
import type { SubagentContextPort, SubagentRecord, SubagentTargetResolver } from '@diy-agent/subagent-contracts';

import type { DelegationRow } from './store.js';

/** 同步读源（委派快照实现；测试可给静态数据） */
export interface DelegationContextSource {
    byChild(childWorkId: string): DelegationRow | undefined;
    childrenOf(parentWorkId: string): DelegationRow[];
}

export interface DelegationContext {
    /** 下层端口：子 agent 要透传给上下文的不透明附加值 */
    contextPort: SubagentContextPort;
    /** 下层端口：把别名（parent / child）解析成真实 id */
    resolver: SubagentTargetResolver;
    /** 组合根注入 `vars.task` 的扩展字段（parent / parentWorkItem / children） */
    taskExtensions: (workId: string) => Record<string, unknown> | undefined;
    /** 组合根用的同步别名解析（post_message 宿主）：from 是任务 id */
    resolveTargetOf: (fromWorkId: string, to: string) => string | undefined;
}

function childrenSummary(source: DelegationContextSource, parentWorkId: string): Record<string, unknown>[] | undefined {
    const rows = source.childrenOf(parentWorkId).filter((row) => row.childWorkId !== null);
    if (rows.length === 0) return undefined;
    return rows.map((row) => ({
        workId: row.childWorkId,
        workItemId: row.parentWorkItemId,
        reviewState: row.reviewState,
        attempt: row.attempt,
    }));
}

export function createDelegationContext(source: DelegationContextSource): DelegationContext {
    const resolveTargetOf = (fromWorkId: string, to: string): string | undefined => {
        if (to === 'parent') {
            return source.byChild(fromWorkId)?.parentWorkId;
        }
        // `child` 仅在只有一个直接子时无歧义；多个子请用 id
        if (to === 'child') {
            const children = source.childrenOf(fromWorkId).filter((row) => row.childWorkId !== null);
            return children.length === 1 ? (children[0]?.childWorkId ?? undefined) : undefined;
        }
        return undefined;
    };

    const contextPort: SubagentContextPort = {
        contribute: (input: { child: SubagentRecord; parent: SubagentRecord | null }) => {
            const row = source.byChild(input.child.id);
            if (row === undefined) return undefined;
            const out: Record<string, unknown> = {
                delegationId: row.id,
                parent: row.parentWorkId,
                attempt: row.attempt,
                reviewState: row.reviewState,
            };
            if (row.parentWorkItemId !== null) out['parentWorkItem'] = row.parentWorkItemId;
            const children = childrenSummary(source, row.childWorkId ?? input.child.id);
            if (children !== undefined && row.childWorkId !== null) out['children'] = children;
            return out;
        },
    };

    const resolver: SubagentTargetResolver = {
        resolveTarget: (input: { from: SubagentRecord; to: string }) => resolveTargetOf(input.from.id, input.to),
    };

    const taskExtensions = (workId: string): Record<string, unknown> | undefined => {
        const row = source.byChild(workId);
        const children = childrenSummary(source, workId);
        if (row === undefined && children === undefined) return undefined;
        const out: Record<string, unknown> = {};
        if (row !== undefined) {
            // `parent` 保持字符串（老读法兼容）—— 结构化信息另放 parentWorkItem / delegationId
            out['parent'] = row.parentWorkId;
            out['delegationId'] = row.id;
            out['attempt'] = row.attempt;
            out['reviewState'] = row.reviewState;
            if (row.parentWorkItemId !== null) out['parentWorkItem'] = row.parentWorkItemId;
        }
        if (children !== undefined) out['children'] = children;
        return out;
    };

    return { contextPort, resolver, taskExtensions, resolveTargetOf };
}
