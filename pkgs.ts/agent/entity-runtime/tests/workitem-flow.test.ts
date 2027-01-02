// workitem-flow.test.ts —— Work 级工作流（2026-12-28 批退役后：游标在 work_works.flow_current）。
import { describe, expect, it } from 'vitest';

import {
    ASSESS_STAGE,
    defaultFlowCatalog,
    flowGateError,
    type FlowCatalog,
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

/** 测试用的开发流目录（默认目录 2027-01-02 起只剩「普通工作」；这套纯判据用例仍按 5 步 dev 流写） */
const devCatalog = (): FlowCatalog => ({
    specs: [{ id: 'default', name: '默认规范', builtin: true, flows: ['dev'] }],
    flows: [
        {
            id: 'dev',
            name: 'WorkItem开发',
            builtin: true,
            steps: [
                { id: 'dev', title: '开发', hint: '按WorkItem完成实现与本地验证' },
                { id: 'verify', title: '自审', hint: '自查改动与测试结果，确认无回归' },
                { id: 'review', title: 'review', hint: '提交评审并处理反馈' },
                { id: 'pr', title: 'PR', hint: '变更已提交为 PR（或等价合入请求）' },
                { id: 'merge', title: '合入', hint: '变更已合入主干，现场清理完毕' },
            ],
        },
    ],
});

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
    const catalog = devCatalog();
    const hostStore = {
        workItemOf: async (workId: string, id: string) => store.workItemOf(workId, id),
        listWorkItems: async (workId: string) => store.listWorkItems(workId),
        saveWorkItem: async (input: Parameters<typeof store.saveWorkItem>[0]) => store.saveWorkItem(input),
        removeWorkItem: async (workId: string, id: string) => store.removeWorkItem(workId, id),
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
        },
    });
    const req = store.saveWorkItem({ workId: 't1', workitem: '要做的事', status: 'done' });
    return { store, catalog, tools, req };
}

const exec = async (tools: ReturnType<typeof buildWorkTools>, name: string, input: unknown): Promise<unknown> =>
    (tools[name] as unknown as Executable).execute(input);

