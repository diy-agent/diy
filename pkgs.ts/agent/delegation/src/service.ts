// service.ts —— 上层委派服务：幂等 delegate（唯一键 (parentTaskId, requestId)）+ 父子绑定 +
// 可审回执闭环（P0-4：review-request / blocked / settled / failed / stopped / merged ↔
// 父复核通过 / 打回 / 授权合入 / 回收，全部带 eventId + attempt + artifactVersion 幂等）+ 启动重放（D2/D5）。
//
// 边界：
//   · 这里全是业务词（任务 / 批 / WorkItem / 回执）；下层 subagent 只认 contracts 端口；
//   · 轻量委派（唯一途径）：不建子批 / 子WorkItem，说明走首条消息；子任务默认无流、无批（2026-12-25 用户裁）
//   · 父复核 / 回收**不写父WorkItem状态**（WorkItem done 仍由父 bot 自己 workitem_upsert）；
//   · 不新增无名自动动作：不自动 advance / skip / reject / assess / 验收（所有决策都来自显式调用）；
//   · `revision` 是委派记录并发版本（CAS），`artifactVersion` 是实际复核的产物版本（两者不混用）。
import {
    isTerminalState,
    type SubagentEvent,
    type SubagentOutcome,
    type SubagentRuntime,
} from '@diy-agent/subagent-contracts';

import { createDelegationInbox, type DelegationInbox } from './inbox.js';
import { buildDelegationPending, type DelegationPendingView } from './pending.js';
import {
    eventOf,
    latestArtifactVersionOf,
    latestReviewOf,
    reclaimText,
    reclaimedOf,
    receiptsOf,
    rejectCommandText,
    receiptTextOf,
    mergeAuthorizeText,
    shortHash,
    versionKey,
    DELEGATION_REPORT_KINDS,
    type DelegationDecisionKind,
    type DelegationReportKind,
} from './review.js';
import {
    createDelegationSnapshot,
    type DelegationEventRow,
    type DelegationPatchInput,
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
    /** 给父房间的回执通知（组合根注入：quiet 系统条目 —— 推变化、不打断父轮；缺省不通知） */
    notifyParent?: (input: {
        delegation: DelegationRow;
        event: DelegationEventRow;
        text: string;
    }) => void | Promise<void>;
    /** 给子房间的父指令通知（打回 / 授权合入 / 回收；同样 quiet 条目；缺省不通知） */
    notifyChild?: (input: {
        delegation: DelegationRow;
        event: DelegationEventRow;
        text: string;
    }) => void | Promise<void>;
    /**
     * 委派收口钩子（组合根注入；可选）：委派到达终态 / 收口时调 ——
     * `merged`（子回报合入）/ `reclaimed`（父回收）/ `settled`·`failed`·`stopped`（结算回执）。
     * 上层据此关闭子任务（收进历史）；重复调用 / 幂等由上层保证，失败不改委派状态。
     */
    onConcluded?: (input: {
        delegation: DelegationRow;
        cause: 'merged' | 'reclaimed' | 'settled' | 'failed' | 'stopped';
    }) => void | Promise<void>;
    /**
     * 委派重新激活钩子（可选）：委派被父打回（reject）回 active 时调 —— 上层据此重新打开子任务（返工）。
     */
    onReactivated?: (input: { delegation: DelegationRow }) => void | Promise<void>;
}

