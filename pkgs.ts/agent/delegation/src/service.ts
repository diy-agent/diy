// service.ts —— 上层委派服务：幂等 delegate（唯一键 (parentTaskId, requestId)）+ 父子绑定 +
// 结算/回执（最小可审回执，**不动父需求状态**）+ 启动重放（D2/D5）。
//
// 边界：这里全是业务词（任务 / 批 / 需求 / 回执）；下层 subagent 只认 contracts 端口。
import type { SubagentEvent, SubagentOutcome, SubagentRuntime } from '@diy-agent/subagent-contracts';

import { createDelegationInbox, type DelegationInbox } from './inbox.js';
import {
    createDelegationSnapshot,
    type DelegationEventRow,
    type DelegationRow,
    type DelegationSnapshot,
    type DelegationStatus,
    type DelegationStorePort,
} from './store.js';

export interface DelegationServiceDeps {
    subagent: SubagentRuntime;
    store: DelegationStorePort;
    /** 同步读快照（缺省新建一份；组合根可传进来给上下文贡献者共用） */
    snapshot?: DelegationSnapshot;
    inbox?: DelegationInbox;
    now?: () => number;
    newDelegationId?: () => string;
    /** 给父房间的通知（组合根注入：复用 postMessage / sendAsBot）；缺省不通知 */
    notifyParent?: (input: {
        delegation: DelegationRow;
        event: DelegationEventRow;
        text: string;
    }) => void | Promise<void>;
}

export interface DelegateInput {
    parentTaskId: string;
    parentBatchId?: string;
    parentRequirementId?: string;
    requestId: string;
    title: string;
    /** 首条任务说明（会作为父→子的第一条消息投递） */
    prompt: string;
    requirements: readonly string[];
    batchTitle?: string;
    plan?: string;
    label?: string;
    name?: string;
    /** 子自动开工（设子房间 loop 模式 + 投首条消息）；缺省 true */
    autoStart?: boolean;
    meta?: Readonly<Record<string, unknown>>;
}

export interface DelegateResult {
    delegation: DelegationRow;
    childTaskId: string | null;
    childBatchId: string | null;
    messageId: string | null;
    /** false = 幂等命中（同一个 requestId 已经委派过，不会再建第二个子） */
    created: boolean;
}

