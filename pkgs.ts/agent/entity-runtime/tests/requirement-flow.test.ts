// requirement-flow.test.ts —— 批次类型 + flow 打勾态（批 22，2026-12-23）。
//
// 锁：
//   · work_batches.type / flow 读写往返；旧批 type null 不挡验收；
//   · flow 派生视图（步骤 / 当前步 / done）与验收闸门（flow 未全 done 拒收，全 done 才过）；
//   · batch 工具：create 缺省 type=dev，可带 type；action=step 标 done / 回退；未知步骤报错。

import { describe, expect, it } from 'vitest';

import {
    batchFlowView,
    defaultFlowsConfig,
    deriveBatchStatus,
    flowResetsOnTypeChange,
    gatePendingSteps,
    rejectFlowState,
    rejectTargets,
    skipFlowState,
    statusWithFlow,
} from '@diy-agent/protocol';
import { batchesContextValue } from '@diy-agent/work';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function setup(taskId = 't1') {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: taskId,
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    });
    const flows = defaultFlowsConfig();
    const tools = buildWorkTools({ requirements: { store, taskId, flows: () => flows } });
    const req = store.saveRequirement({ taskId, requirement: '要做的事', status: 'done' });
    return { store, taskId, flows, tools, req };
}

const exec = async (tools: ReturnType<typeof buildWorkTools>, name: string, input: unknown): Promise<unknown> =>
    (tools[name] as unknown as Executable).execute(input);