export interface DelegateInput {
    parentTaskId: string;
    parentBatchId?: string;
    parentWorkItemId?: string;
    requestId: string;
    title: string;
    /** 首条任务说明（会作为父→子的第一条消息投递） */
    prompt: string;
    label?: string;
    name?: string;
    /** 子自动开工（投首条消息叫醒子）；缺省 true */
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

/** 子侧主动回报（请审 / 阻塞 / 合入回执） */
export interface DelegationReportInput {
    childTaskId: string;
    kind: DelegationReportKind;
    replyTo?: string | null;
    artifactVersion?: number | null;
    /** 幂等键；缺省按 (delegation, kind, attempt, replyTo, version) 派生 → 重复回报不重复落行 */
    eventId?: string;
    data?: Record<string, unknown> | null;
    /**
     * 是否给父房间发一条 quiet 系统通知（缺省 true）。
     * 子用 post_message 回报时消息本身已投到父房间 −− 这时传 false，避免时间线上重复一条。
     */
    notifyParent?: boolean;
}

/** 父侧决策 / 指令的公共入参（actorTaskId 必须是该委派的父任务） */
export interface DelegationDecisionBaseInput {
    delegationId: string;
    actorTaskId: string;
    eventId?: string;
}

export interface DelegationApproveInput extends DelegationDecisionBaseInput {
    artifactVersion?: number | null;
    replyTo?: string | null;
    note?: string;
}

export interface DelegationRejectInput extends DelegationDecisionBaseInput {
    reason: string;
    artifactVersion?: number | null;
    replyTo?: string | null;
}

export interface DelegationAuthorizeMergeInput extends DelegationDecisionBaseInput {
    artifactVersion?: number | null;
    replyTo?: string | null;
    note?: string;
}

export interface DelegationReclaimInput extends DelegationDecisionBaseInput {
    artifactVersion?: number | null;
    replyTo?: string | null;
    note?: string;
}

export interface DelegationReportResult {
    event: DelegationEventRow;
    /** false = 幂等命中（同 eventId 已存在，不重复处理 / 通知） */
    created: boolean;
    delegation: DelegationRow;
}

export interface DelegationDecisionResult extends DelegationReportResult {}

export interface DelegationService {
    delegate(input: DelegateInput): Promise<DelegateResult>;
    /** 由适配器在子结算时调（subagent.settle）；没有 subagent 记录时直接落库 */
    settle(input: { childTaskId: string; outcome: SubagentOutcome }): Promise<DelegationRow | undefined>;
    /** 下层生命周期事件（policy.onEvent 转发进来）：settled → 回执；子→父消息 → 请审回执 */
    onEvent(event: SubagentEvent): Promise<void>;
    /** 子侧回报（review-request / blocked / merged）——幂等 eventId，通知父（不自动改父WorkItem状态） */
    report(input: DelegationReportInput): Promise<DelegationReportResult>;
    /** 子向父请审（post_message 走父别名时由组合根调用）→ 写 review-request 回执 */
    recordReviewRequest(input: {
        fromTaskId: string;
        toTaskId: string;
        messageId: string;
        replyTo?: string;
        artifactVersion?: number;
        kind?: DelegationReportKind;
        data?: Record<string, unknown>;
    }): Promise<DelegationEventRow | undefined>;
    /** 父复核通过（记一条 review-approved；不自动合入、不改父WorkItem状态、不替人验收） */
    approve(input: DelegationApproveInput): Promise<DelegationDecisionResult>;
    /** 父打回（带原因）→ 委派回到 active（子回到工作）+ 通知子 */
    reject(input: DelegationRejectInput): Promise<DelegationDecisionResult>;
    /** 父授权合入（防重：同 attempt + artifactVersion 只允许一次；重复调用幂等）+ 通知子 */
    authorizeMerge(input: DelegationAuthorizeMergeInput): Promise<DelegationDecisionResult>;
    /** 父回收（要求已有子侧回执；幂等）+ 通知子；不改父WorkItem状态 */
    reclaim(input: DelegationReclaimInput): Promise<DelegationDecisionResult>;
    list(input?: { parentTaskId?: string; childTaskId?: string }): DelegationRow[];
    inbox(input: {
        parentTaskId: string;
        delegationId?: string;
        sinceSeq?: number;
        limit?: number;
    }): Promise<DelegationEventRow[]>;
    /** 某条委派的全部事件（回执 + 指令，按 seq 正序；审计 / 子读指令用） */
    events(delegationId: string): Promise<DelegationEventRow[]>;
    /** 父任务委派待办聚合视图：一次看全（委派 + 待处理回执 + 下一步动作提示） */
    pending(input: { parentTaskId: string }): Promise<DelegationPendingView>;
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

/** 等同一条委派创建完成（并发重复派活时：等前一个建完拿同一行，不重试、不建第二个） */
const CREATION_WAIT_MS = 5_000;
const CREATION_POLL_MS = 20;
const waitForDelegationRow = async (
    store: DelegationStorePort,
    id: string,
): Promise<DelegationRow> => {
    const start = Date.now();
    let row = await store.delegationOf(id);
    while (row !== undefined && row.status === 'creating' && Date.now() - start < CREATION_WAIT_MS) {
        await new Promise<void>((resolve) => setTimeout(resolve, CREATION_POLL_MS));
        row = await store.delegationOf(id);
    }
    if (row === undefined) {
        throw new Error(`委派记录不见了：${id}`, { cause: { code: 'delegation/not-found' } });
    }
    return row;
};

const delegationError = (code: string, message: string): Error => new Error(message, { cause: { code } });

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

