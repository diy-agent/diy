// delegation.test.ts —— 上层委派（C1 薄叠加）：幂等 delegate / 策略 / 上下文 / 目标解析 / 回执 inbox /
// 启动重放 / lease 1:N 与 review_state 过渡 / 租约过期后的迟到评审边界。
// 全部纯内存（假 store + 假 subagent adapter + 假租约表），不碰 SQLite。

import { describe, expect, it } from 'vitest';

import type { SubagentAdapter, SubagentEvent, SubagentMessage } from '@diy-agent/subagent-contracts';
import { createSubagentService, type SubagentRuntime } from '@diy-agent/subagent';
import {
    createDelegationContext,
    createDelegationPolicy,
    createDelegationService,
    createDelegationSnapshot,
    projectReviewState,
    replayDelegationState,
    replayDrift,
    reviewStateTransition,
    type DelegationEventInput,
    type DelegationEventRow,
    type DelegationInsertInput,
    type DelegationLeaseStatus,
    type DelegationListFilter,
    type DelegationReviewState,
    type DelegationRow,
    type DelegationStorePort,
} from '@diy-agent/delegation';

interface FakeLease {
    id: string;
    workId: string;
    sessionId: string;
    status: DelegationLeaseStatus;
    fencingToken: number;
}

type MemoryStore = DelegationStorePort & {
    rows: DelegationRow[];
    events: DelegationEventRow[];
    leases: Map<string, FakeLease>;
    /** 为某 Work 开一张假租约（同一 Work token 递增 = 执行尝试号）；返回租约 */
    nextLeaseFor(workId: string, sessionId: string, status?: DelegationLeaseStatus): FakeLease;
    setLeaseStatus(leaseId: string, status: DelegationLeaseStatus): void;
};

/** 内存版持久化端口：唯一键 (leaseId, requestId) 与 eventId 唯一都按真库一样拦；
 *  父 Work / 子 session / 租约状态从假租约表投影（= DB 里的 JOIN）。 */
function memoryStore(): MemoryStore {
    const rows: DelegationRow[] = [];
    const events: DelegationEventRow[] = [];
    const leases = new Map<string, FakeLease>();
    let eventSeq = 0;
    let leaseSeq = 0;
    const tokens = new Map<string, number>();
    const findRow = (id: string) => rows.find((row) => row.id === id);
    const makeRow = (input: DelegationInsertInput, lease: FakeLease, at: number): DelegationRow => {
        const base = {
            id: input.id,
            leaseId: input.leaseId,
            parentWorkItemId: input.parentWorkItemId ?? null,
            requestId: input.requestId,
            revision: 1,
            attempt: input.attempt ?? lease.fencingToken,
            reviewState: 'not_requested' as DelegationReviewState,
            createdAt: at,
            updatedAt: at,
        };
        const row = base as DelegationRow & typeof base;
        Object.defineProperties(row, {
            parentWorkId: { enumerable: true, get: () => leases.get(row.leaseId)?.workId ?? '' },
            childWorkId: { enumerable: true, get: () => leases.get(row.leaseId)?.sessionId ?? null },
            leaseStatus: { enumerable: true, get: () => leases.get(row.leaseId)?.status ?? null },
        });
        return row;
    };
    return {
        rows,
        events,
        leases,
        nextLeaseFor(workId, sessionId, status = 'active') {
            leaseSeq += 1;
            const token = (tokens.get(workId) ?? 0) + 1;
            tokens.set(workId, token);
            const lease: FakeLease = {
                id: `lease-${String(leaseSeq)}`,
                workId,
                sessionId,
                status,
                fencingToken: token,
            };
            leases.set(lease.id, lease);
            return lease;
        },
        setLeaseStatus(leaseId, status) {
            const lease = leases.get(leaseId);
            if (lease !== undefined) lease.status = status;
        },
        insertDelegation(input: DelegationInsertInput) {
            const lease = leases.get(input.leaseId);
            if (lease === undefined) throw new Error(`委派挂的租约不存在：${input.leaseId}`);
            const existing = rows.find((row) => row.leaseId === input.leaseId && row.requestId === input.requestId);
            if (existing !== undefined) return { row: existing, created: false };
            const row = makeRow(input, lease, input.createdAt ?? Date.now());
            rows.push(row);
            return { row, created: true };
        },
        delegationOf: (id) => findRow(id),
        delegationByRequest: (parentWorkId, requestId) =>
            [...rows].reverse().find((row) => row.parentWorkId === parentWorkId && row.requestId === requestId),
        listDelegations(filter?: DelegationListFilter) {
            return rows
                .filter((row) => {
                    if (filter?.parentWorkId !== undefined && row.parentWorkId !== filter.parentWorkId) return false;
                    if (filter?.childWorkId !== undefined && row.childWorkId !== filter.childWorkId) return false;
                    if (filter?.leaseId !== undefined && row.leaseId !== filter.leaseId) return false;
                    if (filter?.reviewState !== undefined && row.reviewState !== filter.reviewState) return false;
                    return true;
                })
                .sort((a, b) => a.createdAt - b.createdAt);
        },
        appendDelegationEvent(input: DelegationEventInput) {
            const existing = events.find((event) => event.eventId === input.eventId);
            if (existing !== undefined) return { row: existing, created: false };
            eventSeq += 1;
            const row: DelegationEventRow = {
                seq: eventSeq,
                eventId: input.eventId,
                delegationId: input.delegationId,
                parentWorkId: input.parentWorkId,
                kind: input.kind,
                replyTo: input.replyTo ?? null,
                artifactVersion: input.artifactVersion ?? null,
                attempt: input.attempt,
                at: input.at,
                data: input.data ?? null,
            };
            events.push(row);
            // 评审态与事件同事务（内存里放同一个函数里 = 同一步）
            if (input.reviewState !== undefined) {
                const target = findRow(input.delegationId);
                if (target !== undefined) {
                    target.reviewState = input.reviewState;
                    target.revision += 1;
                    target.updatedAt = input.at;
                }
            }
            return { row, created: true };
        },
        listDelegationEvents(filter) {
            return events.filter((event) => {
                if (filter?.parentWorkId !== undefined && event.parentWorkId !== filter.parentWorkId) return false;
                if (filter?.delegationId !== undefined && event.delegationId !== filter.delegationId) return false;
                if (filter?.sinceSeq !== undefined && event.seq <= filter.sinceSeq) return false;
                return true;
            });
        },
    };
}

