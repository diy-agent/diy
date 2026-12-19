// codePane.test.tsx —— CodeMirror 6 只读编辑器 / 并排 diff 的渲染外壳（SSR 只验结构）。
//
// 判据：
//   P1 CodePane 空文本 ⇒ 显示 empty 文案
//   P2 CodePane 有文本 ⇒ 渲染 CodeMirror 挂载容器（data-cm-pane="single"）
//   P3 SideBySideDiff 两侧相同 ⇒ 明说「逐行相同」，不建 MergeView
//   P4 SideBySideDiff 两侧不同 ⇒ 渲染并排 diff 容器（data-cm-pane="diff"）
//
// 编辑器内部（折叠 / 高亮 / 虚拟滚动）由 CodeMirror 提供；折叠纯函数见 codeLines.test。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CodePane, SideBySideDiff } from '../src/components/CodePane';

const YAML = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"'].join('\n');

describe('P1/P2 CodePane', () => {
    it('空文本 ⇒ 显示 empty 那句话', () => {
        const html = renderToStaticMarkup(<CodePane text="" empty="（没有正文）" />);
        expect(html).toContain('（没有正文）');
    });

    it('有文本 ⇒ 渲染 CodeMirror 挂载容器', () => {
        const html = renderToStaticMarkup(<CodePane text={YAML} empty="" />);
        expect(html).toContain('data-cm-pane="single"');
        expect(html).toContain('rounded-md border');
    });
});

describe('P3/P4 并排 diff', () => {
    const before = ['a: 1', 'b: 2', 'c: 3'].join('\n');
    const after = ['a: 1', 'b: 20', 'c: 3'].join('\n');

    it('两侧相同 ⇒ 明说「逐行相同」，不搭 diff 容器', () => {
        const html = renderToStaticMarkup(<SideBySideDiff before={before} after={before} />);
        expect(html).toContain('逐行相同');
        expect(html).not.toContain('data-cm-pane="diff"');
    });

    it('两侧不同 ⇒ 渲染并排 diff 容器', () => {
        const html = renderToStaticMarkup(<SideBySideDiff before={before} after={after} />);
        expect(html).toContain('data-cm-pane="diff"');
    });
});