    const rowOf = async (delegationId: string): Promise<DelegationRow | undefined> => {
        const hit = snapshot.rows().find((row) => row.id === delegationId);
        if (hit !== undefined) return hit;
        const row = await deps.store.delegationOf(delegationId);
        if (row !== undefined) snapshot.upsert(row);
        return row;
    };

    const eventsOf = async (delegationId: string): Promise<DelegationEventRow[]> =>
        await deps.store.listDelegationEvents({ delegationId });

    /** CAS 更新（revision 冲突时重读重试；三次仍冲突返回最新行，不抛） */
    const patchRow = async (row: DelegationRow, patch: DelegationPatchInput): Promise<DelegationRow> => {
        let current = row;
        for (let i = 0; i < 3; i += 1) {
            const updated = await deps.store.updateDelegation(current.id, patch, current.revision);
            if (updated !== undefined) {
                snapshot.upsert(updated);
                return updated;
            }
            const fresh = await deps.store.delegationOf(current.id);
            if (fresh === undefined) break;
            snapshot.upsert(fresh);
            current = fresh;
        }
        return current;
    };

    const notifyOnce = async (
        to: 'parent' | 'child',
        delegation: DelegationRow,
        event: DelegationEventRow,
        text: string,
    ): Promise<void> => {
        const hook = to === 'parent' ? deps.notifyParent : deps.notifyChild;
        if (hook === undefined) return;
        try {
            await hook({ delegation, event, text });
        } catch {
            /* 通知失败不改委派状态 / 回执：事件已落库，对方可用 RPC 读到 */
        }
    };

    /** 收口钩子（失败不改委派状态：事件已落库，上层可用 RPC 读到） */
    const fireConcluded = async (
        delegation: DelegationRow,
        cause: 'merged' | 'reclaimed' | 'settled' | 'failed' | 'stopped',
    ): Promise<void> => {
        try {
            await deps.onConcluded?.({ delegation, cause });
        } catch {
            /* 钩子失败不挡收口 */
        }
    };

    /** 重新激活钩子（打回返工 → 重开子任务） */
    const fireReactivated = async (delegation: DelegationRow): Promise<void> => {
        try {
            await deps.onReactivated?.({ delegation });
        } catch {
            /* 钩子失败不挡打回 */
        }
    };

    const applySettled = async (
        row: DelegationRow,
        status: Extract<DelegationStatus, 'settled' | 'failed' | 'stopped'>,
        summary: string | null,
        outcomeStatus?: SubagentOutcome['status'],
    ): Promise<DelegationRow> => {
        const events = await eventsOf(row.id);
        const version = latestArtifactVersionOf(events);
        // 同 attempt + 同结果 + 同产物版本 → 同一个 eventId（重复结算不重复落行 / 不重复通知）
        const eventId = `settle:${row.id}:${String(row.attempt)}:${status}${version === null ? '' : `:v${String(version)}`}`;
        if (eventOf(events, eventId) !== undefined) {
            // 这个 attempt + 结果 + 版本已经落过结算回执（重复结算 / 打回后没换版本又结算）
            if (row.status === status) return row;
            // 回执不重复落 / 不重复通知；只把委派状态拨回结算态
            const patched = await patchRow(row, { status });
            await fireConcluded(patched, status);
            return patched;
        }
        const next = await patchRow(row, { status, summary });
        const { event, created } = await inbox.receipt({
            delegation: next,
            kind: status,
            artifactVersion: version,
            eventId,
            data: {
                status,
                summary,
                ...(version === null ? {} : { artifactVersion: version }),
                ...(outcomeStatus === undefined ? {} : { outcome: outcomeStatus }),
            },
        });
        if (created) await notifyOnce('parent', next, event, receiptTextOf(next, event));
        await fireConcluded(next, status);
        return next;
    };

