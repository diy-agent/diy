// requirement-flow.test.ts —— task 级工作流（批 24，2026-12-24 定稿 §7）。
//
// 锁：
//   · 批只记当前阶段 `{ current }`（stageId | __assess__ | null）：store 往返 + moveBatchFlow 落事件；
//   · 视图（batchFlowView）/ 验收闸（current === null）/ 状态派生（flow 没走完 → 进行中）；
//   · transitionFlow：advance / skip / reject（只能往回）/ assess；
//   · batch 工具：create 带首阶段、advance / skip / reject / assess 各落一条 bot 事件；
//   · 普通需求态（task.flowId = null）建无 flow 批；自动挡 batch accept；上下文 vars.batches 带 flow 视图。

import { describe, expect, it } from 'vitest';

import {
    ASSESS_STAGE,
    batchFlowView,
    defaultFlowCatalog,
    deriveBatchStatus,
    flowGateError,
    legacyToCatalog,
    legacyTypeToFlowMap,
    parseBatchFlowState,
    rejectTargets,
    statusWithFlow,
    transitionFlow,
} from '@diy-agent/protocol';
import { batchesContextValue } from '@diy-agent/work';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function setup(taskFlowId: string | null = 'dev', taskId = 't1', approvalMode: 'auto' | 'human' = 'auto') {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: taskId,
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        flowId: taskFlowId,
    });
    const catalog = defaultFlowCatalog();
    const tools = buildWorkTools({
        requirements: { store, taskId, catalog: () => catalog, taskFlowId: () => taskFlowId, approvalMode: () => approvalMode },
    });
    const req = store.saveRequirement({ taskId, requirement: '要做的事', status: 'done' });
    return { store, taskId, catalog, tools, req };
}

const exec = async (tools: ReturnType<typeof buildWorkTools>, name: string, input: unknown): Promise<unknown> =>
    (tools[name] as unknown as Executable).execute(input);

