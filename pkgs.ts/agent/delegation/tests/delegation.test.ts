// delegation.test.ts —— 上层委派：幂等 delegate / 策略 / 上下文 / 目标解析 / 回执 inbox / 启动重放。
// 全部纯内存（假 store + 假 subagent adapter），不碰 SQLite。

import { describe, expect, it } from 'vitest';

import type { SubagentAdapter, SubagentEvent, SubagentMessage } from '@diy-agent/subagent-contracts';
import { createSubagentService, type SubagentRuntime } from '@diy-agent/subagent';
import {
    createDelegationContext,
    createDelegationPolicy,
    createDelegationService,
    createDelegationSnapshot,
    replayDelegationStatus,
    replayDrift,
    type DelegationEventInput,
    type DelegationEventRow,
    type DelegationInsertInput,
    type DelegationListFilter,
    type DelegationPatchInput,
    type DelegationRow,
    type DelegationStorePort,
} from '@diy-agent/delegation';

/** 内存版持久化端口：唯一键 (parentTaskId, requestId) 与 eventId 唯一都按真库一样拦 */
function memoryStore(): DelegationStorePort & { rows: DelegationRow[]; events: DelegationEventRow[] } {
    const rows: DelegationRow[] = [];
    const events: DelegationEventRow[] = [];
    let eventSeq = 0;
    const findRow = (id: string) => rows.find((row) => row.id === id);
    return {
        rows,
        events,
        insertDelegation(input: DelegationInsertInput) {
            const existing = rows.find(
                (row) => row.parentTaskId === input.parentTaskId && row.requestId === input.requestId,
            );
            if (existing !== undefined) return { row: existing, created: false };
            const at = input.createdAt ?? Date.now();
            const row: DelegationRow = {
                id: input.id,
                parentTaskId: input.parentTaskId,
                parentBatchId: input.parentBatchId ?? null,
                parentWorkItemId: input.parentWorkItemId ?? null,
                childTaskId: input.childTaskId ?? null,
                childBatchId: input.childBatchId ?? null,
                requestId: input.requestId,
                revision: 1,
                attempt: input.attempt ?? 1,
                status: 'creating',
                summary: null,
                createdAt: at,
                updatedAt: at,
            };
            rows.push(row);
            return { row, created: true };
        },
        delegationOf: (id) => findRow(id),
        delegationByRequest: (parentTaskId, requestId) =>
            rows.find((row) => row.parentTaskId === parentTaskId && row.requestId === requestId),
        listDelegations(filter?: DelegationListFilter) {
            return rows
                .filter((row) => {
                    if (filter?.parentTaskId !== undefined && row.parentTaskId !== filter.parentTaskId) return false;
                    if (filter?.childTaskId !== undefined && row.childTaskId !== filter.childTaskId) return false;
                    if (filter?.status !== undefined && row.status !== filter.status) return false;
                    return true;
                })
                .sort((a, b) => a.createdAt - b.createdAt);
        },
        updateDelegation(id: string, patch: DelegationPatchInput, expectedRevision?: number) {
            const row = findRow(id);
            if (row === undefined) return undefined;
            if (expectedRevision !== undefined && row.revision !== expectedRevision) return undefined;
            row.childTaskId = patch.childTaskId === undefined ? row.childTaskId : patch.childTaskId;
            row.childBatchId = patch.childBatchId === undefined ? row.childBatchId : patch.childBatchId;
            row.status = patch.status ?? row.status;
            row.summary = patch.summary === undefined ? row.summary : patch.summary;
            row.attempt += patch.attemptDelta ?? 0;
            row.revision += 1;
            row.updatedAt = patch.updatedAt ?? Date.now();
            return row;
        },
        appendDelegationEvent(input: DelegationEventInput) {
            const existing = events.find((event) => event.eventId === input.eventId);
            if (existing !== undefined) return { row: existing, created: false };
            eventSeq += 1;
            const row: DelegationEventRow = {
                seq: eventSeq,
                eventId: input.eventId,
                delegationId: input.delegationId,
                parentTaskId: input.parentTaskId,
                kind: input.kind,
                replyTo: input.replyTo ?? null,
                artifactVersion: input.artifactVersion ?? null,
                attempt: input.attempt,
                at: input.at,
                data: input.data ?? null,
            };
            events.push(row);
            return { row, created: true };
        },
        listDelegationEvents(filter) {
            return events.filter((event) => {
                if (filter?.parentTaskId !== undefined && event.parentTaskId !== filter.parentTaskId) return false;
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

function makeAdapter(store: DelegationStorePort): {
    adapter: SubagentAdapter;
    spawned: Spawned[];
    delivered: SubagentMessage[];
    armed: Array<{ delegationId: string }>;
} {
    const spawned: Spawned[] = [];
    const delivered: SubagentMessage[] = [];
    const armed: Array<{ delegationId: string }> = [];
    let seq = 0;
    const adapter: SubagentAdapter = {
        spawn: async ({ parent, request }) => {
            seq += 1;
            const id = `child-${String(seq)}`;
            const meta = request.meta ?? {};
            const delegationId = String(meta['delegationId'] ?? '');
            spawned.push({ childId: id, parentId: parent.id, meta });
            armed.push({ delegationId });
            // 模拟组合根适配器回写 work_delegations（childTaskId / active；只有 withBatch 才建子批）
            await store.updateDelegation(delegationId, {
                childTaskId: id,
                childBatchId: meta['withBatch'] === true ? `batch-${String(seq)}` : null,
                status: 'active',
            });
            return { id };
        },
        deliver: async ({ message }) => {
            delivered.push(message);
        },
    };
    return { adapter, spawned, delivered, armed };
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
    const concluded: Array<{ cause: string; childTaskId: string | null }> = [];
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
            concluded.push({ cause, childTaskId: delegation.childTaskId });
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
    it('同一个 (parentTaskId, requestId) 再 delegate 一次：不建第二个子，返回已存在记录', async () => {
        const { service, store, recorder } = setup();
        const first = await service.delegate({
            parentTaskId: 'task:p',
            parentBatchId: 'b1',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: '做一件事',
            workItems: ['a'],
        });
        expect(first.created).toBe(true);
        expect(first.childTaskId).toBe('child-1');
        // 轻量委派（缺省）：不建子批，child_batch_id 留空
        expect(first.childBatchId).toBeNull();
        expect(recorder.spawned).toHaveLength(1);

        const second = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务（重复调用）',
            prompt: '再做一次',
            workItems: ['a'],
        });
        expect(second.created).toBe(false);
        expect(second.childTaskId).toBe('child-1');
        expect(store.rows).toHaveLength(1);
        expect(recorder.spawned).toHaveLength(1);
        expect(store.rows[0]?.parentWorkItemId).toBe('u1');
        expect(store.rows[0]?.status).toBe('active');
    });

    it('轻量委派（唯一途径，2026-12-25）：不建子批、meta 不再带 workItems / withBatch（子任务默认无批无流）', async () => {
        const { service, recorder } = setup();
        const result = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-light',
            title: '轻量子任务',
            prompt: '按标题做',
        });
        expect(result.created).toBe(true);
        expect(result.childTaskId).toBe('child-1');
        expect(result.childBatchId).toBeNull();
        const meta = recorder.spawned[0]?.meta as Record<string, unknown>;
        expect(meta['title']).toBe('轻量子任务');
        expect(meta).not.toHaveProperty('workItems');
        expect(meta).not.toHaveProperty('withBatch');
    });

    it('策略拒绝（父子深度超限）→ delegate 抛出，委派记录标 failed 且不留子', async () => {
        const store = memoryStore();
        // 造两层层级：task:root → task:mid → task:p（父 task:p 深度 2）
        for (const [parentTaskId, childTaskId] of [
            ['task:root', 'task:mid'],
            ['task:mid', 'task:p'],
        ] as const) {
            const inserted = store.insertDelegation({ id: `seed-${childTaskId}`, parentTaskId, requestId: `seed-${childTaskId}` });
            store.updateDelegation(inserted.row.id, { childTaskId, status: 'active' });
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
                parentTaskId: 'task:p',
                requestId: 'req-deep',
                title: '子任务',
                prompt: 'go',
                workItems: ['a'],
            }),
        ).rejects.toThrow(/树深超过上限/);
        expect(recorder.spawned).toHaveLength(0);
        expect(store.rows.find((row) => row.requestId === 'req-deep')?.status).toBe('failed');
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
            parentTaskId: 'task:p',
            parentBatchId: 'b1',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        const childExt = context.taskExtensions('child-1');
        expect(childExt?.['parent']).toBe('task:p');
        expect(childExt?.['parentBatch']).toBe('b1');
        expect(childExt?.['parentWorkItem']).toBe('u1');
        expect(childExt?.['attempt']).toBe(1);

        const parentExt = context.taskExtensions('task:p');
        expect(parentExt?.['children']).toEqual([
            { taskId: 'child-1', batchId: null, workItemId: 'u1', status: 'active', attempt: 1 },
        ]);
        expect(context.taskExtensions('unrelated')).toBeUndefined();
    });

    it('resolveTarget：parent → 父任务 id；child 仅在唯一直接子时无歧义', async () => {
        const { service, context } = setup();
        await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子 1',
            prompt: 'go',
            workItems: ['a'],
        });
        expect(context.resolveTargetOf('child-1', 'parent')).toBe('task:p');
        expect(context.resolveTargetOf('task:p', 'child')).toBe('child-1');
        expect(context.resolveTargetOf('task:p', 'unknown')).toBeUndefined();
        await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-2',
            title: '子 2',
            prompt: 'go',
            workItems: ['b'],
        });
        expect(context.resolveTargetOf('task:p', 'child')).toBeUndefined();
    });

    it('allowSend 只放行父子链内（同祖父子之间？不：只 ancestor/descendant 链）', async () => {
        const { service, store, subagent } = setup();
        await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子 1',
            prompt: 'go',
            workItems: ['a'],
        });
        const policy = createDelegationPolicy({ store });
        const record = (id: string) => subagent.get(id)!;
        // child → parent 放行
        expect(
            (await policy.allowSend?.({ fromId: 'child-1', to: 'task:p', text: 'hi' }, { from: record('child-1'), to: record('task:p') }))?.allow,
        ).toBe(true);
        // 父 → 子 放行
        expect(
            (await policy.allowSend?.({ fromId: 'task:p', to: 'child-1', text: 'hi' }, { from: record('task:p'), to: record('child-1') }))?.allow,
        ).toBe(true);
        // 另一个无关根 → 拒绝
        subagent.registerRoot({ id: 'task:other', name: '别的树' });
        const unrelated = subagent.get('task:other')!;
        expect(
            (await policy.allowSend?.({ fromId: 'child-1', to: 'task:other', text: 'hi' }, { from: record('child-1'), to: unrelated }))?.allow,
        ).toBe(false);
    });
});