    /** 父复核的公共前检：委派存在 + 来的是父任务 + 没被回收 */
    const requireParent = async (
        delegationId: string,
        actorTaskId: string,
    ): Promise<{ row: DelegationRow; events: DelegationEventRow[] }> => {
        const row = await rowOf(delegationId);
        if (row === undefined) throw delegationError('delegation/not-found', `委派记录不存在：${delegationId}`);
        if (row.parentTaskId !== actorTaskId) {
            throw delegationError(
                'delegation/not-parent',
                `只有父任务能复核 / 下指令（委派 ${row.id} 的父任务是 ${row.parentTaskId}，来的是 ${actorTaskId}）`,
            );
        }
        const events = await eventsOf(row.id);
        if (reclaimedOf(events, row.attempt) !== undefined) {
            throw delegationError('delegation/reclaimed', `委派 ${row.id} 已由父任务回收，不再接受新指令`);
        }
        return { row, events };
    };

    /**
     * 版本新鲜度：传了版本就必须等于最新请审版本（新提交使旧版本失效）；
     * 没传就按最新请审版本走。没有请审回执时原样返回传入值（可空）。
     */
    const resolveVersion = (
        inputVersion: number | null | undefined,
        latest: DelegationEventRow | undefined,
    ): number | null => {
        const latestVersion = latest?.artifactVersion ?? null;
        if (inputVersion === undefined || inputVersion === null) return latestVersion;
        if (latestVersion !== null && inputVersion !== latestVersion) {
            throw delegationError(
                'delegation/artifact-stale',
                `产物版本已过期：最新请审版本 ${versionKey(latestVersion)}，传的是 ${versionKey(inputVersion)}（新提交使旧版本失效）`,
            );
        }
        return inputVersion;
    };

    /** 子回执的默认 eventId（同 (delegation, kind, attempt, replyTo, version) → 幂等） */
    const reportEventId = (
        row: DelegationRow,
        kind: DelegationReportKind,
        replyTo: string | null,
        version: number | null,
    ): string => `report:${row.id}:${kind}:${String(row.attempt)}:${replyTo ?? '-'}:${versionKey(version)}`;