describe('批 24：task 级工作流 + 批只记当前阶段', () => {
    it('store：flow 只存 { current }，往返一致；parseBatchFlowState 容错旧形状', () => {
        const { store, taskId } = setup();
        const created = store.saveBatch({ taskId, title: '批', flow: { current: 'dev' } });
        expect(created.flow).toEqual({ current: 'dev' });
        expect(store.batchOf(taskId, created.id)?.flow).toEqual({ current: 'dev' });
        expect(parseBatchFlowState(JSON.stringify({ current: null }))).toEqual({ current: null });
        expect(parseBatchFlowState(JSON.stringify({ steps: { dev: { done: true } } }))).toBeNull();
        expect(parseBatchFlowState('not json')).toBeNull();
    });

    it('batchFlowView：步骤按 current 位置派生 done / current / pending；未知阶段视作待评估', () => {
        const catalog = defaultFlowCatalog();
        const view = batchFlowView(catalog, 'dev', { current: 'verify' });
        expect(view.flow).toEqual({ id: 'dev', name: '需求开发' });
        expect(view.spec).toEqual({ id: 'default', name: '默认规范' });
        expect(view.steps.map((step) => step.state)).toEqual(['done', 'current', 'pending', 'pending', 'pending']);
        expect(view.done).toBe(false);
        expect(view.doneCount).toBe(1);
        expect(view.current).toBe('verify');

        const done = batchFlowView(catalog, 'dev', { current: null });
        expect(done.done).toBe(true);
        expect(done.doneCount).toBe(5);
        expect(done.steps.every((step) => step.state === 'done')).toBe(true);

        const assess = batchFlowView(catalog, 'dev', { current: 'ghost' });
        expect(assess.assess).toBe(true);
        expect(assess.current).toBe(ASSESS_STAGE);
        expect(assess.done).toBe(false);

        const plain = batchFlowView(catalog, null, { current: 'dev' });
        expect(plain.flow).toBeNull();
        expect(plain.done).toBe(true);
        expect(flowGateError(plain)).toBeUndefined();
    });

    it('验收闸：flow 侧只认 current === null（阶段未走完 / 待评估都挡）', () => {
        const catalog = defaultFlowCatalog();
        const midway = batchFlowView(catalog, 'dev', { current: 'verify' });
        expect(flowGateError(midway)).toContain('flow 还没走完');
        expect(flowGateError(midway)).toContain('自审');
        const assess = batchFlowView(catalog, 'dev', { current: ASSESS_STAGE });
        expect(flowGateError(assess)).toContain('待评估');
        expect(flowGateError(batchFlowView(catalog, 'dev', { current: null }))).toBeUndefined();
        expect(statusWithFlow('awaiting_accept', midway)).toBe('in_progress');
        expect(statusWithFlow('awaiting_accept', batchFlowView(catalog, 'dev', { current: null }))).toBe(
            'awaiting_accept',
        );
        expect(deriveBatchStatus({ closed: false, requirementStatuses: ['done'], flowDone: false })).toBe('in_progress');
    });

    it('transitionFlow：advance / skip 到下一阶段（末阶段 → null）；reject 只能往回；assess 待评估才可', () => {
        const flow = defaultFlowCatalog().flows[0]!;
        expect(transitionFlow(flow, { current: 'dev' }, 'advance')).toBe('verify');
        expect(transitionFlow(flow, { current: 'verify' }, 'skip')).toBe('review');
        expect(transitionFlow(flow, { current: 'merge' }, 'advance')).toBeNull();
        expect(() => transitionFlow(flow, { current: null }, 'advance')).toThrow('已经走完');
        expect(transitionFlow(flow, { current: null }, 'reject', 'verify')).toBe('verify');
        expect(transitionFlow(flow, { current: 'review' }, 'reject', 'dev')).toBe('dev');
        expect(() => transitionFlow(flow, { current: 'dev' }, 'reject', 'pr')).toThrow('只能打回到更早');
        expect(() => transitionFlow(flow, { current: 'ghost' }, 'assess', 'dev')).not.toThrow();
        expect(transitionFlow(flow, { current: ASSESS_STAGE }, 'assess', 'review')).toBe('review');
        expect(() => transitionFlow(flow, { current: ASSESS_STAGE }, 'skip')).toThrow('待评估');
        expect(() => transitionFlow(flow, { current: 'dev' }, 'assess', 'dev')).toThrow('只有待评估');
        const view = batchFlowView(defaultFlowCatalog(), 'dev', { current: 'review' });
        expect(rejectTargets(view).map((step) => step.id)).toEqual(['dev', 'verify']);
    });

    it('执行事件补视图：reject → flowView.reject；skip → skipped；at = 离开/进入时刻', () => {
        const catalog = defaultFlowCatalog();
        const events = [
            { taskId: 't', batchId: '1', at: 100, kind: 'advance' as const, from: 'dev', to: 'verify', flowId: 'dev', by: 'bot' as const },
            { taskId: 't', batchId: '1', at: 200, kind: 'skip' as const, from: 'verify', to: 'review', flowId: 'dev', by: 'human' as const },
            {
                taskId: 't',
                batchId: '1',
                at: 300,
                kind: 'reject' as const,
                from: 'review',
                to: 'dev',
                flowId: 'dev',
                by: 'human' as const,
                reason: '重来',
            },
        ];
        const view = batchFlowView(catalog, 'dev', { current: 'dev' }, events);
        expect(view.current).toBe('dev');
        expect(view.steps[0]?.state).toBe('current');
        expect(view.steps[0]?.at).toBe(300);
        expect(view.steps[1]?.skipped).toBe(true);
        expect(view.steps[1]?.at).toBeNull();
        expect(view.reject).toEqual({ at: 300, from: 'review', to: 'dev', reason: '重来', by: 'human' });
    });

    it('store.moveBatchFlow：改 current + 追加一条执行事件（history 只追加，不改需求态）', () => {
        const { store, taskId, catalog } = setup();
        const batch = store.saveBatch({ taskId, title: '批', flow: { current: 'dev' } });
        const moved = store.moveBatchFlow(taskId, batch.id, 'advance', { by: 'human' }, { catalog, taskFlowId: 'dev' });
        expect(moved.flow).toEqual({ current: 'verify' });
        store.moveBatchFlow(taskId, batch.id, 'reject', { target: 'dev', reason: '复核', by: 'bot' }, { catalog, taskFlowId: 'dev' });
        const events = store.listFlowEvents(taskId, batch.id);
        expect(events.map((event) => event.kind)).toEqual(['advance', 'reject']);
        expect(events[1]).toMatchObject({ from: 'verify', to: 'dev', by: 'bot', reason: '复核', flowId: 'dev' });
        expect(store.listFlowEvents(taskId)).toHaveLength(2);
    });

    it('验收闸三闸联动：flow 走完（current null）+ 需求 done 才可收批', () => {
        const { store, taskId, catalog, req } = setup();
        const batch = store.saveBatch({ taskId, title: '批', requirements: [req.id], flow: { current: 'merge' } });
        expect(() => store.acceptBatch(taskId, batch.id, { catalog, taskFlowId: 'dev' })).toThrow('flow 还没走完');
        store.moveBatchFlow(taskId, batch.id, 'advance', { by: 'bot' }, { catalog, taskFlowId: 'dev' });
        expect(store.batchOf(taskId, batch.id)?.flow).toEqual({ current: null });
        const result = store.acceptBatch(taskId, batch.id, { catalog, taskFlowId: 'dev' });
        expect(result.batch.status).toBe('closed');
    });

    it('batch 工具：create 带首阶段；advance / skip / reject / assess 各落一条 bot 事件；普通聊天不能建批', async () => {
        const { store, tools, taskId } = setup();
        const created = (await exec(tools, 'batch', { action: 'create', title: '批 1' })) as {
            id: string;
            flow?: { current: string };
        };
        expect(created.flow?.current).toBe('dev');
        const advanced = (await exec(tools, 'batch', { action: 'advance', batch: created.id })) as {
            flow?: { current: string | null };
        };
        expect(advanced.flow?.current).toBe('verify');
        await expect(exec(tools, 'batch', { action: 'reject', batch: created.id, to: 'merge' })).rejects.toThrow(
            '只能打回到更早',
        );
        await exec(tools, 'batch', { action: 'skip', batch: created.id });
        const rejected = (await exec(tools, 'batch', { action: 'reject', batch: created.id, to: 'dev', reason: '重来' })) as {
            flow?: { current: string };
        };
        expect(rejected.flow?.current).toBe('dev');
        // 待评估 → assess
        store.saveBatch({ taskId, id: created.id, flow: { current: ASSESS_STAGE } });
        const assessed = (await exec(tools, 'batch', { action: 'assess', batch: created.id, to: 'pr' })) as {
            flow?: { current: string };
        };
        expect(assessed.flow?.current).toBe('pr');
        const events = store.listFlowEvents(taskId, created.id);
        expect(events.map((event) => event.kind)).toEqual(['advance', 'skip', 'reject', 'assess']);
        expect(events.every((event) => event.by === 'bot')).toBe(true);

        // 默认工作态：普通需求态（没选流）也能建批（不带 flow），推阶段才报错
        const plain = setup(null, 't2');
        const plainBatch = (await exec(plain.tools, 'batch', { action: 'create', title: '普通需求批' })) as {
            id: string;
            flow?: unknown;
        };
        expect(plainBatch.flow).toBeUndefined();
        await expect(exec(plain.tools, 'batch', { action: 'advance', batch: plainBatch.id })).rejects.toThrow('普通需求态');
    });

    it('自动挡（默认）：闸过了 batch action=accept 自行验收收批；人参与挡拒绝', async () => {
        const auto = setup('dev', 't-auto', 'auto');
        const created = (await exec(auto.tools, 'batch', {
            action: 'create',
            title: '自动验收批',
            requirements: [auto.req.id],
        })) as { id: string };
        for (let i = 0; i < 5; i += 1) await exec(auto.tools, 'batch', { action: 'advance', batch: created.id });
        const accepted = (await exec(auto.tools, 'batch', { action: 'accept', batch: created.id })) as { status?: string };
        expect(accepted.status).toBe('closed');
        expect(auto.store.batchOf(auto.taskId, created.id)?.status).toBe('closed');

        const human = setup('dev', 't-human', 'human');
        const hCreated = (await exec(human.tools, 'batch', {
            action: 'create',
            title: '人工验收批',
            requirements: [human.req.id],
        })) as { id: string };
        for (let i = 0; i < 5; i += 1) await exec(human.tools, 'batch', { action: 'advance', batch: hCreated.id });
        await expect(exec(human.tools, 'batch', { action: 'accept', batch: hCreated.id })).rejects.toThrow('人参与');
    });

    it('上下文 vars.batches：flow 视图带步骤 state / current / assess；旧配置拆目录与 type 映射', () => {
        const { req, taskId } = setup();
        const batch = { id: '1', title: '批', status: 'in_progress' as const, flow: { current: 'verify' }, requirements: [req.id], plan: '', todos: [], git: [], notes: [] };
        const value = batchesContextValue({
            requirements: [req],
            batches: [batch],
            catalog: defaultFlowCatalog(),
            taskFlowId: 'dev',
        });
        expect(value?.['1']?.flow?.current).toBe('verify');
        expect(value?.['1']?.flow?.steps.map((step) => step.state)).toEqual(['done', 'current', 'pending', 'pending', 'pending']);
        expect(value?.['1']?.flow?.done).toBe(false);

        const legacy = {
            scopes: [{ id: 'dev', name: '开发' }],
            types: [{ id: 'dev', name: '需求开发', flowId: 'dev', builtin: true }],
            flows: [{ id: 'dev', name: '需求开发', scope: 'dev', builtin: true, steps: [{ id: 'a', title: 'A' }] }],
        };
        const catalog = legacyToCatalog(legacy);
        expect(catalog.specs).toEqual([{ id: 'dev', name: '开发', flows: ['dev'] }]);
        expect(catalog.flows[0]?.name).toBe('需求开发');
        expect(legacyTypeToFlowMap(legacy).get('dev')).toBe('dev');
        void taskId;
    });
});