describe('最小可审回执（settled → inbox）', () => {
    it('子结算 → 写 settled 回执（幂等 eventId）+ 通知父；重复事件不重复落行', async () => {
        const { service, subagent, store, notified } = setup();
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        await subagent.settle({ id: delegated.childTaskId as string, outcome: { status: 'completed', summary: '做完了' } });
        const events = await service.inbox({ parentTaskId: 'task:p' });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            kind: 'settled',
            attempt: 1,
            data: { status: 'settled', summary: '做完了', outcome: 'completed' },
        });
        expect(notified).toHaveLength(1);
        expect(notified[0]).toContain('不会自动改父WorkItem状态');
        const row = store.rows[0];
        expect(row?.status).toBe('settled');
        expect(row?.summary).toBe('做完了');
        // 重复 settle（幂等）
        await subagent.settle({ id: delegated.childTaskId as string, outcome: { status: 'completed' } });
        expect(await service.inbox({ parentTaskId: 'task:p' })).toHaveLength(1);
        expect(notified).toHaveLength(1);
    });

    it('recordReviewRequest：子 → 父请审落 review-request 回执（带 replyTo / attempt）；反向不记', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        const childId = delegated.childTaskId as string;
        const recorded = await service.recordReviewRequest({
            fromTaskId: childId,
            toTaskId: 'task:p',
            messageId: 'm-1',
            replyTo: 'orig-1',
        });
        expect(recorded?.kind).toBe('review-request');
        expect(recorded?.replyTo).toBe('orig-1');
        expect(store.events).toHaveLength(1);
        // 不是发给自己父的（无关目标）→ 不记
        expect(
            await service.recordReviewRequest({ fromTaskId: childId, toTaskId: 'task:other', messageId: 'm-2' }),
        ).toBeUndefined();
        expect(store.events).toHaveLength(1);
    });

    it(`子 → 父消息（subagent 生命周期 message）也落 review-request 回执`, async () => {
        const { service, subagent } = setup();
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        const childId = delegated.childTaskId as string;
        await subagent.send({
            fromId: childId,
            to: 'parent',
            text: '请审：产物好了',
            replyTo: 'msg-0',
            meta: { artifactVersion: 3 },
        });
        const events = await service.inbox({ parentTaskId: 'task:p' });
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
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        const empty = await service.waitInbox({ parentTaskId: 'task:p', timeoutMs: 60 });
        expect(empty.timedOut).toBe(true);
        expect(empty.events).toEqual([]);

        const waiting = service.waitInbox({ parentTaskId: 'task:p', timeoutMs: 1000 });
        void subagent.settle({ id: delegated.childTaskId as string, outcome: { status: 'completed' } });
        const got = await waiting;
        expect(got.timedOut).toBe(false);
        expect(got.events).toHaveLength(1);
        expect(got.events[0]?.kind).toBe('settled');
    });
});