interface Spawned {
    childId: string;
    parentId: string;
    meta?: Readonly<Record<string, unknown>>;
}

function makeAdapter(store: MemoryStore): {
    adapter: SubagentAdapter;
    spawned: Spawned[];
    delivered: SubagentMessage[];
} {
    const spawned: Spawned[] = [];
    const delivered: SubagentMessage[] = [];
    let seq = 0;
    const adapter: SubagentAdapter = {
        spawn: async ({ parent, request }) => {
            seq += 1;
            const id = `child-${String(seq)}`;
            const meta = request.meta ?? {};
            const delegationId = String(meta['delegationId'] ?? '');
            const requestId = String(meta['requestId'] ?? '');
            const parentWorkItemId = typeof meta['parentWorkItemId'] === 'string' ? meta['parentWorkItemId'] : null;
            spawned.push({ childId: id, parentId: parent.id, meta });
            // 模拟组合根适配器：先 acquire 租约（Work 级），再把委派行挂到租约上
            const lease = store.nextLeaseFor(parent.id, id);
            store.insertDelegation({ id: delegationId, leaseId: lease.id, requestId, parentWorkItemId });
            return { id };
        },
        deliver: async ({ message }) => {
            delivered.push(message);
        },
    };
    return { adapter, spawned, delivered };
}

function setup() {
    const store = memoryStore();
    const snapshot = createDelegationSnapshot();
    const context = createDelegationContext(snapshot);
    const recorder = makeAdapter(store);
    const events: SubagentEvent[] = [];
    let serviceRef: ReturnType<typeof createDelegationService> | undefined;
    const subagent: SubagentRuntime = createSubagentService({
        adapter: recorder.adapter,
        context: context.contextPort,
        resolver: context.resolver,
        policy: {
            onEvent: async (event) => {
                events.push(event);
                if (serviceRef !== undefined) await serviceRef.onEvent(event);
            },
        },
        maxDepth: 2,
    });
    const notified: string[] = [];
    const notifiedChild: string[] = [];
    const concluded: Array<{ cause: string; childWorkId: string | null }> = [];
    serviceRef = createDelegationService({
        subagent,
        store,
        snapshot,
        notifyParent: ({ text }) => {
            notified.push(text);
        },
        notifyChild: ({ text }) => {
            notifiedChild.push(text);
        },
        onConcluded: ({ delegation, cause }) => {
            concluded.push({ cause, childWorkId: delegation.childWorkId });
        },
    });
    return {
        store,
        snapshot,
        subagent,
        service: serviceRef,
        context,
        recorder,
        events,
        notified,
        notifiedChild,
        concluded,
    };
}

describe('委派 delegate（幂等 + 绑定）', () => {
    it('同一个 (parentWorkId, requestId) 再 delegate 一次：不建第二个子，返回已存在记录', async () => {
        const { service, store, recorder } = setup();
        const first = await service.delegate({
            parentWorkId: 'task:p',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: '做一件事',
        });
        expect(first.created).toBe(true);
        expect(first.childWorkId).toBe('child-1');
        expect(recorder.spawned).toHaveLength(1);

        const second = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子任务（重复调用）',
            prompt: '再做一次',
        });
        expect(second.created).toBe(false);
        expect(second.childWorkId).toBe('child-1');
        expect(store.rows).toHaveLength(1);
        expect(recorder.spawned).toHaveLength(1);
        expect(store.rows[0]?.parentWorkItemId).toBe('u1');
        // 评审态（不是 lease 执行态）：刚派活还没发起评审
        expect(store.rows[0]?.reviewState).toBe('not_requested');
        expect(store.rows[0]?.parentWorkId).toBe('task:p');
        expect(store.rows[0]?.leaseStatus).toBe('active');
    });

    it('轻量委派（唯一途径，2026-12-25）：不建子批、meta 不再带 workItems / withBatch（子任务默认无批无流）', async () => {
        const { service, recorder } = setup();
        const result = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-light',
            title: '轻量子任务',
            prompt: '按标题做',
        });
        expect(result.created).toBe(true);
        expect(result.childWorkId).toBe('child-1');
        const meta = recorder.spawned[0]?.meta as Record<string, unknown>;
        expect(meta['title']).toBe('轻量子任务');
        expect(meta).not.toHaveProperty('workItems');
        expect(meta).not.toHaveProperty('withBatch');
    });

    it('策略拒绝（父子深度超限）→ delegate 抛出，委派记录标 failed 且不留子', async () => {
        const store = memoryStore();
        // 造两层层级：task:root → task:mid → task:p（父 task:p 深度 2）
        for (const [parentWorkId, childWorkId] of [
            ['task:root', 'task:mid'],
            ['task:mid', 'task:p'],
        ] as const) {
            const lease = store.nextLeaseFor(parentWorkId, childWorkId);
            store.insertDelegation({
                id: `seed-${childWorkId}`,
                leaseId: lease.id,
                requestId: `seed-${childWorkId}`,
            });
        }
        const snapshot = createDelegationSnapshot();
        const recorder = makeAdapter(store);
        const subagent = createSubagentService({
            adapter: recorder.adapter,
            policy: createDelegationPolicy({
                store,
                maxDepth: 2,
            }),
            maxDepth: 2,
        });
        const service = createDelegationService({ subagent, store, snapshot });
        await expect(
            service.delegate({
                parentWorkId: 'task:p',
                requestId: 'req-deep',
                title: '子任务',
                prompt: 'go',
            }),
        ).rejects.toThrow(/树深超过上限/);
        expect(recorder.spawned).toHaveLength(0);
        // 没 acquire 到租约就没有委派行（delegation 挂在 lease 上，不再有 creating/failed 执行态）
        expect(store.rows.find((row) => row.requestId === 'req-deep')).toBeUndefined();
    });

    it('父任务已关闭 → allowStart 拒绝', async () => {
        const store = memoryStore();
        const policy = createDelegationPolicy({ store, isClosed: () => true });
        const parent = {
            id: 'task:p',
            parentId: null,
            rootId: 'task:p',
            depth: 0,
            state: 'running' as const,
            createdAt: 1,
            updatedAt: 1,
        };
        const decision = await policy.allowStart?.(
            { parentId: 'task:p', prompt: 'go', meta: { requestId: 'r1' } },
            { parent },
        );
        expect(decision).toEqual({ allow: false, reason: expect.stringContaining('已关闭') as string });
    });
});

