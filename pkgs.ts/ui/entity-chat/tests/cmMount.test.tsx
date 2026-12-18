// @vitest-environment happy-dom
// cmMount.test.tsx —— CodeMirror 6 真的挂得起来（happy-dom 下验证容器 / 实例创建）。
//
// SSR 测试只能验外壳；这里钉「挂载后出现 .cm-editor / .cm-mergeView，正文进 DOM」。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { CodePane, SideBySideDiff } from '../src/components/CodePane';
import { EditorDiff, YAML_DIFF_FORMAT } from '../src/components/EditorDiff';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(node: React.ReactNode): { container: HTMLDivElement; cleanup: () => void } {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
        root.render(node);
    });
    return {
        container,
        cleanup: () => {
            act(() => root.unmount());
            container.remove();
        },
    };
}

const YAML = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"'].join('\n');

describe('CodeMirror 6 挂载', () => {
    it('CodePane 挂载出 .cm-editor 并渲染正文', () => {
        const { container, cleanup } = mount(<CodePane text={YAML} empty="" yaml />);
        expect(container.querySelector('.cm-editor')).not.toBeNull();
        expect(container.textContent).toContain('help:');
        expect(container.querySelector('.cm-foldGutter')).not.toBeNull();
        cleanup();
    });

    it('SideBySideDiff 挂载出 .cm-mergeView 并渲染两侧正文', () => {
        const before = ['a: 1', 'b: 2'].join('\n');
        const after = ['a: 1', 'b: 20'].join('\n');
        const { container, cleanup } = mount(<SideBySideDiff before={before} after={after} yaml />);
        expect(container.querySelector('.cm-mergeView')).not.toBeNull();
        expect(container.textContent).toContain('b: 2');
        expect(container.textContent).toContain('b: 20');
        cleanup();
    });

    it('foldLevel=0 把顶层可折叠行折起（出现折叠占位符）', () => {
        const { container, cleanup } = mount(<CodePane text={YAML} empty="" foldLevel={0} yaml />);
        expect(container.querySelector('.cm-foldGutter')).not.toBeNull();
        expect(container.querySelectorAll('.cm-foldPlaceholder').length).toBeGreaterThan(0);
        cleanup();
    });

    it('EditorDiff 可切「只看右侧」（隐藏左栏、保留同一 MergeView）并切回并排', () => {
        const before = JSON.stringify({ model: 'a', messages: [{ role: 'user', content: 'hi' }] });
        const after = JSON.stringify({
            model: 'a',
            messages: [
                { role: 'user', content: 'hi' },
                { role: 'assistant', content: '在' },
            ],
        });
        const { container, cleanup } = mount(
            <EditorDiff before={before} after={after} format={YAML_DIFF_FORMAT} />,
        );
        expect(container.querySelector('.cm-mergeView')).not.toBeNull();
        const findButton = (label: string): HTMLButtonElement | undefined =>
            [...container.querySelectorAll('button')].find((button) => button.textContent === label);
        const toggle = findButton('只看右侧');
        expect(toggle).toBeDefined();
        act(() => toggle!.click());
        expect(container.querySelector('.cm-mergeView')).not.toBeNull();
        const wraps = container.querySelectorAll('.cm-mergeViewEditor');
        expect(wraps.length).toBe(2);
        expect((wraps[0] as HTMLElement).style.display).toBe('none');
        expect((wraps[1] as HTMLElement).style.display).not.toBe('none');
        const back = findButton('并排对比');
        expect(back).toBeDefined();
        act(() => back!.click());
        expect((wraps[0] as HTMLElement).style.display).toBe('');
        cleanup();
    });
});