describe('flow 纯判据（Work 级）', () => {
    it('flowView：步骤按 current 位置派生 done / current / pending；未知阶段视作待评估', () => {
        const catalog = devCatalog();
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
        const catalog = devCatalog();
        expect(flowGateError(flowView(catalog, 'dev', 'verify'))).toContain('还没走完');
        expect(flowGateError(flowView(catalog, 'dev', '__assess__'))).toContain('待评估');
        expect(flowGateError(flowView(catalog, 'dev', null))).toBeUndefined();
    });

    it('transitionFlow：advance / skip 到下一阶段（末阶段 → null）；reject 只能往回；assess 待评估才可', () => {
        const flow = devCatalog().flows[0]!;
        expect(transitionFlow(flow, 'dev', 'advance')).toBe('verify');
        expect(transitionFlow(flow, 'verify', 'skip')).toBe('review');
        expect(transitionFlow(flow, 'merge', 'advance')).toBeNull();
        expect(transitionFlow(flow, 'review', 'reject', 'dev')).toBe('dev');
        expect(() => transitionFlow(flow, 'dev', 'reject', 'verify')).toThrow(/更早/);
        expect(transitionFlow(flow, '__assess__', 'assess', 'verify')).toBe('verify');
        expect(() => transitionFlow(flow, 'dev', 'assess', 'verify')).toThrow(/待评估/);
        expect(rejectTargets(flowView(devCatalog(), 'dev', 'review')).map((step) => step.id)).toEqual([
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
        const moved = store.moveWorkFlow('t1', 'advance', { by: 'bot' }, { catalog: devCatalog() });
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
        const value = worksContextValue({ works: [base], catalog: devCatalog() })?.['1'];
        expect(value?.flow?.steps.map((step) => step.state).slice(0, 3)).toEqual(['done', 'current', 'pending']);
        expect(value?.flow?.current).toBe('verify');
        expect(
            worksContextValue({
                works: [{ ...base, flowCurrent: '__assess__' }],
                catalog: devCatalog(),
            })?.['1']?.flow?.assess,
        ).toBe(true);
    });
});

describe('Work type 与 currentFlowId（2027-01-02 Work #352）', () => {
    const fullCatalog = (): FlowCatalog => {
        const base = defaultFlowCatalog();
        return {
            specs: [
                {
                    id: 'default',
                    name: '默认规范',
                    builtin: true,
                    flows: ['normal', 'dev'],
                    types: [
                        { id: 'normal', name: '普通工作', flowId: 'normal' },
                        { id: 'dev', name: '开发', flowId: 'dev' },
                        { id: 'dev2', name: '开发（别名）', flowId: 'dev' },
                    ],
                },
            ],
            flows: [base.flows[0]!, devCatalog().flows[0]!],
        };
    };

    const setupWork = () => {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 't1',
            title: '任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        return store;
    };

    it('setWorkType：按规范 types 直接切 flow + 游标重置首步；多 type 可指同一 flow；同 type 不重置', () => {
        const store = setupWork();
        const catalog = fullCatalog();

        const first = store.setWorkType('t1', 'normal', { catalog, by: 'human' });
        expect(first.work.typeId).toBe('normal');
        expect(first.flowId).toBe('normal');
        expect(first.flowCurrent).toBe('accept');
        expect(store.workOf('t1')).toMatchObject({ typeId: 'normal', flowId: 'normal', flowCurrent: 'accept' });

        // 推进后换 type → 直接切新 flow、游标重置到首步（不保留旧流状态）
        store.moveWorkFlow('t1', 'advance', { by: 'bot' }, { catalog });
        expect(store.workOf('t1')?.flowCurrent).toBe('work');
        const second = store.setWorkType('t1', 'dev2', { catalog });
        expect(second.work.typeId).toBe('dev2');
        expect(second.flowId).toBe('dev');
        expect(second.flowCurrent).toBe('dev');
        expect(store.workOf('t1')?.flowId).toBe('dev');

        // 换回旧 type：也从首步开始（没有「按 flow 保留旧游标」的字典）
        const back = store.setWorkType('t1', 'normal', { catalog });
        expect(back.flowCurrent).toBe('accept');

        // 同一个 type 再设一遍：不重置游标
        store.moveWorkFlow('t1', 'advance', { by: 'bot' }, { catalog });
        expect(store.workOf('t1')?.flowCurrent).toBe('work');
        store.setWorkType('t1', 'normal', { catalog });
        expect(store.workOf('t1')?.flowCurrent).toBe('work');

        // type = null → 无 flow（flowId / flowCurrent 清空）
        const none = store.setWorkType('t1', null, { catalog });
        expect(none.flowId).toBeNull();
        expect(none.flowCurrent).toBeNull();
        expect(store.workOf('t1')).toMatchObject({ typeId: null, flowId: null, flowCurrent: null });
    });

    it('setWorkType：不存在的 type / 已归档的 flow 拒切', () => {
        const store = setupWork();
        const catalog = fullCatalog();
        expect(() => store.setWorkType('t1', 'nope', { catalog })).toThrow('没有工作类型');
        catalog.flows[1]!.archived = true;
        expect(() => store.setWorkType('t1', 'dev', { catalog })).toThrow('已归档');
    });

    it('旧数据读兼容：只有 flow_id / flow_current、没有 type → 照旧解析（typeId 为 null）', () => {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 't-old',
            title: '老任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            flowId: 'dev',
            flowCurrent: 'verify',
        });
        const work = store.workOf('t-old');
        expect(work?.typeId).toBeNull();
        expect(work?.flowId).toBe('dev');
        expect(work?.flowCurrent).toBe('verify');
        expect(flowView(devCatalog(), work?.flowId, work?.flowCurrent)).toMatchObject({
            flow: { id: 'dev' },
            current: 'verify',
            done: false,
        });
    });
});

describe('Work 级账本工具（batch 已退役）', () => {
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