describe('上下文贡献 / 目标解析 / 策略 allowSend', () => {
    it('vars.task 扩展：子看到 parent 字符串 + 结构化字段；父看到 children 摘要', async () => {
        const { service, context } = setup();
        await service.delegate({
            parentWorkId: 'task:p',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        const childExt = context.taskExtensions('child-1');
        expect(childExt?.['parent']).toBe('task:p');
        expect(childExt?.['parentWorkItem']).toBe('u1');
        expect(childExt?.['attempt']).toBe(1);
        expect(childExt?.['reviewState']).toBe('not_requested');

        const parentExt = context.taskExtensions('task:p');
        expect(parentExt?.['children']).toEqual([
            { workId: 'child-1', workItemId: 'u1', reviewState: 'not_requested', attempt: 1 },
        ]);
        expect(context.taskExtensions('unrelated')).toBeUndefined();
    });

    it('resolveTarget：parent → 父任务 id；child 仅在唯一直接子时无歧义', async () => {
        const { service, context } = setup();
        await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子 1',
            prompt: 'go',
        });
        expect(context.resolveTargetOf('child-1', 'parent')).toBe('task:p');
        expect(context.resolveTargetOf('task:p', 'child')).toBe('child-1');
        expect(context.resolveTargetOf('task:p', 'unknown')).toBeUndefined();
        await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-2',
            title: '子 2',
            prompt: 'go',
        });
        expect(context.resolveTargetOf('task:p', 'child')).toBeUndefined();
    });

    it('allowSend 只放行父子链内（同祖父子之间？不：只 ancestor/descendant 链）', async () => {
        const { service, store, subagent } = setup();
        await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子 1',
            prompt: 'go',
        });
        const policy = createDelegationPolicy({ store });
        const record = (id: string) => subagent.get(id)!;
        // child → parent 放行
        expect(
            (
                await policy.allowSend?.(
                    { fromId: 'child-1', to: 'task:p', text: 'hi' },
                    { from: record('child-1'), to: record('task:p') },
                )
            )?.allow,
        ).toBe(true);
        // 父 → 子 放行
        expect(
            (
                await policy.allowSend?.(
                    { fromId: 'task:p', to: 'child-1', text: 'hi' },
                    { from: record('task:p'), to: record('child-1') },
                )
            )?.allow,
        ).toBe(true);
        // 另一个无关根 → 拒绝
        subagent.registerRoot({ id: 'task:other', name: '别的树' });
        const unrelated = subagent.get('task:other')!;
        expect(
            (
                await policy.allowSend?.(
                    { fromId: 'child-1', to: 'task:other', text: 'hi' },
                    { from: record('child-1'), to: unrelated },
                )
            )?.allow,
        ).toBe(false);
    });
});

describe('最小可审回执（settled → inbox）', () => {
    it('子结算 → 写 settled 回执（幂等 eventId）+ 通知父；重复事件不重复落行', async () => {
        const { service, subagent, store, notified } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        await subagent.settle({
            id: delegated.childWorkId as string,
            outcome: { status: 'completed', summary: '做完了' },
        });
        const events = await service.inbox({ parentWorkId: 'task:p' });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: 'settled',
            attempt: 1,
            data: { status: 'settled', summary: '做完了', outcome: 'completed' },
        });
        expect(notified).toHaveLength(1);
        expect(notified[0]).toContain('不会自动改父WorkItem状态');
        const row = store.rows[0];
        // 结算回执不改评审态（settled 是租约 / 执行事实；review_state 保持 not_requested）
        expect(row?.reviewState).toBe('not_requested');
        expect(events[0]?.data?.['summary']).toBe('做完了');
        // 重复 settle（幂等）
        await subagent.settle({ id: delegated.childWorkId as string, outcome: { status: 'completed' } });
        expect(await service.inbox({ parentWorkId: 'task:p' })).toHaveLength(1);
        expect(notified).toHaveLength(1);
    });

    it('recordReviewRequest：子 → 父请审落 review-request 回执（带 replyTo / attempt）；反向不记', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        const childId = delegated.childWorkId as string;
        const recorded = await service.recordReviewRequest({
            fromWorkId: childId,
            toWorkId: 'task:p',
            messageId: 'm-1',
            replyTo: 'orig-1',
        });
        expect(recorded?.kind).toBe('review-request');
        expect(recorded?.replyTo).toBe('orig-1');
        expect(store.events).toHaveLength(1);
        // 不是发给自己父的（无关目标）→ 不记
        expect(
            await service.recordReviewRequest({ fromWorkId: childId, toWorkId: 'task:other', messageId: 'm-2' }),
        ).toBeUndefined();
        expect(store.events).toHaveLength(1);
    });

    it(`子 → 父消息（subagent 生命周期 message）也落 review-request 回执`, async () => {
        const { service, subagent } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        const childId = delegated.childWorkId as string;
        await subagent.send({
            fromId: childId,
            to: 'parent',
            text: '请审：产物好了',
            replyTo: 'msg-0',
            meta: { artifactVersion: 3 },
        });
        const events = await service.inbox({ parentWorkId: 'task:p' });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: 'review-request',
            replyTo: 'msg-0',
            artifactVersion: 3,
            attempt: 1,
        });
    });

    it('waitInbox：无回执时超时；有回执立刻返回增量', async () => {
        const { service, subagent } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        const empty = await service.waitInbox({ parentWorkId: 'task:p', timeoutMs: 60 });
        expect(empty.timedOut).toBe(true);
        expect(empty.events).toEqual([]);

        const waiting = service.waitInbox({ parentWorkId: 'task:p', timeoutMs: 1000 });
        void subagent.settle({ id: delegated.childWorkId as string, outcome: { status: 'completed' } });
        const got = await waiting;
        expect(got.timedOut).toBe(false);
        expect(got.events).toHaveLength(1);
        expect(got.events[0]?.kind).toBe('settled');
    });
});