export interface DelegationService {
    delegate(input: DelegateInput): Promise<DelegateResult>;
    /** 由适配器在子结算时调（subagent.settle）；没有 subagent 记录时直接落库 */
    settle(input: { childTaskId: string; outcome: SubagentOutcome }): Promise<DelegationRow | undefined>;
    /** loop 退出信号（adapter 判定为一次 attempt 的结算）：只在有在办委派时生效 */
    settleFromLoopEnd(input: {
        childTaskId: string;
        outcome: 'complete' | 'blocked' | 'handoff' | 'exited';
        reason?: string;
    }): Promise<DelegationRow | undefined>;
    /** 下层生命周期事件（policy.onEvent 转发进来）：settled → 回执；子→父消息 → 请审回执 */
    onEvent(event: SubagentEvent): Promise<void>;
    /** 子向父请审（post_message 走父别名时由组合根调用）→ 写 review-request 回执 */
    recordReviewRequest(input: {
        fromTaskId: string;
        toTaskId: string;
        messageId: string;
        replyTo?: string;
        artifactVersion?: number;
    }): Promise<DelegationEventRow | undefined>;
    list(input?: { parentTaskId?: string; childTaskId?: string }): DelegationRow[];
    inbox(input: { parentTaskId: string; sinceSeq?: number; limit?: number }): Promise<DelegationEventRow[]>;
    waitInbox(input: {
        parentTaskId: string;
        sinceSeq?: number;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<{ timedOut: boolean; events: DelegationEventRow[]; nextSeq: number }>;
    /** 启动重放：从库里读回全部委派进快照；把在办的子记录装回 subagent（D5 adopt） */
    replayOpen(): Promise<DelegationRow[]>;
    /** 仅读库刷新快照（测试 / 冷启动） */
    hydrate(): Promise<void>;
    of(id: string): DelegationRow | undefined;
}

const detailOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createDelegationService(deps: DelegationServiceDeps): DelegationService {
    const now = deps.now ?? ((): number => Date.now());
    const snapshot = deps.snapshot ?? createDelegationSnapshot();
    const inbox =
        deps.inbox ??
        createDelegationInbox({
            store: deps.store,
            now,
        });
    let seq = 0;
    const newDelegationId = (): string => {
        seq += 1;
        return `dlg-${now().toString(36)}-${String(seq)}`;
    };

    const latestOfChild = async (childTaskId: string): Promise<DelegationRow | undefined> => {
        const hit = snapshot.byChild(childTaskId);
        if (hit !== undefined) return hit;
        const rows = (await deps.store.listDelegations({ childTaskId }))
            .slice()
            .sort((a, b) => a.createdAt - b.createdAt || a.attempt - b.attempt);
        const row = rows.at(-1);
        if (row !== undefined) snapshot.upsert(row);
        return row;
    };

    const applySettled = async (
        row: DelegationRow,
        status: Extract<DelegationStatus, 'settled' | 'failed' | 'stopped'>,
        summary: string | null,
        outcomeStatus?: SubagentOutcome['status'],
    ): Promise<DelegationRow> => {
        const updated = await deps.store.updateDelegation(row.id, { status, summary }, row.revision);
        const next = updated ?? (await deps.store.delegationOf(row.id)) ?? { ...row, status, summary };
        snapshot.upsert(next);
        const eventId = `settle:${next.id}:${String(next.attempt)}:${status}`;
        const { event, created } = await inbox.receipt({
            delegation: next,
            kind: status,
            eventId,
            data: {
                status,
                summary,
                ...(outcomeStatus === undefined ? {} : { outcome: outcomeStatus }),
            },
        });
        if (created && deps.notifyParent !== undefined) {
            const text =
                `【委派回执】子任务 ${next.childTaskId ?? '(未建)'}（委派 ${next.id}，第 ${String(next.attempt)} 次尝试）已结算：${status}` +
                `${summary === null || summary === '' ? '' : ` —— ${summary}`}。` +
                '请父复核（不会自动改父需求状态）。';
            try {
                await deps.notifyParent({ delegation: next, event, text });
            } catch {
                /* 通知失败不改委派状态；回执已落库，父可用 delegation.inbox 读到 */
            }
        }
        return next;
    };

    const service: DelegationService = {
        hydrate: async () => {
            snapshot.replace(await deps.store.listDelegations());
        },

        delegate: async (input: DelegateInput): Promise<DelegateResult> => {
            const existing = await deps.store.delegationByRequest(input.parentTaskId, input.requestId);
            if (
                existing !== undefined &&
                existing.status !== 'creating' &&
                existing.status !== 'failed'
            ) {
                snapshot.upsert(existing);
                return {
                    delegation: existing,
                    childTaskId: existing.childTaskId,
                    childBatchId: existing.childBatchId,
                    messageId: null,
                    created: false,
                };
            }
            let row: DelegationRow;
            if (existing !== undefined) {
                // 上次尝试失败：attempt+1 回到 creating（行不前移，幂等键不变）
                const retried = await deps.store.updateDelegation(
                    existing.id,
                    { status: 'creating', summary: null, childTaskId: null, childBatchId: null, attemptDelta: 1 },
                    existing.revision,
                );
                if (retried === undefined) {
                    const latest = (await deps.store.delegationOf(existing.id)) ?? existing;
                    snapshot.upsert(latest);
                    return {
                        delegation: latest,
                        childTaskId: latest.childTaskId,
                        childBatchId: latest.childBatchId,
                        messageId: null,
                        created: false,
                    };
                }
                row = retried;
            } else {
                const inserted = await deps.store.insertDelegation({
                    id: newDelegationId(),
                    parentTaskId: input.parentTaskId,
                    parentBatchId: input.parentBatchId ?? null,
                    parentRequirementId: input.parentRequirementId ?? null,
                    requestId: input.requestId,
                    attempt: 1,
                    createdAt: now(),
                });
                if (!inserted.created) {
                    snapshot.upsert(inserted.row);
                    return {
                        delegation: inserted.row,
                        childTaskId: inserted.row.childTaskId,
                        childBatchId: inserted.row.childBatchId,
                        messageId: null,
                        created: false,
                    };
                }
                row = inserted.row;
            }
            snapshot.upsert(row);

            if (deps.subagent.get(input.parentTaskId) === undefined) {
                deps.subagent.registerRoot({ id: input.parentTaskId, name: input.parentTaskId });
            }
            const meta: Record<string, unknown> = {
                ...(input.meta ?? {}),
                delegationId: row.id,
                requestId: input.requestId,
                parentTaskId: input.parentTaskId,
                parentBatchId: input.parentBatchId ?? null,
                parentRequirementId: input.parentRequirementId ?? null,
                title: input.title,
                requirements: [...input.requirements],
                ...(input.batchTitle === undefined ? {} : { batchTitle: input.batchTitle }),
                ...(input.plan === undefined ? {} : { plan: input.plan }),
                autoStart: input.autoStart !== false,
            };
            let started;
            try {
                started = await deps.subagent.start({
                    parentId: input.parentTaskId,
                    prompt: input.prompt,
                    label: input.label ?? input.title,
                    name: input.name ?? input.title,
                    meta,
                });
            } catch (cause) {
                const failed = await deps.store.updateDelegation(
                    row.id,
                    { status: 'failed', summary: detailOf(cause) },
                    row.revision,
                );
                if (failed !== undefined) snapshot.upsert(failed);
                throw cause;
            }
            let current = (await deps.store.delegationOf(row.id)) ?? row;
            if (current.childTaskId === null) {
                // 适配器没回写：服务兜底补 childTaskId + active
                const patched = await deps.store.updateDelegation(
                    row.id,
                    { childTaskId: started.childId, status: 'active' },
                    current.revision,
                );
                current = patched ?? current;
            }
            snapshot.upsert(current);
            return {
                delegation: current,
                childTaskId: current.childTaskId ?? started.childId,
                childBatchId: current.childBatchId,
                messageId: started.messageId,
                created: true,
            };
        },

        settle: async ({ childTaskId, outcome }): Promise<DelegationRow | undefined> => {
            const row = await latestOfChild(childTaskId);
            if (row === undefined) return undefined;
            const record = deps.subagent.get(childTaskId);
            if (record !== undefined) {
                await deps.subagent.settle({ id: childTaskId, outcome });
                const updated = (await deps.store.delegationOf(row.id)) ?? undefined;
                if (updated !== undefined) snapshot.upsert(updated);
                return updated ?? snapshot.byChild(childTaskId);
            }
            const status: Extract<DelegationStatus, 'settled' | 'failed' | 'stopped'> =
                outcome.status === 'completed' ? 'settled' : outcome.status === 'failed' ? 'failed' : 'stopped';
            return await applySettled(row, status, outcome.summary ?? null, outcome.status);
        },

        settleFromLoopEnd: async ({ childTaskId, outcome, reason }): Promise<DelegationRow | undefined> => {
            const row = snapshot.byChild(childTaskId) ?? (await latestOfChild(childTaskId));
            if (row === undefined || row.status !== 'active') return undefined;
            const status = outcome === 'complete' ? 'completed' : 'aborted';
            return await service.settle({
                childTaskId,
                outcome: { status, ...(reason === undefined ? {} : { summary: reason }) },
            });
        },

        onEvent: async (event: SubagentEvent): Promise<void> => {
            if (event.kind === 'message' && event.message !== undefined) {
                const message = event.message;
                const row = await latestOfChild(message.fromId);
                if (row === undefined || row.parentTaskId !== message.toId) return;
                const version = message.meta?.['artifactVersion'];
                await inbox.receipt({
                    delegation: row,
                    kind: 'review-request',
                    replyTo: message.replyTo ?? message.id,
                    artifactVersion: typeof version === 'number' ? version : null,
                    eventId: `review:${row.id}:${message.id}`,
                    data: { messageId: message.id },
                });
                return;
            }
            if (event.kind === 'settled' || event.kind === 'failed' || event.kind === 'stopped') {
                const row = await latestOfChild(event.id);
                if (row === undefined) return;
                const status: Extract<DelegationStatus, 'settled' | 'failed' | 'stopped'> =
                    event.kind === 'settled' ? 'settled' : event.kind === 'failed' ? 'failed' : 'stopped';
                await applySettled(
                    row,
                    status,
                    event.outcome?.summary ?? event.reason ?? null,
                    event.outcome?.status,
                );
            }
        },

        recordReviewRequest: async (input) => {
            const row = await latestOfChild(input.fromTaskId);
            if (row === undefined || row.parentTaskId !== input.toTaskId) return undefined;
            const { event } = await inbox.receipt({
                delegation: row,
                kind: 'review-request',
                replyTo: input.replyTo ?? input.messageId,
                artifactVersion: input.artifactVersion ?? null,
                eventId: `review:${row.id}:${input.messageId}`,
                data: { messageId: input.messageId },
            });
            return event;
        },

        list: (input) =>
            snapshot
                .rows()
                .filter((row) => {
                    if (input?.parentTaskId !== undefined && row.parentTaskId !== input.parentTaskId) return false;
                    if (input?.childTaskId !== undefined && row.childTaskId !== input.childTaskId) return false;
                    return true;
                })
                .slice()
                .sort((a, b) => a.createdAt - b.createdAt),

        inbox: (input) =>
            inbox.list({
                parentTaskId: input.parentTaskId,
                ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
            }),

        waitInbox: (input) =>
            inbox.wait({
                parentTaskId: input.parentTaskId,
                ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                ...(input.signal === undefined ? {} : { signal: input.signal }),
            }),

        replayOpen: async (): Promise<DelegationRow[]> => {
            await service.hydrate();
            const open = snapshot
                .rows()
                .filter((row) => row.status === 'active' && row.childTaskId !== null)
                .slice()
                .sort((a, b) => a.createdAt - b.createdAt);
            for (const row of open) {
                const childId = row.childTaskId as string;
                if (deps.subagent.get(row.parentTaskId) === undefined) {
                    deps.subagent.registerRoot({ id: row.parentTaskId, name: row.parentTaskId });
                }
                if (deps.subagent.get(childId) === undefined) {
                    const parent = deps.subagent.get(row.parentTaskId);
                    deps.subagent.adopt({
                        id: childId,
                        parentId: row.parentTaskId,
                        rootId: parent?.rootId ?? row.parentTaskId,
                        name: childId,
                        label: row.id,
                        state: 'running',
                        meta: {
                            delegationId: row.id,
                            requestId: row.requestId,
                            parentTaskId: row.parentTaskId,
                            attempt: row.attempt,
                        },
                        createdAt: row.createdAt,
                    });
                }
            }
            return open;
        },

        of: (id) => snapshot.rows().find((row) => row.id === id),
    };

    return service;
}
