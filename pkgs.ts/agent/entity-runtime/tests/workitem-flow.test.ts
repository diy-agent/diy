// workitem-flow.test.ts —— Work 级工作流（2026-12-28 批退役后：游标在 work_works.flow_current）。
import { describe, expect, it } from 'vitest';

import {
    ASSESS_STAGE,
    defaultFlowCatalog,
    flowGateError,
    flowView,
    legacyToCatalog,
    legacyTypeToFlowMap,
    parseLegacyFlowsConfig,
    rejectTargets,
    transitionFlow,
} from '@diy-agent/protocol';
import { worksContextValue } from '@diy-agent/work';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function setup(workFlowId: string | null = 'dev', flowCurrent: string | null = 'dev', approvalMode: 'auto' | 'human' = 'auto') {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 't1',
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        flowId: workFlowId,
        flowCurrent,
        approvalMode,
    });
    const catalog = defaultFlowCatalog();
    const hostStore = {
        workItemOf: async (workId: string, id: string) => store.workItemOf(workId, id),
        listWorkItems: async (workId: string) => store.listWorkItems(workId),
        saveWorkItem: async (input: Parameters<typeof store.saveWorkItem>[0]) => store.saveWorkItem(input),
        removeWorkItem: async (workId: string, id: string) => store.removeWorkItem(workId, id),
        moveWorkItem: async (fromWorkId: string, workItemId: string, toWorkId: string) =>
            store.moveWorkItem(fromWorkId, workItemId, toWorkId),
        appendJournal: async (chatId: string, input: Parameters<typeof store.appendJournal>[1]) =>
            store.appendJournal(chatId, input),
    };
    const tools = buildWorkTools({
        workItems: {
            store: hostStore,
            workIdOf: (id: unknown) => {
                const workId = typeof id === 'string' ? id.trim() : '';
                if (workId === '') throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）');
                return workId;
            },
            catalog: () => catalog,
            workFlow: (workId) => ({
                flowId: store.workOf(workId)?.flowId ?? null,
                flowCurrent: store.workOf(workId)?.flowCurrent ?? null,
            }),
            moveFlow: async (workId, action, opts) => {
                const moved = store.moveWorkFlow(workId, action, { ...opts, by: 'bot' }, { catalog });
                return { flowCurrent: moved.flowCurrent, message: `已${action}` };
            },
            approvalMode: () => approvalMode,
        },
    });
    const req = store.saveWorkItem({ workId: 't1', workitem: '要做的事', status: 'done' });
    return { store, catalog, tools, req };
}

const exec = async (tools: ReturnType<typeof buildWorkTools>, name: string, input: unknown): Promise<unknown> =>
    (tools[name] as unknown as Executable).execute(input);

describe('flow 纯判据（Work 级）', () => {
    it('flowView：步骤按 current 位置派生 done / current / pending；未知阶段视作待评估', () => {
        const catalog = defaultFlowCatalog();
        const view = flowView(catalog, 'dev', 'verify');
        expect(view.flow).toEqual({ id: 'dev', name: 'WorkItem开发' });
        expect(view.steps.map((step) => step.state)).toEqual(['done', 'current', 'pending', 'pending', 'pending']);
        expect(view.current).toBe('verify');
        expect(view.done).toBe(false);
        const unknown = flowView(catalog, 'dev', 'nope');
        expect(unknown.assess).toBe(true);
        expect(unknown.current).toBe(ASSESS_STAGE);
        const noFlow = flowView(catalog, null, 'dev');
        expect(noFlow.flow).toBeNull();
        expect(noFlow.done).toBe(true);
        expect(flowGateError(noFlow)).toBeUndefined();
    });

    it('验收闸：flow 侧只认 current === null（阶段未走完 / 待评估都挡）', () => {
        const catalog = defaultFlowCatalog();
        expect(flowGateError(flowView(catalog, 'dev', 'verify'))).toContain('还没走完');
        expect(flowGateError(flowView(catalog, 'dev', '__assess__'))).toContain('待评估');
        expect(flowGateError(flowView(catalog, 'dev', null))).toBeUndefined();
    });

    it('transitionFlow：advance / skip 到下一阶段（末阶段 → null）；reject 只能往回；assess 待评估才可', () => {
        const flow = defaultFlowCatalog().flows[0]!;
        expect(transitionFlow(flow, 'dev', 'advance')).toBe('verify');
        expect(transitionFlow(flow, 'verify', 'skip')).toBe('review');
        expect(transitionFlow(flow, 'merge', 'advance')).toBeNull();
        expect(transitionFlow(flow, 'review', 'reject', 'dev')).toBe('dev');
        expect(() => transitionFlow(flow, 'dev', 'reject', 'verify')).toThrow(/更早/);
        expect(transitionFlow(flow, '__assess__', 'assess', 'verify')).toBe('verify');
        expect(() => transitionFlow(flow, 'dev', 'assess', 'verify')).toThrow(/待评估/);
        expect(rejectTargets(flowView(defaultFlowCatalog(), 'dev', 'review')).map((step) => step.id)).toEqual([
            'dev',
            'verify',
        ]);
    });

    it('旧 flows.json 配置拆目录与 type 映射（leiacy 兼容）', () => {
        const old = parseLegacyFlowsConfig({
            scopes: [{ id: 'dev', name: '开发' }],
            flows: [{ id: 'dev', name: '开发流', scope: 'dev', steps: [{ id: 'a', title: 'A' }] }],
            types: [{ id: 'chat', name: '聊天', flowId: null }, { id: 'dev', name: '开发', flowId: 'dev' }],
        });
        expect(old).toBeDefined();
        const catalog = legacyToCatalog(old!);
        expect(catalog.specs.some((spec) => spec.id === 'dev')).toBe(true);
        expect(legacyTypeToFlowMap(old!).get('dev')).toBe('dev');
        expect(legacyTypeToFlowMap(old!).get('chat')).toBeNull();
    });
});

