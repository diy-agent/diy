// @vitest-environment happy-dom
// semanticTree.test.tsx —— workbench 语义树（Semantic UI Tree）示范：
//   · buildSemanticTree：page → area → view 骨架 + view 注册的业务节点拼成树；
//   · SemanticTreeHost + ViewSemanticScope + useSemanticView：view 声明后能在 module 快照里读到，
//     且节点 target 就是真实控件的 data-agent-id（只读发现，不提供写接口）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    buildSemanticTree,
    definePage,
    area,
    defineView,
    readSemanticSnapshot,
    SemanticTreeHost,
    useSemanticView,
    ViewSemanticScope,
    type SemanticNode,
    type WbApi,
} from '@diy-agent/workbench-shell';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const demoPage = definePage({
    type: 'demo',
    title: '示范页',
    center: area('main', { slot: 'center', title: '主区域', size: 'fr' }),
    sides: [area('side', { slot: 'left', title: '侧栏', size: 280 })],
});

const views = [
    defineView({
        id: 'flow',
        title: 'flow 模板',
        placement: { demo: { area: 'main' } },
        render: () => null,
    }),
];

function fakeApi(): WbApi {
    return {
        page: demoPage,
        locate: () => false,
        maximized: null,
        setMaximized: () => undefined,
        isOpen: (areaId) => areaId === 'main',
        toggleArea: () => undefined,
        modeOf: () => 'tab',
        allowedModes: () => ['tab'],
        setMode: () => undefined,
        activeOf: (areaId) => (areaId === 'main' ? 'flow' : undefined),
        setActive: () => undefined,
        viewCountOf: (areaId) => (areaId === 'main' ? 1 : 0),
        viewsOf: (areaId) => (areaId === 'main' ? views : []),
        sizeOf: () => 'fr',
        setSize: () => undefined,
        resetSize: () => undefined,
    };
}

const declared: SemanticNode = {
    kind: 'region',
    id: 'flow-templates',
    domain: 'settings.flow',
    title: 'flow 模板配置',
    children: [
        {
            kind: 'list',
            id: 'flow.steps',
            title: '步骤列表',
            items: [
                {
                    kind: 'item',
                    id: 'step-1',
                    title: '开发',
                    fields: [{ label: '标题', value: '开发', target: 'flow.step.0.title', editable: true }],
                    actions: [{ title: '上移', target: 'flow.step.0.up', disabled: true }],
                },
            ],
            actions: [{ title: '添加步骤', target: 'flow.step.add' }],
        },
    ],
};

function DeclaredView() {
    useSemanticView(declared);
    return <div data-agent-id="flow.save">保存</div>;
}

describe('语义树', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('buildSemanticTree：page → area → view 骨架由模板派生，带上区域开合/当前 view 状态', () => {
        const tree = buildSemanticTree(fakeApi(), views, {});
        expect(tree.kind).toBe('page');
        expect(tree.id).toBe('demo');
        expect(tree.title).toBe('示范页');
        const main = tree.children?.[0];
        expect(main?.kind).toBe('area');
        expect(main?.id).toBe('main');
        expect(main?.state).toMatchObject({ open: true, active: 'flow' });
        const view = main?.children?.[0];
        expect(view).toMatchObject({
            kind: 'view',
            id: 'flow',
            title: 'flow 模板',
            state: { active: true, open: true },
        });
        // 侧栏没 view 也留在骨架里，但 open=false
        const side = tree.children?.[1];
        expect(side?.id).toBe('side');
        expect(side?.state).toMatchObject({ open: false });
        expect(side?.children).toEqual([]);
    });

    it('buildSemanticTree：view 注册的业务节点挂到对应 view 的 children 下', () => {
        const tree = buildSemanticTree(fakeApi(), views, { flow: { key: 'k', nodes: [declared] } });
        const view = tree.children?.[0]?.children?.[0];
        expect(view?.children).toEqual([declared]);
    });

    it('SemanticTreeHost + useSemanticView：声明后能从快照读到，节点 target 指向真实控件', async () => {
        await act(async () => {
            root.render(
                <SemanticTreeHost api={fakeApi()} views={views}>
                    <ViewSemanticScope viewId="flow">
                        <DeclaredView />
                    </ViewSemanticScope>
                </SemanticTreeHost>,
            );
        });
        const snapshot = readSemanticSnapshot();
        expect(snapshot).not.toBeNull();
        const view = snapshot?.children?.[0]?.children?.[0];
        const region = view?.children?.[0];
        expect(region).toMatchObject({
            kind: 'region',
            id: 'flow-templates',
            domain: 'settings.flow',
        });
        const stepItem = region?.children?.[0]?.items?.[0];
        expect(stepItem?.fields?.[0]?.target).toBe('flow.step.0.title');
        expect(stepItem?.actions?.[0]).toMatchObject({ target: 'flow.step.0.up', disabled: true });
        // 声明的 target 都是真实控件上的 data-agent-id（不是第二套执行入口）
        expect(container.querySelector('[data-agent-id="flow.save"]')).not.toBeNull();
    });

    it('卸载后快照清空（不留悬挂语义树）', async () => {
        await act(async () => {
            root.render(
                <SemanticTreeHost api={fakeApi()} views={views}>
                    <ViewSemanticScope viewId="flow">
                        <DeclaredView />
                    </ViewSemanticScope>
                </SemanticTreeHost>,
            );
        });
        expect(readSemanticSnapshot()).not.toBeNull();
        await act(async () => {
            root.render(<div />);
        });
        expect(readSemanticSnapshot()).toBeNull();
    });
});