describe('启动重放（D2/D5 adopt）', () => {
    it('replayOpen：未收口委派的子记录装回 subagent（adopt），返回需要重设 loop 模式的行', async () => {
        const store = memoryStore();
        // 预置一条 active 委派记录（模拟重启前落库）
        const inserted = store.insertDelegation({
            id: 'dlg-1',
            parentTaskId: 'task:p',
            requestId: 'req-1',
            childTaskId: 'child-1',
            childBatchId: 'batch-1',
        });
        store.updateDelegation(inserted.row.id, { status: 'active' });

        const snapshot = createDelegationSnapshot();
        const subagent = createSubagentService({ adapter: makeAdapter(store).adapter, maxDepth: 2 });
        const service = createDelegationService({ subagent, store, snapshot });
        const open = await service.replayOpen();
        expect(open).toHaveLength(1);
        expect(open[0]?.childTaskId).toBe('child-1');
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
            parentTaskId: 'task:p',
            parentBatchId: 'b1',
            parentWorkItemId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            workItems: ['a'],
        });
        return { delegation: delegated.delegation, childId: delegated.childTaskId as string };
    };

    it('子回执：review-request / blocked 带完整字段（eventId / delegationId / kind / replyTo / artifactVersion / attempt / at）；重复不重复落行', async () => {
        const { service, store, notified } = setup();
        const { delegation, childId } = await start(service);

        const review = await service.report({
            childTaskId: childId,
            kind: 'review-request',
            artifactVersion: 1,
            replyTo: 'm-0',
        });
        expect(review.created).toBe(true);
        expect(review.event).toMatchObject({
            delegationId: delegation.id,
            parentTaskId: 'task:p',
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
            childTaskId: childId,
            kind: 'review-request',
            artifactVersion: 1,
            replyTo: 'm-0',
        });
        expect(again.created).toBe(false);
        expect(again.event.eventId).toBe(review.event.eventId);
        expect(store.events).toHaveLength(1);
        expect(notified).toHaveLength(1);

        const blocked = await service.report({
            childTaskId: childId,
            kind: 'blocked',
            eventId: 'blocked-1',
            data: { reason: '等父做决定' },
        });
        expect(blocked.event).toMatchObject({ kind: 'blocked', attempt: 1, artifactVersion: null });
        expect(store.events).toHaveLength(2);
        // 子不能自报 settled / failed / stopped（生命周期派生，不许伪造）
        await expectCode(service.report({ childTaskId: childId, kind: 'settled' as never }), 'delegation/bad-receipt-kind');
        // 不是委派子任务 → 明确报错
        await expectCode(
            service.report({ childTaskId: 'task:not-delegated', kind: 'review-request' }),
            'delegation/not-found',
        );
    });

    it('父复核闭环：打回→回 active→新版本请审→旧版本 stale→通过→授权合入防重→合入回执→回收（不写父WorkItem状态）', async () => {
        const { service, subagent, store, notifiedChild } = setup();
        const { delegation, childId } = await start(service);
        const delegationId = delegation.id;

        // 还没请审回执：不能授权合入；还没回执：不能回收
        await expectCode(service.authorizeMerge({ delegationId, actorTaskId: 'task:p' }), 'delegation/no-review-request');
        await expectCode(service.reclaim({ delegationId, actorTaskId: 'task:p' }), 'delegation/no-receipt');
        // 非父任务不能复核 / 下指令
        await expectCode(service.approve({ delegationId, actorTaskId: 'task:other' }), 'delegation/not-parent');
        await expectCode(
            service.authorizeMerge({ delegationId, actorTaskId: 'task:other' }),
            'delegation/not-parent',
        );

        // 子交 v1 后结算 → 父打回（带原因）→ 委派回到 active（子回到工作）+ 通知子
        const v1 = await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        await subagent.settle({ id: childId, outcome: { status: 'completed', summary: 'v1 好了' } });
        expect(store.rows[0]?.status).toBe('settled');
        const rejected = await service.reject({ delegationId, actorTaskId: 'task:p', reason: '补测试' });
        expect(rejected.created).toBe(true);
        expect(rejected.event).toMatchObject({
            kind: 'reject',
            replyTo: v1.event.eventId,
            artifactVersion: 1,
            attempt: 1,
            data: { reason: '补测试', artifactVersion: 1 },
        });
        expect(rejected.delegation.status).toBe('active');
        expect(notifiedChild).toHaveLength(1);
        expect(notifiedChild[0]).toContain('补测试');
        // 同一原因重复打回 → 幂等（不重复通知子）
        const rejectedAgain = await service.reject({ delegationId, actorTaskId: 'task:p', reason: '补测试' });
        expect(rejectedAgain.created).toBe(false);
        expect(notifiedChild).toHaveLength(1);
        // 打回必须写原因
        await expectCode(service.reject({ delegationId, actorTaskId: 'task:p', reason: '  ' }), 'delegation/reason-required');

        // 子重做后交 v2：旧版本（v1）的授权被新提交取代 → stale
        const v2 = await service.report({
            childTaskId: childId,
            kind: 'review-request',
            artifactVersion: 2,
            replyTo: v1.event.eventId,
        });
        expect(v2.created).toBe(true);
        expect(v2.event).toMatchObject({ artifactVersion: 2, attempt: 1 });
        await expectCode(
            service.authorizeMerge({ delegationId, actorTaskId: 'task:p', artifactVersion: 1 }),
            'delegation/artifact-stale',
        );

        // 父复核通过（v2）：只记决策（不通知子、不改父WorkItem状态）；重复调用幂等
        const approved = await service.approve({ delegationId, actorTaskId: 'task:p', note: '看过了' });
        expect(approved.created).toBe(true);
        expect(approved.event).toMatchObject({
            kind: 'review-approved',
            artifactVersion: 2,
            replyTo: v2.event.eventId,
            attempt: 1,
            data: { artifactVersion: 2, note: '看过了' },
        });
        const approvedAgain = await service.approve({ delegationId, actorTaskId: 'task:p' });
        expect(approvedAgain.created).toBe(false);
        expect(approvedAgain.event.eventId).toBe(approved.event.eventId);
        expect(notifiedChild).toHaveLength(1);

        // 授权合入：同 attempt + 版本只允许一次，重复调用幂等（不重复通知子）
        const mergeAuth = await service.authorizeMerge({ delegationId, actorTaskId: 'task:p' });
        expect(mergeAuth.created).toBe(true);
        expect(mergeAuth.event).toMatchObject({
            kind: 'merge-authorized',
            artifactVersion: 2,
            replyTo: v2.event.eventId,
            attempt: 1,
        });
        expect(notifiedChild).toHaveLength(2);
        expect(notifiedChild[1]).toContain('授权合入');
        const mergeAuthAgain = await service.authorizeMerge({ delegationId, actorTaskId: 'task:p' });
        expect(mergeAuthAgain.created).toBe(false);
        expect(mergeAuthAgain.event.eventId).toBe(mergeAuth.event.eventId);
        expect(notifiedChild).toHaveLength(2);

        // 子回执合入：replyTo 指向授权指令 → artifactVersion 自动继承；attempt 一致
        const merged = await service.report({
            childTaskId: childId,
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
            service.report({ childTaskId: childId, kind: 'merged', eventId: 'merged-no-version' }),
            'delegation/artifact-version-required',
        );

        // 父回收：幂等；委派收口（active → settled）；通知子；回收后不再接受新指令
        const reclaimed = await service.reclaim({ delegationId, actorTaskId: 'task:p', note: '核对主线' });
        expect(reclaimed.created).toBe(true);
        expect(reclaimed.event).toMatchObject({
            kind: 'reclaimed',
            artifactVersion: 2,
            attempt: 1,
            data: { artifactVersion: 2, note: '核对主线' },
        });
        expect(reclaimed.delegation.status).toBe('settled');
        expect(notifiedChild).toHaveLength(3);
        expect(notifiedChild[2]).toContain('回收');
        const reclaimedAgain = await service.reclaim({ delegationId, actorTaskId: 'task:p' });
        expect(reclaimedAgain.created).toBe(false);
        expect(notifiedChild).toHaveLength(3);
        await expectCode(service.authorizeMerge({ delegationId, actorTaskId: 'task:p' }), 'delegation/reclaimed');
        await expectCode(
            service.reject({ delegationId, actorTaskId: 'task:p', reason: '再改' }),
            'delegation/reclaimed',
        );
        await expectCode(service.approve({ delegationId, actorTaskId: 'task:p' }), 'delegation/reclaimed');

        // 全部事件都带 eventId / delegationId / kind / attempt / at；父指令与子回执同表可查
        const events = await service.events(delegationId);
        expect(events.length).toBeGreaterThanOrEqual(8);
        for (const event of events) {
            expect(event.eventId).toBeTruthy();
            expect(event.delegationId).toBe(delegationId);
            expect(event.parentTaskId).toBe('task:p');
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
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        await subagent.settle({ id: childId, outcome: { status: 'completed', summary: 'v1' } });
        expect(store.rows[0]?.status).toBe('settled');
        expect(store.rows[0]?.revision).toBeGreaterThan(1);
        let events = await service.events(delegation.id);
        const settled1 = events.filter((event) => event.kind === 'settled');
        expect(settled1).toHaveLength(1);
        expect(settled1[0]).toMatchObject({ artifactVersion: 1, attempt: 1 });

        await service.reject({ delegationId: delegation.id, actorTaskId: 'task:p', reason: '再改' });
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 2 });
        // 下层 subagent 记录已是终态 → 直接落委派侧结算回执（不再重复触发下层事件）
        const again = await service.settle({ childTaskId: childId, outcome: { status: 'completed', summary: 'v2' } });
        expect(again?.status).toBe('settled');
        events = await service.events(delegation.id);
        const settled = events.filter((event) => event.kind === 'settled');
        expect(settled).toHaveLength(2);
        expect(settled.map((event) => event.artifactVersion)).toEqual([1, 2]);
        expect(settled.map((event) => event.attempt)).toEqual([1, 1]);
        // 同版本再结算一次 → 幂等，不落新行
        await service.settle({ childTaskId: childId, outcome: { status: 'completed', summary: 'v2' } });
        events = await service.events(delegation.id);
        expect(events.filter((event) => event.kind === 'settled')).toHaveLength(2);
    });
});

