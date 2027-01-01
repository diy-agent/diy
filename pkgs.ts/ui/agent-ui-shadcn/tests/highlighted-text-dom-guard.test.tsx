/** @vitest-environment happy-dom */
// highlighted-text-dom-guard.test.tsx —— Work #312 u6 回归：第三方扩展改写高亮文本节点后，
// 查询变化不能让 react-dom 抛 removeChild/insertBefore NotFoundError。
//
// 现场（2026-12-31 日志）：豆包扩展的 `doubao-vocabulary-highlight` 把 `/` 技能列表里的
// 英文文本节点包进自己的自定义元素；敲第一个字符 → 高亮区间从无到有 → 旧实现是 React
// 管理的 `<mark>` + 文本片段，要对账被搬走的文本节点 → NotFoundError → 根错误边界弹
// 「界面报错了」（`@` 列表没有高亮组件，所以没这个弹窗）。
//
// 判据：扩展包住文本节点后，给 HighlightedText 换 ranges 仍然正常更新（不抛错），
// 且把渲染内容整体换新（不残留被包走的旧节点）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HighlightedText } from '../src/chat-view/composer';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

/** 模拟豆包扩展：把 span 里的文本节点包进 <doubao-vocabulary-highlight> */
function wrapTextLikeExtension(host: Element): void {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode() as Text | null;
    if (text === null) throw new Error('没有找到文本节点');
    const wrapper = document.createElement('doubao-vocabulary-highlight');
    const range = document.createRange();
    range.selectNodeContents(text);
    range.surroundContents(wrapper);
}

describe('HighlightedText 抗第三方 DOM 改写（#312 u6）', () => {
    it('扩展包住文本节点后，查询变化（ranges 从空到有）不抛 NotFoundError', async () => {
        await act(async () => {
            root.render(<HighlightedText text="diy spike" ranges={[]} />);
        });
        wrapTextLikeExtension(container);
        expect(container.querySelector('doubao-vocabulary-highlight')).not.toBeNull();

        const errors: unknown[] = [];
        window.addEventListener('error', (event) => errors.push((event as ErrorEvent).error));
        await act(async () => {
            root.render(<HighlightedText text="diy spike" ranges={[[0, 2]]} />);
        });
        expect(errors).toEqual([]);
        // 内容整体更新成新 HTML：diy 被高亮、旧扩展 wrapper 已被整段替换掉
        expect(container.querySelector('mark')?.textContent).toBe('diy');
        expect(container.textContent).toBe('diy spike');
    });

    it('高亮区间与查询高亮时也保持同一个 span（不换元素类型）', async () => {
        await act(async () => {
            root.render(<HighlightedText text="hello world" ranges={[[0, 4]]} />);
        });
        const first = container.firstElementChild;
        await act(async () => {
            root.render(<HighlightedText text="hello world" ranges={[[6, 10]]} />);
        });
        expect(container.firstElementChild).toBe(first);
    });
});