describe('store：Work 级 flow 游标与执行事件', () => {
    it('moveWorkFlow：改 flow_current + 追加一条执行事件（不改 WorkItem 状态）', () => {
        const { store, req } = setup();
        const moved = store.moveWorkFlow('t1', 'advance', { by: 'bot' }, { catalog: defaultFlowCatalog() });
        expect(moved.flowCurrent).toBe('verify');
        expect(store.workOf('t1')?.flowCurrent).toBe('verify');
        const events = store.listFlowEvents('t1');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'advance', from: 'dev', to: 'verify', by: 'bot', flowId: 'dev' });
        expect(store.workItemOf('t1', req.id)?.status).toBe('done');
        // 事件带不出 batchId（批已退役）
        expect(events[0]).not.toHaveProperty('batchId');
    });

    it('执行事件补视图：reject → flowView.reject；skip → skipped；at = 离开/进入时刻', () => {
        const { store, catalog } = setup('dev', 'review');
        store.moveWorkFlow('t1', 'reject', { target: 'dev', reason: '回炉' }, { catalog });
        store.moveWorkFlow('t1', 'skip', {}, { catalog });
        const view = flowView(catalog, 'dev', store.workOf('t1')?.flowCurrent ?? null, store.listFlowEvents('t1'));
        expect(view.reject?.to).toBe('dev');
        expect(view.reject?.reason).toBe('回炉');
        expect(view.steps.find((step) => step.id === 'dev')?.skipped).toBe(true);
        expect(view.steps.find((step) => step.id === 'verify')?.at).toBeGreaterThan(0);
    });

    it('上下文 vars.works 条目的 flow 带步骤 state / current / assess', () => {
        const base = {
            id: 'w1',
            number: 1,
            title: 'Work',
            status: 'open',
            flowId: 'dev',
            flowCurrent: 'verify',
            workItems: [{ id: 'u1', workitem: 'x', status: 'open' as const, seq: 1 }],
        };
        const value = worksContextValue({ works: [base], catalog: defaultFlowCatalog() })?.['1'];
        expect(value?.flow?.steps.map((step) => step.state).slice(0, 3)).toEqual(['done', 'current', 'pending']);
        expect(value?.flow?.current).toBe('verify');
        expect(
            worksContextValue({
                works: [{ ...base, flowCurrent: '__assess__' }],
                catalog: defaultFlowCatalog(),
            })?.['1']?.flow?.assess,
        ).toBe(true);
    });
});

describe('flow_move 工具（Work 级）', () => {
    it('advance / skip / reject / assess 各落一条 bot 事件；普通态（无 flow）报错', async () => {
        const { store, tools } = setup();
        await exec(tools, 'flow_move', { workId: 't1', action: 'advance' });
        expect(store.workOf('t1')?.flowCurrent).toBe('verify');
        await exec(tools, 'flow_move', { workId: 't1', action: 'skip' });
        expect(store.workOf('t1')?.flowCurrent).toBe('review');
        await exec(tools, 'flow_move', { workId: 't1', action: 'reject', to: 'dev', reason: '再想想' });
        expect(store.workOf('t1')?.flowCurrent).toBe('dev');
        expect(store.listFlowEvents('t1').map((event) => event.kind)).toEqual(['advance', 'skip', 'reject']);
        expect(store.listFlowEvents('t1').at(-1)?.reason).toBe('再想想');

        store.saveWork({ ...store.workOf('t1')!, flowCurrent: '__assess__' });
        await exec(tools, 'flow_move', { workId: 't1', action: 'assess', to: 'verify' });
        expect(store.workOf('t1')?.flowCurrent).toBe('verify');

        const plain = setup(null, null);
        await expect(exec(plain.tools, 'flow_move', { workId: 't1', action: 'advance' })).rejects.toThrow(/没有 flow/);
    });

    it('flow_move 必传 workId（没有默认 Work）', async () => {
        const { tools } = setup();
        await expect(exec(tools, 'flow_move', { action: 'advance' })).rejects.toThrow(/workId 必填/);
    });

    it('没有 batch 工具了；workitem_upsert 直接在 Work 下落条目（无 batch 参数）', async () => {
        const { tools } = setup();
        expect(tools['batch']).toBeUndefined();
        const out = (await exec(tools, 'workitem_upsert', {
            workId: 't1',
            items: [{ workitem: '新条目', priority: 'P2' }],
        })) as {
            ok: boolean;
            items: Array<{ workitem: string; status: string }>;
        };
        expect(out.ok).toBe(true);
        expect(out.items[0]).toMatchObject({ workitem: '新条目', status: 'open' });
    });
});