describe('启动重放（D2/D5 adopt）', () => {
    it('replayOpen：未收口委派的子记录装回 subagent（adopt），返回需要重设 loop 模式的行', async () => {
        const store = memoryStore();
        // 预置一条未收口委派（租约仍 active，模拟重启前落库）
        const lease = store.nextLeaseFor('task:p', 'child-1', 'active');
        store.insertDelegation({ id: 'dlg-1', leaseId: lease.id, requestId: 'req-1' });

        const snapshot = createDelegationSnapshot();
        const subagent = createSubagentService({ adapter: makeAdapter(store).adapter, maxDepth: 2 });
        const service = createDelegationService({ subagent, store, snapshot });
        const open = await service.replayOpen();
        expect(open).toHaveLength(1);
        expect(open[0]?.childWorkId).toBe('child-1');
        expect(subagent.get('task:p')?.depth).toBe(0);
        expect(subagent.get('child-1')).toMatchObject({ parentId: 'task:p', rootId: 'task:p', depth: 1 });
        // 快照也恢复（上下文能读到父子关系）
        const context = createDelegationContext(snapshot);
        expect(context.taskExtensions('child-1')?.['parent']).toBe('task:p');
    });
});

describe('P0-4 可审回执闭环（回执完整 / 父复核 / 授权合入防重 / 回收）', () => {
    const codeOf = (error: unknown): string | undefined =>
        (error as { cause?: { code?: string } } | undefined)?.cause?.code;
    const expectCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
        try {
            await promise;
        } catch (error) {
            expect(codeOf(error)).toBe(code);
            return;
        }
        throw new Error(`应当抛出 ${code}，但没有抛`);
    };
    const start = async (service: ReturnType<typeof createDelegationService>) => {
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
        });
        return { delegation: delegated.delegation, childId: delegated.childWorkId as string };
    };

    it('子回执：review-request / blocked 带完整字段（eventId / delegationId / kind / replyTo / artifactVersion / attempt / at）；重复不重复落行', async () => {
        const { service, store, notified } = setup();
        const { delegation, childId } = await start(service);

        const review = await service.report({
            childWorkId: childId,
            kind: 'review-request',
            artifactVersion: 1,
            replyTo: 'm-0',
        });
        expect(review.created).toBe(true);
        expect(review.event).toMatchObject({
            delegationId: delegation.id,
            parentWorkId: 'task:p',
            kind: 'review-request',
            replyTo: 'm-0',
            artifactVersion: 1,
            attempt: 1,
        });
        expect(review.event.eventId).toBeTruthy();
        expect(review.event.at).toBeGreaterThan(0);
        expect(notified).toHaveLength(1);
        expect(notified[0]).toContain('不会自动改父WorkItem状态');

        // 同一份回报重放（同派生键）→ 幂等：不重复落行、不重复通知
        const again = await service.report({
            childWorkId: childId,
            kind: 'review-request',
            artifactVersion: 1,
            replyTo: 'm-0',
        });
        expect(again.created).toBe(false);
        expect(again.event.eventId).toBe(review.event.eventId);
        expect(store.events).toHaveLength(1);
        expect(notified).toHaveLength(1);

        const blocked = await service.report({
            childWorkId: childId,
            kind: 'blocked',
            eventId: 'blocked-1',
            data: { reason: '等父做决定' },
        });
        expect(blocked.event).toMatchObject({ kind: 'blocked', attempt: 1, artifactVersion: null });
        expect(store.events).toHaveLength(2);
        // 子不能自报 settled / failed / stopped（生命周期派生，不许伪造）
        await expectCode(
            service.report({ childWorkId: childId, kind: 'settled' as never }),
            'delegation/bad-receipt-kind',
        );
        // 不是委派子任务 → 明确报错
        await expectCode(
            service.report({ childWorkId: 'task:not-delegated', kind: 'review-request' }),
            'delegation/not-found',
        );
    });

    it('父复核闭环：打回→回 active→新版本请审→旧版本 stale→通过→授权合入防重→合入回执→回收（不写父WorkItem状态）', async () => {
        const { service, subagent, store, notifiedChild } = setup();
        const { delegation, childId } = await start(service);
        const delegationId = delegation.id;

        // 还没请审回执：不能授权合入；还没回执：不能回收
        await expectCode(
            service.authorizeMerge({ delegationId, actorWorkId: 'task:p' }),
            'delegation/no-review-request',
        );
        await expectCode(service.reclaim({ delegationId, actorWorkId: 'task:p' }), 'delegation/no-receipt');
        // 非父任务不能复核 / 下指令
        await expectCode(service.approve({ delegationId, actorWorkId: 'task:other' }), 'delegation/not-parent');
        await expectCode(service.authorizeMerge({ delegationId, actorWorkId: 'task:other' }), 'delegation/not-parent');

        // 子交 v1 后结算 → 父打回（带原因）→ 委派回到 active（子回到工作）+ 通知子
        const v1 = await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        await subagent.settle({ id: childId, outcome: { status: 'completed', summary: 'v1 好了' } });
        expect(store.rows[0]?.reviewState).toBe('pending');
        const rejected = await service.reject({ delegationId, actorWorkId: 'task:p', reason: '补测试' });
        expect(rejected.created).toBe(true);
        expect(rejected.event).toMatchObject({
            kind: 'reject',
            replyTo: v1.event.eventId,
            artifactVersion: 1,
            attempt: 1,
            data: { reason: '补测试', artifactVersion: 1 },
        });
        expect(rejected.delegation.reviewState).toBe('rejected');
        expect(notifiedChild).toHaveLength(1);
        expect(notifiedChild[0]).toContain('补测试');
        // 同一原因重复打回 → 幂等（不重复通知子）
        const rejectedAgain = await service.reject({ delegationId, actorWorkId: 'task:p', reason: '补测试' });
        expect(rejectedAgain.created).toBe(false);
        expect(notifiedChild).toHaveLength(1);
        // 打回必须写原因
        await expectCode(
            service.reject({ delegationId, actorWorkId: 'task:p', reason: '  ' }),
            'delegation/reason-required',
        );

        // 子重做后交 v2：旧版本（v1）的授权被新提交取代 → stale
        const v2 = await service.report({
            childWorkId: childId,
            kind: 'review-request',
            artifactVersion: 2,
            replyTo: v1.event.eventId,
        });
        expect(v2.created).toBe(true);
        expect(v2.event).toMatchObject({ artifactVersion: 2, attempt: 1 });
        await expectCode(
            service.authorizeMerge({ delegationId, actorWorkId: 'task:p', artifactVersion: 1 }),
            'delegation/artifact-stale',
        );

        // 父复核通过（v2）：只记决策（不通知子、不改父WorkItem状态）；重复调用幂等
        const approved = await service.approve({ delegationId, actorWorkId: 'task:p', note: '看过了' });
        expect(approved.created).toBe(true);
        expect(approved.event).toMatchObject({
            kind: 'review-approved',
            artifactVersion: 2,
            replyTo: v2.event.eventId,
            attempt: 1,
            data: { artifactVersion: 2, note: '看过了' },
        });
        const approvedAgain = await service.approve({ delegationId, actorWorkId: 'task:p' });
        expect(approvedAgain.created).toBe(false);
        expect(approvedAgain.event.eventId).toBe(approved.event.eventId);
        expect(notifiedChild).toHaveLength(1);

        // 授权合入：同 attempt + 版本只允许一次，重复调用幂等（不重复通知子）
        const mergeAuth = await service.authorizeMerge({ delegationId, actorWorkId: 'task:p' });
        expect(mergeAuth.created).toBe(true);
        expect(mergeAuth.event).toMatchObject({
            kind: 'merge-authorized',
            artifactVersion: 2,
            replyTo: v2.event.eventId,
            attempt: 1,
        });
        expect(notifiedChild).toHaveLength(2);
        expect(notifiedChild[1]).toContain('授权合入');
        const mergeAuthAgain = await service.authorizeMerge({ delegationId, actorWorkId: 'task:p' });
        expect(mergeAuthAgain.created).toBe(false);
        expect(mergeAuthAgain.event.eventId).toBe(mergeAuth.event.eventId);
        expect(notifiedChild).toHaveLength(2);

        // 子回执合入：replyTo 指向授权指令 → artifactVersion 自动继承；attempt 一致
        const merged = await service.report({
            childWorkId: childId,
            kind: 'merged',
            replyTo: mergeAuth.event.eventId,
        });
        expect(merged.event).toMatchObject({
            kind: 'merged',
            replyTo: mergeAuth.event.eventId,
            artifactVersion: 2,
            attempt: 1,
        });
        // 合入回执不带版本、也不指向授权指令 → 拒
        await expectCode(
            service.report({ childWorkId: childId, kind: 'merged', eventId: 'merged-no-version' }),
            'delegation/artifact-version-required',
        );

        // 父回收：幂等；委派收口（active → settled）；通知子；回收后不再接受新指令
        const reclaimed = await service.reclaim({ delegationId, actorWorkId: 'task:p', note: '核对主线' });
        expect(reclaimed.created).toBe(true);
        expect(reclaimed.event).toMatchObject({
            kind: 'reclaimed',
            artifactVersion: 2,
            attempt: 1,
            data: { artifactVersion: 2, note: '核对主线' },
        });
        expect(reclaimed.delegation.reviewState).toBe('merged');
        expect(notifiedChild).toHaveLength(3);
        expect(notifiedChild[2]).toContain('回收');
        const reclaimedAgain = await service.reclaim({ delegationId, actorWorkId: 'task:p' });
        expect(reclaimedAgain.created).toBe(false);
        expect(notifiedChild).toHaveLength(3);
        await expectCode(service.authorizeMerge({ delegationId, actorWorkId: 'task:p' }), 'delegation/reclaimed');
        await expectCode(
            service.reject({ delegationId, actorWorkId: 'task:p', reason: '再改' }),
            'delegation/reclaimed',
        );
        await expectCode(service.approve({ delegationId, actorWorkId: 'task:p' }), 'delegation/reclaimed');

        // 全部事件都带 eventId / delegationId / kind / attempt / at；父指令与子回执同表可查
        const events = await service.events(delegationId);
        expect(events.length).toBeGreaterThanOrEqual(8);
        for (const event of events) {
            expect(event.eventId).toBeTruthy();
            expect(event.delegationId).toBe(delegationId);
            expect(event.parentWorkId).toBe('task:p');
            expect(event.kind).toBeTruthy();
            expect(event.attempt).toBe(1);
            expect(event.at).toBeGreaterThan(0);
            expect('replyTo' in event).toBe(true);
            expect('artifactVersion' in event).toBe(true);
        }
    });

    it('结算回执带最新 artifactVersion；打回后再次结算能再落回执（同 attempt、按版本区分；重复结算不重复落行）', async () => {
        const { service, subagent, store } = setup();
        const { delegation, childId } = await start(service);
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        await subagent.settle({ id: childId, outcome: { status: 'completed', summary: 'v1' } });
        expect(store.rows[0]?.reviewState).toBe('pending');
        expect(store.rows[0]?.revision).toBeGreaterThan(1);
        let events = await service.events(delegation.id);
        const settled1 = events.filter((event) => event.kind === 'settled');
        expect(settled1).toHaveLength(1);
        expect(settled1[0]).toMatchObject({ artifactVersion: 1, attempt: 1 });

        await service.reject({ delegationId: delegation.id, actorWorkId: 'task:p', reason: '再改' });
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 2 });
        // 下层 subagent 记录已是终态 → 直接落委派侧结算回执（不再重复触发下层事件）
        const again = await service.settle({ childWorkId: childId, outcome: { status: 'completed', summary: 'v2' } });
        expect(again?.reviewState).toBe('pending');
        events = await service.events(delegation.id);
        const settled = events.filter((event) => event.kind === 'settled');
        expect(settled).toHaveLength(2);
        expect(settled.map((event) => event.artifactVersion)).toEqual([1, 2]);
        expect(settled.map((event) => event.attempt)).toEqual([1, 1]);
        // 同版本再结算一次 → 幂等，不落新行
        await service.settle({ childWorkId: childId, outcome: { status: 'completed', summary: 'v2' } });
        events = await service.events(delegation.id);
        expect(events.filter((event) => event.kind === 'settled')).toHaveLength(2);
    });
});

