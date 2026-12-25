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
                parentRequirementId: input.parentRequirementId ?? null,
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
            spawned.push({ childId: id, parentId: parent.id });
            armed.push({ delegationId });
            // 模拟组合根适配器回写 work_delegations（childTaskId / active）
            await store.updateDelegation(delegationId, {
                childTaskId: id,
                childBatchId: `batch-${String(seq)}`,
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
    serviceRef = createDelegationService({
        subagent,
        store,
        snapshot,
        notifyParent: ({ text }) => {
            notified.push(text);
        },
    });
    return { store, snapshot, subagent, service: serviceRef, context, recorder, events, notified };
}

describe('委派 delegate（幂等 + 绑定）', () => {
    it('同一个 (parentTaskId, requestId) 再 delegate 一次：不建第二个子，返回已存在记录', async () => {
        const { service, store, recorder } = setup();
        const first = await service.delegate({
            parentTaskId: 'task:p',
            parentBatchId: 'b1',
            parentRequirementId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: '做一件事',
            requirements: ['a'],
        });
        expect(first.created).toBe(true);
        expect(first.childTaskId).toBe('child-1');
        expect(first.childBatchId).toBe('batch-1');
        expect(recorder.spawned).toHaveLength(1);

        const second = await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-1',
            title: '子任务（重复调用）',
            prompt: '再做一次',
            requirements: ['a'],
        });
        expect(second.created).toBe(false);
        expect(second.childTaskId).toBe('child-1');
        expect(store.rows).toHaveLength(1);
        expect(recorder.spawned).toHaveLength(1);
        expect(store.rows[0]?.parentRequirementId).toBe('u1');
        expect(store.rows[0]?.status).toBe('active');
    });

    it('策略拒绝（父子深度超限）→ delegate 抛出，委派记录标 failed 且不留子', async () => {
        const store = memoryStore();
        const snapshot = createDelegationSnapshot();
        const recorder = makeAdapter(store);
        const subagent = createSubagentService({
            adapter: recorder.adapter,
            policy: createDelegationPolicy({
                store,
                depthOf: () => 2, // 父在深度 2 → 再派超 maxDepth=2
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
                requirements: ['a'],
            }),
        ).rejects.toThrow(/树深超过上限/);
        expect(recorder.spawned).toHaveLength(0);
        expect(store.rows[0]?.status).toBe('failed');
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
            parentRequirementId: 'u1',
            requestId: 'req-1',
            title: '子任务',
            prompt: 'go',
            requirements: ['a'],
        });
        const childExt = context.taskExtensions('child-1');
        expect(childExt?.['parent']).toBe('task:p');
        expect(childExt?.['parentBatch']).toBe('b1');
        expect(childExt?.['parentRequirement']).toBe('u1');
        expect(childExt?.['attempt']).toBe(1);

        const parentExt = context.taskExtensions('task:p');
        expect(parentExt?.['children']).toEqual([
            { taskId: 'child-1', batchId: 'batch-1', requirementId: 'u1', status: 'active', attempt: 1 },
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
            requirements: ['a'],
        });
        expect(context.resolveTargetOf('child-1', 'parent')).toBe('task:p');
        expect(context.resolveTargetOf('task:p', 'child')).toBe('child-1');
        expect(context.resolveTargetOf('task:p', 'unknown')).toBeUndefined();
        await service.delegate({
            parentTaskId: 'task:p',
            requestId: 'req-2',
            title: '子 2',
            prompt: 'go',
            requirements: ['b'],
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
            requirements: ['a'],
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
            requirements: ['a'],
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
        expect(notified[0]).toContain('不会自动改父需求状态');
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
            requirements: ['a'],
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
            requirements: ['a'],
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
            requirements: ['a'],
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
