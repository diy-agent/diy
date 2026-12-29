// subagent-adapter.ts —— 组合根适配：把 @diy-agent/subagent 的宿主端口接到 diy 的
// 「任务 = 房间 = bot」实现上（建 worker 租约 / 投消息 / 停子）。
//
// 这里只做翻译（SubagentStartRequest → 建 worker 会话），不含业务判断：
// 策略（allowStart / allowSend）在 @diy-agent/delegation；房间与 BotRuntime 细节留在 app.ts
// 注入的回调里（本文件不 import app.ts，避免互相纠缠）。
//
// 2026-12-25 用户裁：子任务默认无批无流（不建派活批 / 子WorkItem / 不继承父 flow）；Loop 停用——
// 「子自动开工」不再切 loop 模式，autoStart 只投首条消息（普通轮）。
import type { SubagentAdapter, SubagentStartRequest } from '@diy-agent/subagent-contracts';

/** 上层委派随 meta 透传给适配器的创建信息（meta 是下层不解释的不透明字段） */
export interface ChildSpawnInput {
    delegationId: string;
    parentTaskId: string;
    requestId: string;
    title: string;
    parentBatchId?: string | null;
    parentWorkItemId?: string | null;
}

export interface SubagentAdapterDeps {
    /**
     * 建子（批 11 / u42 PR-B：新委派 = acquire worker 租约 —— 建 worker bot + Session，不建子 task 账本）；
     * 失败自己收口（不留孤儿）。`leaseId` 回写委派行（work_delegations.lease_id）。
     */
    spawnChild(input: ChildSpawnInput): Promise<{
        childTaskId: string;
        childBatchId: string | null;
        leaseId?: string | null;
    }>;
    /** 投一条消息（首条任务说明也走这里）；失败回 ok:false + 人话 */
    deliverMessage(input: {
        fromTaskId: string;
        toTaskId: string;
        text: string;
        first: boolean;
    }): Promise<{ ok: true; messageId: string } | { ok: false; error: string }>;
    /**
     * 子自动开工（2026-12-25 Loop 停用后：只投首条消息，不再切 loop 模式）。
     * armChild 已删（恢复 loop 时加回）。
     */
    /** spawn 成功后回写委派记录（childTaskId / childBatchId / leaseId / active；子默认无批 childBatchId 为 null） */
    attachChild(input: {
        delegationId: string;
        childTaskId: string;
        childBatchId: string | null;
        leaseId?: string | null;
    }): Promise<void>;
    stopChild?(input: { taskId: string; reason?: string }): Promise<void>;
    /** spawn 失败后的补偿（删刚建的子任务，防孤儿） */
    cleanupChild?(input: { childTaskId: string }): Promise<void>;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export function createSubagentAdapter(deps: SubagentAdapterDeps): SubagentAdapter {
    /** 本次 spawn 出来的子 → 首投要用的信息（重启重放不重投，所以不必持久化） */
    const pending = new Map<string, { delegationId: string; autoStart: boolean }>();

    const spawn = async ({ request }: { request: SubagentStartRequest }): Promise<{ id: string; name?: string }> => {
        const meta = request.meta ?? {};
        const delegationId = str(meta['delegationId']);
        const parentTaskId = str(meta['parentTaskId']);
        const requestId = str(meta['requestId']);
        const title = str(meta['title']) || request.name || request.label || '委派子任务';
        if (delegationId === '' || parentTaskId === '' || requestId === '') {
            throw new Error('委派适配器缺少 meta（delegationId / parentTaskId / requestId）', {
                cause: { code: 'delegation/adapter-meta-missing' },
            });
        }
        const parentBatchId = meta['parentBatchId'];
        const parentWorkItemId = meta['parentWorkItemId'];
        let spawned: { childTaskId: string; childBatchId: string | null; leaseId?: string | null };
        try {
            spawned = await deps.spawnChild({
                delegationId,
                parentTaskId,
                requestId,
                title,
                parentBatchId: typeof parentBatchId === 'string' ? parentBatchId : null,
                parentWorkItemId: typeof parentWorkItemId === 'string' ? parentWorkItemId : null,
            });
        } catch (error) {
            throw error instanceof Error ? error : new Error(String(error));
        }
        pending.set(spawned.childTaskId, {
            delegationId,
            autoStart: meta['autoStart'] !== false,
        });
        await deps.attachChild({
            delegationId,
            childTaskId: spawned.childTaskId,
            childBatchId: spawned.childBatchId,
            ...(spawned.leaseId === undefined ? {} : { leaseId: spawned.leaseId }),
        });
        return {
            id: spawned.childTaskId,
            ...(request.name === undefined ? {} : { name: request.name }),
        };
    };

    const deliver = async ({
        message,
        first,
    }: {
        message: import('@diy-agent/subagent-contracts').SubagentMessage;
        first: boolean;
    }): Promise<void> => {
        const info = pending.get(message.toId);
        if (first && info !== undefined) {
            // 兼容旧 tasks.spawn：autoStart=false 只建不叫醒（不投首条消息）
            // 2026-12-25 Loop 停用：autoStart=true 也只是投首条消息（普通轮），不再切 loop 模式
            if (!info.autoStart) return;
        }
        const sent = await deps.deliverMessage({
            fromTaskId: message.fromId,
            toTaskId: message.toId,
            text: message.text,
            first,
        });
        if (!sent.ok) throw new Error(sent.error, { cause: { code: 'delegation/deliver-failed' } });
    };

    return {
        spawn,
        deliver,
        stop: async ({ id, reason }) => {
            if (deps.stopChild !== undefined) {
                await deps.stopChild({ taskId: id, ...(reason === undefined ? {} : { reason }) });
            }
        },
    };
}