describe('评审态投影与重放一致性机检（events 是审计历史 → review_state 是当前投影）', () => {
    it('复查闭环全链路：每一步事件重放结果 == 行上 review_state（无漂移）', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'replay-1',
            title: '子任务',
            prompt: 'go',
        });
        const id = delegated.delegation.id;
        const childId = delegated.childWorkId as string;
        const expectConsistent = async (): Promise<void> => {
            for (const row of store.rows) {
                const events = await service.events(row.id);
                expect(replayDrift(row, events)).toBeNull();
            }
        };
        // delegate 后（无事件）→ 跳过推导；不会误报
        await expectConsistent();
        expect(store.rows[0]?.reviewState).toBe('not_requested');
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        expect(store.rows[0]?.reviewState).toBe('pending');
        await expectConsistent();
        await service.reject({ delegationId: id, actorWorkId: 'task:p', reason: '再改' });
        expect(store.rows[0]?.reviewState).toBe('rejected');
        await expectConsistent();
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 2 });
        expect(store.rows[0]?.reviewState).toBe('pending');
        await service.approve({ delegationId: id, actorWorkId: 'task:p', artifactVersion: 2 });
        expect(store.rows[0]?.reviewState).toBe('approved');
        const authorized = await service.authorizeMerge({ delegationId: id, actorWorkId: 'task:p' });
        expect(store.rows[0]?.reviewState).toBe('approved');
        await expectConsistent();
        await service.report({
            childWorkId: childId,
            kind: 'merged',
            artifactVersion: 2,
            replyTo: authorized.event.eventId,
        });
        expect(store.rows[0]?.reviewState).toBe('merged');
        // 回收 → merged 终态保留；重放也必须得 merged
        await service.reclaim({ delegationId: id, actorWorkId: 'task:p' });
        expect(store.rows[0]?.reviewState).toBe('merged');
        await expectConsistent();
    });

    it('回收（无结论）→ abandoned；事件重放与行上一致；人为制造漂移能被 replayDrift 抓到', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'replay-2',
            title: '子任务',
            prompt: 'go',
        });
        const id = delegated.delegation.id;
        const childId = delegated.childWorkId as string;
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        await service.reclaim({ delegationId: id, actorWorkId: 'task:p' });
        let events = await service.events(id);
        expect(store.rows[0]?.reviewState).toBe('abandoned');
        expect(replayDelegationState(store.rows[0] as DelegationRow, events)).toMatchObject({
            reviewState: 'abandoned',
            derived: true,
        });
        expect(replayDrift(store.rows[0] as DelegationRow, events)).toBeNull();
        // 回收后迟到事件：只落审计，不改评审态（封口）
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 2 });
        events = await service.events(id);
        expect(store.rows[0]?.reviewState).toBe('abandoned');
        expect(replayDrift(store.rows[0] as DelegationRow, events)).toBeNull();
        // 人为把行上评审态拨错 → 机检必须报飘（证明它不是空转）
        (store.rows[0] as DelegationRow).reviewState = 'pending';
        const drift = replayDrift(store.rows[0] as DelegationRow, events);
        expect(drift).not.toBeNull();
        expect(drift?.reviewState).toContain('replay=abandoned');
    });

    it('reviewStateTransition / projectReviewState：值域过渡与封口规则', () => {
        expect(reviewStateTransition({ current: 'not_requested', kind: 'review-request' })).toBe('pending');
        expect(reviewStateTransition({ current: 'pending', kind: 'review-approved' })).toBe('approved');
        expect(reviewStateTransition({ current: 'approved', kind: 'reject' })).toBe('rejected');
        expect(reviewStateTransition({ current: 'rejected', kind: 'review-request' })).toBe('pending');
        expect(reviewStateTransition({ current: 'approved', kind: 'merged' })).toBe('merged');
        // merged / abandoned 终态：迟到事件不改
        expect(reviewStateTransition({ current: 'merged', kind: 'review-request' })).toBe('merged');
        expect(reviewStateTransition({ current: 'abandoned', kind: 'review-request' })).toBe('abandoned');
        // reclaimed：无结论 → abandoned；已有结论保留
        expect(reviewStateTransition({ current: 'pending', kind: 'reclaimed' })).toBe('abandoned');
        expect(reviewStateTransition({ current: 'not_requested', kind: 'reclaimed' })).toBe('abandoned');
        expect(reviewStateTransition({ current: 'approved', kind: 'reclaimed' })).toBe('approved');
        // sealed = 已回收封口：之后事件不改
        expect(reviewStateTransition({ current: 'approved', kind: 'review-request', sealed: true })).toBe('approved');
        // settled / blocked / merge-authorized 不改评审态
        for (const kind of ['settled', 'failed', 'stopped', 'blocked', 'merge-authorized']) {
            expect(reviewStateTransition({ current: 'not_requested', kind })).toBe('not_requested');
        }
        // 事件序列投影（未封口 + rejected 后再请审 → pending）
        const ev = (seq: number, kind: string, attempt = 1): DelegationEventRow => ({
            seq,
            eventId: `e${String(seq)}`,
            delegationId: 'd',
            parentWorkId: 'task:p',
            kind,
            replyTo: null,
            artifactVersion: null,
            attempt,
            at: seq,
            data: null,
        });
        expect(projectReviewState([ev(1, 'review-request'), ev(2, 'reject'), ev(3, 'review-request')], 1)).toBe(
            'pending',
        );
        expect(
            projectReviewState(
                [ev(1, 'review-request'), ev(2, 'review-approved'), ev(3, 'reclaimed'), ev(4, 'review-request')],
                1,
            ),
        ).toBe('approved');
        expect(projectReviewState([ev(1, 'reclaimed')], 1)).toBe('abandoned');
    });
});