describe('重放一致性机检（events 唯一真源 → 行上 status/summary 是投影缓存）', () => {
    it('复核闭环全链路：每一步事件重放结果 == 行上 status/summary（无漂移）', async () => {
        const { service, store } = setup();
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'replay-1',
            title: '子任务',
            prompt: 'go',
        });
        const id = delegated.delegation.id;
        const childId = delegated.childTaskId as string;
        const expectConsistent = async (): Promise<void> => {
            for (const row of store.rows) {
                const events = await service.events(row.id);
                expect(replayDrift(row, events)).toBeNull();
            }
        };
        // delegate 后（active，无事件）→ 跳过推导；不会误报
        await expectConsistent();
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        await expectConsistent();
        await service.reject({ delegationId: id, actorTaskId: 'task:p', reason: '再改' });
        await expectConsistent();
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 2 });
        await service.approve({ delegationId: id, actorTaskId: 'task:p', artifactVersion: 2 });
        const authorized = await service.authorizeMerge({ delegationId: id, actorTaskId: 'task:p' });
        await expectConsistent();
        await service.report({
            childTaskId: childId,
            kind: 'merged',
            artifactVersion: 2,
            replyTo: authorized.event.eventId,
        });
        // 回收 → 行上 settled；重放也必须得 settled
        await service.reclaim({ delegationId: id, actorTaskId: 'task:p' });
        expect(store.rows[0]?.status).toBe('settled');
        await expectConsistent();
    });

    it('结算 → 打回 → 再结算：summary 跟着最后一条结算回执；人为制造漂移能被 replayDrift 抓到', async () => {
        const { service, subagent, store } = setup();
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'replay-2',
            title: '子任务',
            prompt: 'go',
        });
        const id = delegated.delegation.id;
        const childId = delegated.childTaskId as string;
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        await subagent.settle({ id: childId, outcome: { status: 'completed', summary: 'v1 完成' } });
        let events = await service.events(id);
        expect(replayDrift(store.rows[0] as DelegationRow, events)).toBeNull();
        expect(replayDelegationStatus(store.rows[0] as DelegationRow, events)).toMatchObject({
            status: 'settled',
            summary: 'v1 完成',
            derived: true,
        });
        await service.reject({ delegationId: id, actorTaskId: 'task:p', reason: '再审' });
        events = await service.events(id);
        expect(replayDelegationStatus(store.rows[0] as DelegationRow, events).status).toBe('active');
        expect(replayDrift(store.rows[0] as DelegationRow, events)).toBeNull();
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 2 });
        await service.settle({ childTaskId: childId, outcome: { status: 'completed', summary: 'v2 完成' } });
        events = await service.events(id);
        expect(replayDelegationStatus(store.rows[0] as DelegationRow, events)).toMatchObject({
            status: 'settled',
            summary: 'v2 完成',
        });
        expect(replayDrift(store.rows[0] as DelegationRow, events)).toBeNull();
        // 人为把行上缓存拨错 → 机检必须报飘（证明它不是空转）
        (store.rows[0] as DelegationRow).status = 'active';
        const drift = replayDrift(store.rows[0] as DelegationRow, events);
        expect(drift).not.toBeNull();
        expect(drift?.status).toContain('replay=settled');
    });
});

