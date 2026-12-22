// @vitest-environment happy-dom
// cmMount.test.tsx —— CodeMirror 6 真的挂得起来（happy-dom 下验证容器 / 实例创建）。
//
// SSR 测试只能验外壳；这里钉「挂载后出现 .cm-editor / .cm-mergeView，正文进 DOM」。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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

    it('Cmd/Ctrl+F 打开 CM 搜索面板（搜整份文档，不只 DOM 可见行，u83）', () => {
        const { container, cleanup } = mount(<CodePane text={YAML} empty="" yaml />);
        const content = container.querySelector('.cm-content') as HTMLElement;
        expect(content).not.toBeNull();
        // 只读编辑器也要能聚焦，否则浏览器里 Cmd+F 到不了 CM keymap（happy-dom focus 不挑这个）
        expect(content.getAttribute('tabindex')).toBe('0');
        act(() => {
            content.focus();
            content.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
        });
        if (container.querySelector('.cm-search') === null) {
            act(() => {
                content.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
            });
        }
        expect(container.querySelector('.cm-search')).not.toBeNull();
        cleanup();
    });

    it('foldLevel=0 把顶层可折叠行折起（出现折叠占位符）', () => {
        const { container, cleanup } = mount(<CodePane text={YAML} empty="" foldLevel={0} yaml />);
        expect(container.querySelector('.cm-foldGutter')).not.toBeNull();
        expect(container.querySelectorAll('.cm-foldPlaceholder').length).toBeGreaterThan(0);
        cleanup();
    });

    it('EditorDiff 可切「只看右侧」（换成单编辑器 unifiedMergeView）并切回并排', () => {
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
        // 只看右侧 = 单编辑器（unifiedMergeView），不是隐藏 MergeView 左栏
        // （隐藏左栏时两栏滚动同步还在，滚右栏会被拉回顶部）
        expect(container.querySelector('.cm-mergeView')).toBeNull();
        expect(container.querySelector('[data-cm-pane="right-only"] .cm-editor')).not.toBeNull();
        expect(container.textContent).toContain('assistant');
        const back = findButton('并排对比');
        expect(back).toBeDefined();
        act(() => back!.click());
        expect(container.querySelector('.cm-mergeView')).not.toBeNull();
        expect(container.querySelector('[data-cm-pane="diff"]')).not.toBeNull();
        cleanup();
    });

    it('collapseUnchanged=false：长段未变行不折叠（下次请求要看到上下文全文）', () => {
        const lines = Array.from({ length: 14 }, (_, i) => `k${i}: ${i}`);
        const before = lines.join('\n');
        const after = [...lines.slice(0, 7), 'k7: changed', ...lines.slice(8)].join('\n');
        const collapsed = mount(<SideBySideDiff before={before} after={after} yaml />);
        expect(collapsed.container.querySelectorAll('.cm-collapsedLines').length).toBeGreaterThan(0);
        collapsed.cleanup();
        const full = mount(
            <SideBySideDiff before={before} after={after} yaml collapseUnchanged={false} />,
        );
        expect(full.container.querySelectorAll('.cm-collapsedLines').length).toBe(0);
        expect(full.container.textContent).toContain('k0: 0');
        full.cleanup();
    });

    it('语法高亮走 CSS 变量（--cm-*，明暗两套都能看清），不用 defaultHighlightStyle 的固定色值', () => {
        const { cleanup } = mount(<CodePane text={YAML} empty="" yaml />);
        const styles = [...document.head.querySelectorAll('style')]
            .map((node) => node.textContent ?? '')
            .join('\n');
        expect(styles).toContain('var(--cm-key)');
        // 明暗两套变量都在样式表里（:root 与 :root.dark）
        const css = readFileSync(resolve(__dirname, '../src/styles.css'), 'utf-8');
        expect(css).toMatch(/:root\s*\{[^}]*--cm-key/);
        expect(css).toMatch(/:root\.dark\s*\{[^}]*--cm-key/);
        cleanup();
    });

    it('变更概览：有变更就出右侧色块；逐行相同不出', () => {
        const before = ['a: 1', 'b: 2', 'c: 3', 'd: 4', 'e: 5', 'f: 6'].join('\n');
        const after = ['a: 1', 'b: 20', 'c: 3', 'd: 4', 'e: 5', 'f: 6', 'g: 7'].join('\n');
        const diff = mount(<SideBySideDiff before={before} after={after} yaml />);
        const blocks = diff.container.querySelectorAll('[data-cm-overview] button');
        expect(blocks.length).toBe(2);
        expect(blocks[0]!.getAttribute('title')).toContain('第 2 行');
        expect(blocks[1]!.getAttribute('title')).toContain('第 6 行');
        // 逐行相同：不出 diff 也不出色块
        const same = mount(<SideBySideDiff before={before} after={before} yaml />);
        expect(same.container.querySelector('[data-cm-overview]')).toBeNull();
        same.cleanup();
        diff.cleanup();
    });
});