describe('lease 1:N delegation · 幂等键 (lease_id, requestId) · 租约过期后的迟到评审边界', () => {
    it('同一张租约可以挂多条委派（不同 requestId）；同 (lease, requestId) 幂等', () => {
        const store = memoryStore();
        const lease = store.nextLeaseFor('task:p', 'child-1', 'active');
        const first = store.insertDelegation({
            id: 'd1',
            leaseId: lease.id,
            requestId: 'req-a',
            parentWorkItemId: 'u1',
        });
        const second = store.insertDelegation({
            id: 'd2',
            leaseId: lease.id,
            requestId: 'req-b',
            parentWorkItemId: 'u2',
        });
        expect(first.created).toBe(true);
        expect(second.created).toBe(true);
        expect(second.row.id).not.toBe(first.row.id);
        expect(store.rows).toHaveLength(2);
        // 两条都投影出同一父 Work / 同一子 session（来自 lease，不落重复列）
        expect(store.rows.map((row) => row.parentWorkId)).toEqual(['task:p', 'task:p']);
        expect(store.rows.map((row) => row.childWorkId)).toEqual(['child-1', 'child-1']);
        expect(store.rows.map((row) => row.leaseId)).toEqual([lease.id, lease.id]);
        // 幂等键 = (lease_id, requestId)
        const again = store.insertDelegation({ id: 'd3', leaseId: lease.id, requestId: 'req-a' });
        expect(again.created).toBe(false);
        expect(again.row.id).toBe('d1');
        expect(store.rows).toHaveLength(2);
        // 换一张租约（同一 requestId）→ 新执行尝试（attempt = token = 2）
        const lease2 = store.nextLeaseFor('task:p', 'child-2', 'active');
        const retry = store.insertDelegation({ id: 'd4', leaseId: lease2.id, requestId: 'req-a' });
        expect(retry.created).toBe(true);
        expect(retry.row.attempt).toBe(2);
        expect(retry.row.childWorkId).toBe('child-2');
    });

    it('租约过期后仍可做迟到评审（approve / reject / report 都不因 lease 终态被拒）', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'late-1',
            title: '子任务',
            prompt: 'go',
        });
        const id = delegated.delegation.id;
        const childId = delegated.childWorkId as string;
        const leaseId = delegated.delegation.leaseId;
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        // 租约过期（执行锁没了）—— 已有交付的评审仍要能做
        store.setLeaseStatus(leaseId, 'expired');
        expect(service.of(id)?.leaseStatus).toBe('expired');
        const approved = await service.approve({ delegationId: id, actorWorkId: 'task:p', artifactVersion: 1 });
        expect(approved.created).toBe(true);
        expect(store.rows[0]?.reviewState).toBe('approved');
        // 子侧回报也不因租约终态被拒（按 child session 经 lease 关联找到委派）
        const report = await service.report({
            childWorkId: childId,
            kind: 'blocked',
            data: { reason: '等接口' },
        });
        expect(report.created).toBe(true);
        expect(store.rows[0]?.reviewState).toBe('approved');
        // 租约 revoked 之后父仍可 reclaim（回收走 requireParent，不查 lease 状态）
        store.setLeaseStatus(leaseId, 'revoked');
        const reclaimed = await service.reclaim({ delegationId: id, actorWorkId: 'task:p' });
        expect(reclaimed.created).toBe(true);
        // 已有 approved → 回收保留 approved（不粉饰成 abandoned）
        expect(store.rows[0]?.reviewState).toBe('approved');
    });

    it('失败尝试（租约 expired/revoked 且评审没发起）可用同一 requestId 重派（新租约 + 新委派行）', async () => {
        const { service, store, recorder } = setup();
        const first = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'retry-1',
            title: '子任务',
            prompt: 'go',
        });
        expect(first.created).toBe(true);
        store.setLeaseStatus(first.delegation.leaseId, 'expired');
        const retried = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'retry-1',
            title: '子任务重派',
            prompt: 'go',
        });
        expect(retried.created).toBe(true);
        expect(retried.delegation.id).not.toBe(first.delegation.id);
        expect(retried.delegation.attempt).toBe(2);
        expect(recorder.spawned).toHaveLength(2);
        // 已评审过的委派（reviewState 非 not_requested）不再重派：幂等返回旧行
        await service.report({
            childWorkId: retried.delegation.childWorkId as string,
            kind: 'review-request',
            artifactVersion: 1,
        });
        store.setLeaseStatus(retried.delegation.leaseId, 'expired');
        const again = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'retry-1',
            title: '再派',
            prompt: 'go',
        });
        expect(again.created).toBe(false);
        expect(again.delegation.id).toBe(retried.delegation.id);
        expect(recorder.spawned).toHaveLength(2);
    });
});