describe('委派 pending 读口（一次看全：委派 + 待处理回执 + nextActions）', () => {
    const start = async (service: ReturnType<typeof createDelegationService>) => {
        const delegated = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'pending-1',
            title: '子任务',
            prompt: 'go',
        });
        return { delegation: delegated.delegation, childId: delegated.childTaskId as string };
    };

    it('请审 → 通过 → 授权 → 合入 → 回收：每一步 nextActions / nextActionText / pendingEvents 跟着变', async () => {
        const { service } = setup();
        const { delegation, childId } = await start(service);
        const id = delegation.id;
        let view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items).toHaveLength(1);
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('尚未回报');
        expect(view.events).toEqual([]);

        const review = await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.latestReceipt?.eventId).toBe(review.event.eventId);
        expect(view.items[0]?.pendingEvents.map((event) => event.eventId)).toEqual([review.event.eventId]);
        expect(view.items[0]?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
        expect(view.items[0]?.nextActionText).toContain('v1');
        expect(view.items[0]?.artifactVersion).toBe(1);
        expect(view.events).toHaveLength(1);
        expect(view.cursor).toBe(review.event.seq);

        await service.approve({ delegationId: id, actorTaskId: 'task:p', artifactVersion: 1 });
        view = await service.pending({ parentTaskId: 'task:p' });
        // 父已通过：pendingEvents 清空（最后一条父指令之后没有新回执），但 nextActions 给出下一步
        expect(view.items[0]?.pendingEvents).toEqual([]);
        expect(view.items[0]?.nextActions).toEqual(['authorizeMerge', 'reject']);
        expect(view.items[0]?.nextActionText).toContain('已复核通过');

        const auth = await service.authorizeMerge({ delegationId: id, actorTaskId: 'task:p' });
        view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('等子回执 merged');

        await service.report({
            childTaskId: childId,
            kind: 'merged',
            artifactVersion: 1,
            replyTo: auth.event.eventId,
        });
        view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.latestReceipt?.kind).toBe('merged');
        expect(view.items[0]?.nextActions).toEqual(['reclaim']);
        expect(view.items[0]?.nextActionText).toContain('reclaim');

        await service.reclaim({ delegationId: id, actorTaskId: 'task:p' });
        view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('已由父任务回收');
    });

    it('打回后 pending 刷新（F2）：nextActions 清空 + 文案「已打回，等子返工」；子提交 v2 请审后恢复动作', async () => {
        const { service } = setup();
        const { delegation, childId } = await start(service);
        const id = delegation.id;
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 1 });
        await service.reject({ delegationId: id, actorTaskId: 'task:p', reason: '补用例', artifactVersion: 1 });
        let view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual([]);
        expect(view.items[0]?.nextActionText).toContain('已打回');
        expect(view.items[0]?.nextActionText).toContain('v1');
        // 子返工后提交 v2 请审 → 动作恢复
        await service.report({ childTaskId: childId, kind: 'review-request', artifactVersion: 2 });
        view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items[0]?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);
        expect(view.items[0]?.nextActionText).toContain('v2');
    });

    it('blocked / 结算 回执：nextActions = reject/reclaim 与 reclaim；多个委派各自独立、按父筛', async () => {
        const { service, subagent } = setup();
        const a = await service.delegate({ parentTaskId: 'task:p', requestId: 'p-a', title: 'A', prompt: 'go' });
        const b = await service.delegate({ parentTaskId: 'task:p', requestId: 'p-b', title: 'B', prompt: 'go' });
        await service.report({ childTaskId: a.childTaskId as string, kind: 'blocked', data: { reason: '等接口' } });
        await service.report({ childTaskId: b.childTaskId as string, kind: 'review-request', artifactVersion: 1 });
        let view = await service.pending({ parentTaskId: 'task:p' });
        expect(view.items).toHaveLength(2);
        const itemA = view.items.find((item) => item.delegation.id === a.delegation.id);
        const itemB = view.items.find((item) => item.delegation.id === b.delegation.id);
        expect(itemA?.nextActions).toEqual(['reject', 'reclaim']);
        expect(itemA?.nextActionText).toContain('阻塞');
        expect(itemB?.nextActions).toEqual(['approve', 'reject', 'authorizeMerge']);

        await subagent.settle({ id: b.childTaskId as string, outcome: { status: 'completed', summary: '做完' } });
        view = await service.pending({ parentTaskId: 'task:p' });
        const itemBSettled = view.items.find((item) => item.delegation.id === b.delegation.id);
        expect(itemBSettled?.latestReceipt?.kind).toBe('settled');
        expect(itemBSettled?.nextActions).toEqual(['reclaim']);

        // 别的父任务看不到这两条
        const other = await service.pending({ parentTaskId: 'task:other' });
        expect(other.items).toEqual([]);
        expect(other.events).toEqual([]);
    });
});