describe('批次类型 + flow', () => {
    it('store：type / flow 往返；旧批 type = null；未设 flow = null', () => {
        const { store, taskId } = setup();
        const old = store.saveBatch({ taskId, title: '旧批' });
        expect(old.type).toBeNull();
        expect(old.flow).toBeNull();
        const created = store.saveBatch({ taskId, title: '新批', type: 'dev' });
        expect(created.type).toBe('dev');
        const marked = store.saveBatch({
            taskId,
            id: created.id,
            flow: { steps: { dev: { done: true, at: 123 } } },
        });
        expect(marked.flow).toEqual({ steps: { dev: { done: true, at: 123 } } });
        const reread = store.batchOf(taskId, created.id);
        expect(reread?.type).toBe('dev');
        expect(reread?.flow).toEqual({ steps: { dev: { done: true, at: 123 } } });
        // 不适用（skipped）也原样往返
        const skippedSaved = store.saveBatch({
            taskId,
            id: created.id,
            flow: { steps: { dev: { done: false, skipped: true, at: 321 } } },
        });
        expect(store.batchOf(taskId, created.id)?.flow).toEqual({
            steps: { dev: { done: false, skipped: true, at: 321 } },
        });
        expect(skippedSaved.flow?.steps['dev']?.skipped).toBe(true);
        // 批 22 / u85：换到另一个 flow 模板要清旧勾（判据在 protocol；上层批次入口按它传 flow: null）
        expect(flowResetsOnTypeChange(defaultFlowsConfig(), 'dev', 'bug')).toBe(true);
        expect(flowResetsOnTypeChange(defaultFlowsConfig(), 'dev', 'dev')).toBe(false);
        expect(flowResetsOnTypeChange(defaultFlowsConfig(), null, 'bug')).toBe(true);
        const changed = store.saveBatch({ taskId, id: created.id, type: 'bug', flow: null });
        expect(changed.flow).toBeNull();
        expect(batchFlowView(defaultFlowsConfig(), changed).steps.map((step) => step.done)).toEqual([
            false,
            false,
            false,
            false,
            false,
        ]);
    });

    it('派生视图：有 flow → steps / current / done；普通聊天类型 → 无 flow 直接 done', () => {
        const flows = defaultFlowsConfig();
        const dev = batchFlowView(flows, { type: 'dev', flow: { steps: { dev: { done: true, at: 5 } } } });
        expect(dev.type).toEqual({ id: 'dev', name: '需求开发' });
        expect(dev.flow).toEqual({ id: 'dev', name: '需求开发' });
        expect(dev.total).toBe(5);
        expect(dev.doneCount).toBe(1);
        expect(dev.current).toBe('verify');
        expect(dev.done).toBe(false);
        const chat = batchFlowView(flows, { type: 'chat', flow: null });
        expect(chat.flow).toBeNull();
        expect(chat.done).toBe(true);
        expect(chat.steps).toEqual([]);
        const legacy = batchFlowView(flows, { type: null, flow: null });
        expect(legacy.type).toBeNull();
        expect(legacy.done).toBe(true);
    });

    it('验收闸门：flow 未全 done 拒收（说差哪步）；全 done 才收；旧批 / 普通聊天不受影响', () => {
        const { store, taskId, req } = setup();
        const flows = defaultFlowsConfig();
        const batch = store.saveBatch({ taskId, title: '开发批', type: 'dev', requirements: [req.id] });
        expect(() => store.acceptBatch(taskId, batch.id, flows)).toThrow(/flow 还没走完：开发、自审/);
        store.saveBatch({
            taskId,
            id: batch.id,
            flow: {
                steps: {
                    dev: { done: true, at: 1 },
                    verify: { done: true, at: 2 },
                    review: { done: true, at: 3 },
                    pr: { done: true, at: 4 },
                    merge: { done: true, at: 5 },
                },
            },
        });
        const accepted = store.acceptBatch(taskId, batch.id, flows);
        expect(accepted.batch.status).toBe('closed');

        // 旧批（type null）：即使传了 flows 也不被 flow 闸门挡
        const req2 = store.saveRequirement({ taskId, requirement: '旧批需求', status: 'done' });
        const old = store.saveBatch({ taskId, title: '旧批', requirements: [req2.id] });
        expect(store.acceptBatch(taskId, old.id, flows).batch.status).toBe('closed');

        // 普通聊天类型（flowId null）：无 flow、不挡
        const req3 = store.saveRequirement({ taskId, requirement: '聊天批需求', status: 'done' });
        const chat = store.saveBatch({ taskId, title: '聊天批', type: 'chat', requirements: [req3.id] });
        const chatView = batchFlowView(flows, chat);
        expect(chatView.flow).toBeNull();
        expect(store.acceptBatch(taskId, chat.id, flows).batch.status).toBe('closed');
    });

    it('batch 工具：create 缺省 type=dev / 可指定；action=step 只能按顺序标当前步；action=reject 一次打回（级联清勾 + 留痕）', async () => {
        const { tools, store, taskId, req } = setup();
        const schema = (tools['batch'] as unknown as { inputSchema: { shape: { action: { options: string[] } } } }).inputSchema;
        expect(schema.shape.action.options).toContain('step');
        expect(schema.shape.action.options).toContain('reject');

        const created = (await exec(tools, 'batch', { action: 'create', title: '开发批', requirements: [req.id] })) as {
            id: string;
            type?: string;
            typeName?: string;
            flow?: { id: string; steps: Array<{ id: string; done: boolean }>; current: string | null; done: boolean };
        };
        expect(created.type).toBe('dev');
        expect(created.typeName).toBe('需求开发');
        expect(created.flow?.steps).toHaveLength(5);
        expect(created.flow?.current).toBe('dev');
        expect(created.flow?.done).toBe(false);

        const chat = (await exec(tools, 'batch', { action: 'create', title: '聊', type: 'chat' })) as {
            id: string;
            type?: string;
            flow?: unknown;
        };
        expect(chat.type).toBe('chat');
        expect(chat.flow).toBeUndefined();
        await expect(
            exec(tools, 'batch', { action: 'create', title: '坏', type: 'missing' }),
        ).rejects.toThrow(/批次类型不存在/);

        const step = (await exec(tools, 'batch', { action: 'step', batch: created.id, step: 'dev' })) as {
            flow?: { steps: Array<{ id: string; done: boolean }>; current: string | null };
        };
        expect(step.flow?.steps.find((item) => item.id === 'dev')?.done).toBe(true);
        expect(step.flow?.current).toBe('verify');
        expect(store.batchOf(taskId, created.id)?.flow?.steps['dev']?.done).toBe(true);

        // 跳步：不是当前步 → 报错并指路 reject
        await expect(
            exec(tools, 'batch', { action: 'step', batch: created.id, step: 'review' }),
        ).rejects.toThrow(/不是当前步（当前步是「自审」）/);
        // 回退不走 step（done: false）→ 报错并指路 reject
        await expect(
            exec(tools, 'batch', { action: 'step', batch: created.id, step: 'dev', done: false }),
        ).rejects.toThrow(/action="reject"/);
        // 未知步骤 / 无 flow
        await expect(
            exec(tools, 'batch', { action: 'step', batch: created.id, step: 'nope' }),
        ).rejects.toThrow(/没有步骤 nope/);
        await expect(exec(tools, 'batch', { action: 'step', batch: chat.id, step: 'dev' })).rejects.toThrow(/没有 flow/);

        // reject：打回到 dev —— 先推进到 verify 已 done，再打回（级联清掉 verify 的勾）
        await exec(tools, 'batch', { action: 'step', batch: created.id, step: 'verify' });
        const rejected = (await exec(tools, 'batch', {
            action: 'reject',
            batch: created.id,
            to: 'dev',
            reason: '方向不对重做',
        })) as {
            status: string;
            flow?: { current: string | null; steps: Array<{ id: string; done: boolean }>; reject?: { to: string; from: string | null; reason?: string; by?: string } };
        };
        expect(rejected.flow?.current).toBe('dev');
        expect(rejected.flow?.steps.every((item) => !item.done)).toBe(true);
        expect(rejected.flow?.reject).toMatchObject({ to: 'dev', from: 'review', reason: '方向不对重做', by: 'bot' });
        // 打回后需求仍 done，但批状态归「进行中」（flow 没走完不算待验收）
        expect(rejected.status).toBe('in_progress');
        // 落库留痕（store 读回归同一份）
        expect(store.batchOf(taskId, created.id)?.flow?.reject?.to).toBe('dev');

        // reject 校验：未知目标 / 无 flow / 缺 to
        await expect(
            exec(tools, 'batch', { action: 'reject', batch: created.id, to: 'nope' }),
        ).rejects.toThrow(/没有步骤 nope/);
        await expect(exec(tools, 'batch', { action: 'reject', batch: chat.id, to: 'dev' })).rejects.toThrow(/没有 flow/);
        await expect(exec(tools, 'batch', { action: 'reject', batch: created.id })).rejects.toThrow(/reject 要给 to/);
    });

    it('不适用（skip）与末步闸门（批 22 / u85）：skip 当前步不挡验收；验收自动补勾末步', async () => {
        const { store, taskId, flows, tools, req } = setup();
        const created = (await exec(tools, 'batch', {
            action: 'create',
            title: '跳步批',
            requirements: [req.id],
        })) as { id: string };

        const skipped = (await exec(tools, 'batch', { action: 'skip', batch: created.id, step: 'dev' })) as {
            flow?: { current: string | null; steps: Array<{ id: string; done: boolean; skipped?: boolean }> };
        };
        const devStep = skipped.flow?.steps.find((step) => step.id === 'dev');
        expect(devStep?.done).toBe(false);
        expect(devStep?.skipped).toBe(true);
        expect(skipped.flow?.current).toBe('verify');
        expect(store.batchOf(taskId, created.id)?.flow?.steps['dev']?.skipped).toBe(true);

        // 非当前步 / 无 flow 跳步 → 报错
        await expect(
            exec(tools, 'batch', { action: 'skip', batch: created.id, step: 'merge' }),
        ).rejects.toThrow(/不是当前步/);
        const chat = (await exec(tools, 'batch', { action: 'create', title: '聊', type: 'chat' })) as { id: string };
        await expect(exec(tools, 'batch', { action: 'skip', batch: chat.id, step: 'dev' })).rejects.toThrow(/没有 flow/);

        // skip 掉的步骤不算闸门待补（gatePendingSteps）；末步不看闸门
        expect(
            gatePendingSteps(
                batchFlowView(flows, {
                    type: 'dev',
                    flow: { steps: { dev: { done: false, skipped: true, at: 1 } } },
                }),
            ).map((step) => step.id),
        ).toEqual(['verify', 'review', 'pr']);
        expect(skipFlowState({ steps: {} }, 'dev', 5).steps['dev']).toEqual({
            done: false,
            skipped: true,
            at: 5,
        });

        // 把除末步（merge）外全跳过：闸门放行；验收自动把末步补勾并收批
        for (const step of ['verify', 'review', 'pr']) {
            await exec(tools, 'batch', { action: 'skip', batch: created.id, step });
        }
        const accepted = store.acceptBatch(taskId, created.id, flows);
        expect(accepted.batch.status).toBe('closed');
        expect(accepted.batch.flow?.steps['merge']).toMatchObject({ done: true });
    });

    it('换类型（batch 工具）：换到另一个 flow 模板时清掉旧打勾', async () => {
        const { tools, store, taskId, req } = setup();
        const created = (await exec(tools, 'batch', {
            action: 'create',
            title: '开发批',
            requirements: [req.id],
        })) as { id: string };
        await exec(tools, 'batch', { action: 'step', batch: created.id, step: 'dev' });
        expect(store.batchOf(taskId, created.id)?.flow?.steps['dev']?.done).toBe(true);

        const switched = (await exec(tools, 'batch', { action: 'update', batch: created.id, type: 'bug' })) as {
            next?: string;
            flow?: { steps: Array<{ id: string; done: boolean }>; current: string | null };
        };
        expect(switched.next).toMatch(/旧 flow 的步骤勾选已清空/);
        expect(switched.flow?.current).toBe('repro');
        expect(switched.flow?.steps.every((step) => !step.done)).toBe(true);
        expect(store.batchOf(taskId, created.id)?.flow).toBeNull();
    });

    it('打回语义：rejectFlowState 级联清 to 及之后（保留前面）；from = 打回前的当前步（全 done = null）', () => {
        const flows = defaultFlowsConfig();
        const full = {
            steps: {
                dev: { done: true, at: 1 },
                verify: { done: true, at: 2 },
                review: { done: true, at: 3 },
                pr: { done: true, at: 4 },
                merge: { done: true, at: 5 },
            },
        };
        const view = batchFlowView(flows, { type: 'dev', flow: full });
        expect(view.current).toBeNull();
        const next = rejectFlowState(full, view, 'review', 99, { reason: '评审没过', by: 'human' });
        // 前面（dev / verify）保留，review 及之后清掉
        expect(Object.keys(next.steps).sort()).toEqual(['dev', 'verify']);
        expect(next.reject).toEqual({ at: 99, from: null, to: 'review', reason: '评审没过', by: 'human' });
        // 再打一次：from = 当时当前步
        const mid = batchFlowView(flows, { type: 'dev', flow: next });
        expect(mid.current).toBe('review');
        expect(mid.reject?.to).toBe('review');
        const again = rejectFlowState(next, mid, 'dev', 100, { by: 'bot' });
        expect(again.steps).toEqual({});
        expect(again.reject).toEqual({ at: 100, from: 'review', to: 'dev', by: 'bot' });
        // 未知步骤报错（列出可用步骤）
        expect(() => rejectFlowState(full, view, 'nope', 1)).toThrow(/没有步骤 nope（可用：dev（开发）/);

        // u72：打回只能往回（当前步之前的阶段）；flow 全 done 时任意步
        expect(rejectTargets(view).map((step) => step.id)).toEqual(['dev', 'verify', 'review', 'pr', 'merge']);
        const partialFlow = { steps: { dev: { done: true, at: 1 } } };
        const partial = batchFlowView(flows, { type: 'dev', flow: partialFlow });
        expect(partial.current).toBe('verify');
        expect(rejectTargets(partial).map((step) => step.id)).toEqual(['dev']);
        // 当前在「自审」：不能打回到 PR（往前）也不能打回到自审自己
        expect(() => rejectFlowState(partialFlow, partial, 'pr', 5)).toThrow(
            /只能打回到更早的阶段（现在是「自审」，不能打回到「PR」）/,
        );
        expect(() => rejectFlowState(partialFlow, partial, 'verify', 5)).toThrow(/只能打回到更早的阶段/);
        // 第一步还没推进 → 没有可打回的目标
        expect(rejectTargets(batchFlowView(flows, { type: 'dev', flow: { steps: {} } }))).toEqual([]);
    });

    it('状态派生接上 flow：flow 没走完 → 进行中（不会出现待验收 + 当前阶段=开发）', () => {
        expect(deriveBatchStatus({ closed: false, requirementStatuses: ['done'], flowDone: false })).toBe('in_progress');
        expect(deriveBatchStatus({ closed: false, requirementStatuses: ['done'], flowDone: true })).toBe('awaiting_accept');
        expect(deriveBatchStatus({ closed: false, requirementStatuses: ['open'], flowDone: true })).toBe('in_progress');
        expect(deriveBatchStatus({ closed: false, requirementStatuses: [], flowDone: false })).toBe('not_started');
        expect(deriveBatchStatus({ closed: true, requirementStatuses: ['done'], flowDone: false })).toBe('closed');

        const flows = defaultFlowsConfig();
        const view = batchFlowView(flows, { type: 'dev', flow: { steps: { dev: { done: true, at: 1 } } } });
        expect(view.done).toBe(false);
        expect(statusWithFlow('awaiting_accept', view)).toBe('in_progress');
        expect(statusWithFlow('in_progress', view)).toBe('in_progress');
        expect(statusWithFlow('closed', view)).toBe('closed');
        // 无 flow（旧批 / chat 类型）：不动
        expect(statusWithFlow('awaiting_accept', batchFlowView(flows, { type: null, flow: null }))).toBe('awaiting_accept');

        // 上下文 vars.batches：同一份状态 + flow.reject 透出
        const ctx = batchesContextValue({
            requirements: [{ id: 'u1', requirement: '做一件事', status: 'done', seq: 1, number: 1 }],
            batches: [
                {
                    id: '1',
                    title: '开发批',
                    status: 'awaiting_accept',
                    type: 'dev',
                    flow: { steps: {}, reject: { at: 5, from: 'verify', to: 'dev', reason: '返工', by: 'bot' } },
                    requirements: ['u1'],
                    plan: '',
                    todos: [],
                    git: [],
                    notes: [],
                },
            ],
            flows,
        });
        expect(ctx?.['1']?.status).toBe('in_progress');
        expect(ctx?.['1']?.flow?.reject).toMatchObject({ from: 'verify', to: 'dev', reason: '返工' });
        // u74：flow 步骤带 hint 原文（模型靠它知道当前步要做到啥）
        expect(ctx?.['1']?.flow?.steps.find((step) => step.id === 'dev')?.hint).toContain('按需求完成实现');
    });
});