describe('委派 pending 读口（一次看全：委派 + 待处理回执 + nextActions）', () => {
    const start = async (service: ReturnType<typeof createDelegationService>) => {
        const delegated = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'pending-1',
            title: '子任务',
            prompt: 'go',
        });
        return { delegation: delegated.delegation, childId: delegated.childWorkId as string };
    };

    it('请审 → 通过 → 授权 → 合入 → 回收：每一步 nextActions / nextActionText / pendingEvents 跟着变', async () => {
        const { service } = setup();
        const { delegation, childId } = await start(service);
        const id = delegation.id;
        let view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items).toHaveLength(1);
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('尚未回报');
        expect(view.events).toEqual([]);

        const review = await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.latestReceipt?.eventId).toBe(review.event.eventId);
        expect(view.items[0]?.pendingEvents.map((event) => event.eventId)).toEqual([review.event.eventId]);
        expect(view.items[0]?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
        expect(view.items[0]?.nextActionText).toContain('v1');
        expect(view.items[0]?.artifactVersion).toBe(1);
        expect(view.events).toHaveLength(1);
        expect(view.cursor).toBe(review.event.seq);

        await service.approve({ delegationId: id, actorWorkId: 'task:p', artifactVersion: 1 });
        view = await service.pending({ parentWorkId: 'task:p' });
        // 父已通过：pendingEvents 清空（最后一条父指令之后没有新回执），但 nextActions 给出下一步
        expect(view.items[0]?.pendingEvents).toEqual([]);
        expect(view.items[0]?.nextActions).toEqual(['authorizeMerge', 'reject']);
        expect(view.items[0]?.nextActionText).toContain('已复核通过');

        const auth = await service.authorizeMerge({ delegationId: id, actorWorkId: 'task:p' });
        view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('等子回执 merged');

        await service.report({
            childWorkId: childId,
            kind: 'merged',
            artifactVersion: 1,
            replyTo: auth.event.eventId,
        });
        view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.latestReceipt?.kind).toBe('merged');
        expect(view.items[0]?.nextActions).toEqual(['reclaim']);
        expect(view.items[0]?.nextActionText).toContain('reclaim');

        await service.reclaim({ delegationId: id, actorWorkId: 'task:p' });
        view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('已由父任务回收');
    });

    it('打回后 pending 刷新（F2）：nextActions 清空 + 文案「已打回，等子返工」；子提交 v2 请审后恢复动作', async () => {
        const { service } = setup();
        const { delegation, childId } = await start(service);
        const id = delegation.id;
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 1 });
        await service.reject({ delegationId: id, actorWorkId: 'task:p', reason: '补用例', artifactVersion: 1 });
        let view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('已打回');
        expect(view.items[0]?.nextActionText).toContain('v1');
        // 子返工后提交 v2 请审 → 动作恢复
        await service.report({ childWorkId: childId, kind: 'review-request', artifactVersion: 2 });
        view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
        expect(view.items[0]?.nextActionText).toContain('v2');
    });

    it('blocked / 结算 回执：nextActions = reject/reclaim 与 reclaim；多个委派各自独立、按父筛', async () => {
        const { service, subagent } = setup();
        const a = await service.delegate({ parentWorkId: 'task:p', requestId: 'p-a', title: 'A', prompt: 'go' });
        const b = await service.delegate({ parentWorkId: 'task:p', requestId: 'p-b', title: 'B', prompt: 'go' });
        await service.report({ childWorkId: a.childWorkId as string, kind: 'blocked', data: { reason: '等接口' } });
        await service.report({ childWorkId: b.childWorkId as string, kind: 'review-request', artifactVersion: 1 });
        let view = await service.pending({ parentWorkId: 'task:p' });
        expect(view.items).toHaveLength(2);
        const itemA = view.items.find((item) => item.delegation.id === a.delegation.id);
        const itemB = view.items.find((item) => item.delegation.id === b.delegation.id);
        expect(itemA?.nextActions).toEqual(['reject', 'reclaim']);
        expect(itemA?.nextActionText).toContain('阻塞');
        expect(itemB?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);

        await subagent.settle({ id: b.childWorkId as string, outcome: { status: 'completed', summary: '做完' } });
        view = await service.pending({ parentWorkId: 'task:p' });
        const itemBSettled = view.items.find((item) => item.delegation.id === b.delegation.id);
        expect(itemBSettled?.latestReceipt?.kind).toBe('settled');
        expect(itemBSettled?.nextActions).toEqual(['reclaim']);

        // 别的父任务看不到这两条
        const other = await service.pending({ parentWorkId: 'task:other' });
        expect(other.items).toEqual([]);
        expect(other.events).toEqual([]);
    });
});