    const service: DelegationService = {
        hydrate: async () => {
            snapshot.replace(await deps.store.listDelegations());
        },

        delegate: async (input: DelegateInput): Promise<DelegateResult> => {
            const existing = await deps.store.delegationByRequest(input.parentTaskId, input.requestId);
            if (existing !== undefined && existing.status === 'creating') {
                // 并发重复派活（同 requestId）：前一个还在建 → 等它建完，返回同一条（created=false，不建第二个）
                const settled = await waitForDelegationRow(deps.store, existing.id);
                snapshot.upsert(settled);
                return {
                    delegation: settled,
                    childTaskId: settled.childTaskId,
                    childBatchId: settled.childBatchId,
                    messageId: null,
                    created: false,
                };
            }
            if (existing !== undefined && existing.status !== 'failed') {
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
                    const settled =
                        latest.status === 'creating'
                            ? await waitForDelegationRow(deps.store, latest.id)
                            : latest;
                    snapshot.upsert(settled);
                    return {
                        delegation: settled,
                        childTaskId: settled.childTaskId,
                        childBatchId: settled.childBatchId,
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
                    parentWorkItemId: input.parentWorkItemId ?? null,
                    requestId: input.requestId,
                    attempt: 1,
                    createdAt: now(),
                });
                if (!inserted.created) {
                    // 并发插入冲突（唯一键）：同样是「另一个请求正在建」→ 等它建完拿同一行
                    const settled =
                        inserted.row.status === 'creating'
                            ? await waitForDelegationRow(deps.store, inserted.row.id)
                            : inserted.row;
                    snapshot.upsert(settled);
                    return {
                        delegation: settled,
                        childTaskId: settled.childTaskId,
                        childBatchId: settled.childBatchId,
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
                parentWorkItemId: input.parentWorkItemId ?? null,
                title: input.title,
                // 2026-12-25 用户裁：子任务默认无批无流 —— 不再传 workItems / withBatch / plan 派活批信息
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
            if (record !== undefined && !isTerminalState(record.state)) {
                await deps.subagent.settle({ id: childTaskId, outcome });
                const updated = (await deps.store.delegationOf(row.id)) ?? undefined;
                if (updated !== undefined) snapshot.upsert(updated);
                return updated ?? snapshot.byChild(childTaskId);
            }
            // 没有下层记录，或下层记录已是终态（例如打回后回到工作、再次结算）：不再触发下层事件，
            // 直接落委派侧的结算回执（幂等 eventId；带最新 artifactVersion）
            const status: Extract<DelegationStatus, 'settled' | 'failed' | 'stopped'> =
                outcome.status === 'completed' ? 'settled' : outcome.status === 'failed' ? 'failed' : 'stopped';
            return await applySettled(row, status, outcome.summary ?? null, outcome.status);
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

        report: async (input: DelegationReportInput): Promise<DelegationReportResult> => {
            if (!(DELEGATION_REPORT_KINDS as readonly string[]).includes(input.kind)) {
                throw delegationError(
                    'delegation/bad-receipt-kind',
                    `子回执种类不支持：${String(input.kind)}（可用：${DELEGATION_REPORT_KINDS.join(' / ')}）`,
                );
            }
            const row = await latestOfChild(input.childTaskId);
            if (row === undefined) {
                throw delegationError('delegation/not-found', `不是委派子任务（或还没有委派记录）：${input.childTaskId}`);
            }
            const events = await eventsOf(row.id);
            const replyTo = input.replyTo ?? null;
            let version = input.artifactVersion ?? null;
            // 合入回执没带版本时，从 replyTo 指到的「授权合入」指令继承（回执必须带 attempt / artifactVersion）
            if (replyTo !== null) {
                const referenced = eventOf(events, replyTo);
                if (referenced !== undefined && referenced.kind === 'merge-authorized' && version === null) {
                    version = referenced.artifactVersion;
                }
            }
            if (input.kind === 'merged' && version === null) {
                throw delegationError(
                    'delegation/artifact-version-required',
                    '合入回执必须带 artifactVersion（或 replyTo 指向授权合入指令）',
                );
            }
            const eventId = input.eventId ?? reportEventId(row, input.kind, replyTo, version);
            const { event, created } = await inbox.receipt({
                delegation: row,
                kind: input.kind,
                replyTo,
                artifactVersion: version,
                eventId,
                data: {
                    ...input.data,
                    ...(version === null ? {} : { artifactVersion: version }),
                },
            });
            if (created && input.notifyParent !== false) {
                await notifyOnce('parent', row, event, receiptTextOf(row, event));
            }
            // 子回报 merged（合入完成）→ 委派收口：上层可据此关闭子任务
            if (created && input.kind === 'merged') await fireConcluded(row, 'merged');
            return { event, created, delegation: row };
        },

        recordReviewRequest: async (input) => {
            const row = await latestOfChild(input.fromTaskId);
            if (row === undefined || row.parentTaskId !== input.toTaskId) return undefined;
            const kind: DelegationReportKind = input.kind ?? 'review-request';
            const version = input.artifactVersion ?? null;
            const replyTo = input.replyTo ?? input.messageId;
            // 幂等键按消息 id（同一条消息重放不重复落行）；不通知父 —— 消息本身已投到父房间
            const { event } = await inbox.receipt({
                delegation: row,
                kind,
                replyTo,
                artifactVersion: version,
                eventId: `review:${row.id}:${input.messageId}`,
                data: {
                    messageId: input.messageId,
                    ...(kind === 'review-request' ? {} : { kind }),
                    ...input.data,
                },
            });
            return event;
        },

        approve: async (input): Promise<DelegationDecisionResult> => {
            const { row, events } = await requireParent(input.delegationId, input.actorTaskId);
            const latest = latestReviewOf(events);
            const version = resolveVersion(input.artifactVersion, latest);
            const replyTo = input.replyTo ?? latest?.eventId ?? null;
            const eventId =
                input.eventId ??
                `approve:${row.id}:${String(row.attempt)}:${versionKey(version)}:${replyTo ?? '-'}`;
            const { event, created } = await inbox.receipt({
                delegation: row,
                kind: 'review-approved' satisfies DelegationDecisionKind,
                replyTo,
                artifactVersion: version,
                eventId,
                data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
            });
            return { event, created, delegation: row };
        },

        reject: async (input): Promise<DelegationDecisionResult> => {
            const reason = input.reason.trim();
            if (reason === '') throw delegationError('delegation/reason-required', '打回必须写原因');
            let { row, events } = await requireParent(input.delegationId, input.actorTaskId);
            const latest = latestReviewOf(events);
            const version = resolveVersion(input.artifactVersion, latest);
            const replyTo = input.replyTo ?? latest?.eventId ?? null;
            const eventId =
                input.eventId ??
                `reject:${row.id}:${String(row.attempt)}:${versionKey(version)}:${replyTo ?? '-'}:${shortHash(reason)}`;
            const { event, created } = await inbox.receipt({
                delegation: row,
                kind: 'reject' satisfies DelegationDecisionKind,
                replyTo,
                artifactVersion: version,
                eventId,
                data: { reason, artifactVersion: version },
            });
            if (created) {
                // 打回 → 回到工作：委派回到 active（子可在当前 attempt 里改完再请审新版本）
                if (row.status !== 'active') row = await patchRow(row, { status: 'active' });
                await notifyOnce('child', row, event, rejectCommandText(row, event, reason));
                // 打回返工：上层据此重开子任务（之前收口时可能已被关闭）
                await fireReactivated(row);
            }
            return { event, created, delegation: row };
        },

        authorizeMerge: async (input): Promise<DelegationDecisionResult> => {
            const { row, events } = await requireParent(input.delegationId, input.actorTaskId);
            const latest = latestReviewOf(events);
            if (latest === undefined) {
                throw delegationError('delegation/no-review-request', '还没有请审回执（review-request），不能授权合入');
            }
            const version = resolveVersion(input.artifactVersion, latest);
            if (version === null) {
                throw delegationError(
                    'delegation/artifact-version-required',
                    '请审回执未带产物版本（artifactVersion），授权合入需显式指定',
                );
            }
            const replyTo = input.replyTo ?? latest.eventId;
            // 防重：同 attempt + 产物版本只允许一条授权（键 = eventId；重复调用幂等，不重复通知子）
            const eventId = input.eventId ?? `merge-auth:${row.id}:${String(row.attempt)}:${versionKey(version)}`;
            const { event, created } = await inbox.receipt({
                delegation: row,
                kind: 'merge-authorized' satisfies DelegationDecisionKind,
                replyTo,
                artifactVersion: version,
                eventId,
                data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
            });
            if (created) await notifyOnce('child', row, event, mergeAuthorizeText(row, event));
            return { event, created, delegation: row };
        },

        reclaim: async (input): Promise<DelegationDecisionResult> => {
            let row = await rowOf(input.delegationId);
            if (row === undefined) throw delegationError('delegation/not-found', `委派记录不存在：${input.delegationId}`);
            if (row.parentTaskId !== input.actorTaskId) {
                throw delegationError(
                    'delegation/not-parent',
                    `只有父任务能回收委派（委派 ${row.id} 的父任务是 ${row.parentTaskId}，来的是 ${input.actorTaskId}）`,
                );
            }
            const events = await eventsOf(row.id);
            // 回收对应的产物版本 = 父显式给的，否则取该委派已知的最新产物版本
            const version = input.artifactVersion ?? latestArtifactVersionOf(events);
            const eventId = input.eventId ?? `reclaim:${row.id}:${String(row.attempt)}:${versionKey(version)}`;
            // 幂等：同一个回收键重复调用返回原事件
            const existing = eventOf(events, eventId);
            if (existing !== undefined) return { event: existing, created: false, delegation: row };
            const receipts = receiptsOf(events, row.attempt);
            if (receipts.length === 0) {
                throw delegationError(
                    'delegation/no-receipt',
                    '父回收需要先有子侧回执（review-request / blocked / merged / settled 等）',
                );
            }
            const { event, created } = await inbox.receipt({
                delegation: row,
                kind: 'reclaimed' satisfies DelegationDecisionKind,
                replyTo: input.replyTo ?? null,
                artifactVersion: version,
                eventId,
                data: { artifactVersion: version, ...(input.note === undefined ? {} : { note: input.note }) },
            });
            if (created) {
                // 委派收口：还在 active 的记成 settled（failed / stopped 等原样保留，不粉饰）
                if (row.status === 'active') row = await patchRow(row, { status: 'settled' });
                await notifyOnce('child', row, event, reclaimText(row, event));
                // 回收收口：上层据此关闭子任务
                await fireConcluded(row, 'reclaimed');
            }
            return { event, created, delegation: row };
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
                ...(input.delegationId === undefined ? {} : { delegationId: input.delegationId }),
                ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
            }),

        events: async (delegationId) => await deps.store.listDelegationEvents({ delegationId }),

        pending: async (input) => {
            const rows = service.list({ parentTaskId: input.parentTaskId });
            const events = await deps.store.listDelegationEvents({ parentTaskId: input.parentTaskId });
            return buildDelegationPending({ parentTaskId: input.parentTaskId, rows, events });
        },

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