describe('委派收口：收口钩子（worker 租约 release / revoke）', () => {
    it('子回报 merged / 父 reclaim → onConcluded；重复调用不重复触发', async () => {
        const { service, concluded } = setup();
        const d = await service.delegate({ parentTaskId: 'task:p', requestId: 'req-hook', title: '子', prompt: '做' });
        const delegationId = d.delegation.id;
        const childTaskId = d.childTaskId as string;
        await service.report({ childTaskId, kind: 'review-request', artifactVersion: 1 });
        const auth = await service.authorizeMerge({ delegationId, actorTaskId: 'task:p', artifactVersion: 1 });
        // 打回（子返工）：只回 active + 通知子；不触发收口
        await service.reject({ delegationId, actorTaskId: 'task:p', reason: '再改', artifactVersion: 1 });
        // 子回报 merged → onConcluded(merged)
        await service.report({ childTaskId, kind: 'merged', replyTo: auth.event.eventId });
        expect(concluded.at(-1)).toEqual({ cause: 'merged', childTaskId });
        // 父 reclaim → onConcluded(reclaimed)
        await service.reclaim({ delegationId, actorTaskId: 'task:p' });
        expect(concluded.at(-1)).toEqual({ cause: 'reclaimed', childTaskId });
        // 重复报告 / 重复回收：幂等，不重复触发钩子
        const count = concluded.length;
        await service.report({ childTaskId, kind: 'merged', replyTo: auth.event.eventId });
        await service.reclaim({ delegationId, actorTaskId: 'task:p' });
        expect(concluded.length).toBe(count);
    });

    it('子结算（settled / failed / stopped）→ onConcluded 带状态', async () => {
        const { service, subagent, concluded } = setup();
        const d = await service.delegate({ parentTaskId: 'task:p', requestId: 'req-hook2', title: '子2', prompt: '做' });
        const childTaskId = d.childTaskId as string;
        await subagent.settle({ id: childTaskId, outcome: { status: 'completed', summary: '做完' } });
        expect(concluded.at(-1)).toEqual({ cause: 'settled', childTaskId });

        const d2 = await service.delegate({ parentTaskId: 'task:p', requestId: 'req-hook3', title: '子3', prompt: '做' });
        const child2 = d2.childTaskId as string;
        await service.settle({ childTaskId: child2, outcome: { status: 'failed', summary: '炸了' } });
        expect(concluded.at(-1)).toEqual({ cause: 'failed', childTaskId: child2 });
    });
});