describe('委派收口：收口钩子（worker 租约 release / revoke）', () => {
    it('子回报 merged / 父 reclaim → onConcluded；重复调用不重复触发', async () => {
        const { service, concluded } = setup();
        const d = await service.delegate({ parentWorkId: 'task:p', requestId: 'req-hook', title: '子', prompt: '做' });
        const delegationId = d.delegation.id;
        const childWorkId = d.childWorkId as string;
        await service.report({ childWorkId, kind: 'review-request', artifactVersion: 1 });
        const auth = await service.authorizeMerge({ delegationId, actorWorkId: 'task:p', artifactVersion: 1 });
        // 打回（子返工）：只回 active + 通知子；不触发收口
        await service.reject({ delegationId, actorWorkId: 'task:p', reason: '再改', artifactVersion: 1 });
        // 子回报 merged → onConcluded(merged)
        await service.report({ childWorkId, kind: 'merged', replyTo: auth.event.eventId });
        expect(concluded.at(-1)).toEqual({ cause: 'merged', childWorkId });
        // 父 reclaim → onConcluded(reclaimed)
        await service.reclaim({ delegationId, actorWorkId: 'task:p' });
        expect(concluded.at(-1)).toEqual({ cause: 'reclaimed', childWorkId });
        // 重复报告 / 重复回收：幂等，不重复触发钩子
        const count = concluded.length;
        await service.report({ childWorkId, kind: 'merged', replyTo: auth.event.eventId });
        await service.reclaim({ delegationId, actorWorkId: 'task:p' });
        expect(concluded.length).toBe(count);
    });

    it('子结算（settled / failed / stopped）→ onConcluded 带状态', async () => {
        const { service, subagent, concluded } = setup();
        const d = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-hook2',
            title: '子2',
            prompt: '做',
        });
        const childWorkId = d.childWorkId as string;
        await subagent.settle({ id: childWorkId, outcome: { status: 'completed', summary: '做完' } });
        expect(concluded.at(-1)).toEqual({ cause: 'settled', childWorkId });

        const d2 = await service.delegate({
            parentWorkId: 'task:p',
            requestId: 'req-hook3',
            title: '子3',
            prompt: '做',
        });
        const child2 = d2.childWorkId as string;
        await service.settle({ childWorkId: child2, outcome: { status: 'failed', summary: '炸了' } });
        expect(concluded.at(-1)).toEqual({ cause: 'failed', childWorkId: child2 });
    });
});
