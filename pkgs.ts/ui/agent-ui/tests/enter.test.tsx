// @vitest-environment happy-dom
// enter.test.tsx —— 输入框键盘提交公共判定（useEnterSubmit）：
// 单行 Enter 提交 / Esc 取消；多行 Enter 提交、Shift+Enter 换行；modifierOnly 只认 Cmd/Ctrl+Enter；
// IME 组合态（isComposing 或 compositionstart..end 之间）任何键都不触发。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isImeComposing, useEnterSubmit, type EnterSubmitOptions } from '@diy-agent/agent-ui';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function cleanup(): void {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
}
afterEach(cleanup);

function mount(options: EnterSubmitOptions, tag: 'input' | 'textarea' = 'input'): HTMLElement {
    cleanup();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    function Demo(): React.ReactNode {
        const handlers = useEnterSubmit(options);
        return tag === 'input' ? <input {...handlers} /> : <textarea {...handlers} />;
    }
    act(() => {
        root?.render(<Demo />);
    });
    return container.querySelector(tag)!;
}

function key(el: HTMLElement, init: KeyboardEventInit): void {
    act(() => {
        el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });
}

describe('isImeComposing', () => {
    it('React 合成事件看 nativeEvent，原生事件看自身', () => {
        expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true);
        expect(isImeComposing({ isComposing: true })).toBe(true);
        expect(isImeComposing({ nativeEvent: { isComposing: false } })).toBe(false);
        expect(isImeComposing({})).toBe(false);
    });
});

describe('useEnterSubmit', () => {
    it('单行：Enter 提交、Esc 取消，其它键不动', () => {
        const onSubmit = vi.fn();
        const onCancel = vi.fn();
        const el = mount({ onSubmit, onCancel });
        key(el, { key: 'a' });
        expect(onSubmit).not.toHaveBeenCalled();
        key(el, { key: 'Enter' });
        expect(onSubmit).toHaveBeenCalledTimes(1);
        key(el, { key: 'Escape' });
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('单行：IME 组合态 Enter 不提交；composition 结束后的 Enter 才提交', () => {
        const onSubmit = vi.fn();
        const el = mount({ onSubmit });
        key(el, { key: 'Enter', isComposing: true });
        expect(onSubmit).not.toHaveBeenCalled();
        act(() => {
            el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        });
        key(el, { key: 'Enter' });
        expect(onSubmit).not.toHaveBeenCalled();
        act(() => {
            el.dispatchEvent(new Event('compositionend', { bubbles: true }));
        });
        key(el, { key: 'Enter' });
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('多行：Enter 提交、Shift+Enter 不提交（换行）', () => {
        const onSubmit = vi.fn();
        const el = mount({ onSubmit, multiline: true }, 'textarea');
        key(el, { key: 'Enter', shiftKey: true });
        expect(onSubmit).not.toHaveBeenCalled();
        key(el, { key: 'Enter' });
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('modifierOnly：裸 Enter / Shift+Enter 不提交，Cmd/Ctrl+Enter 才提交；Esc 取消', () => {
        const onSubmit = vi.fn();
        const onCancel = vi.fn();
        const el = mount({ onSubmit, onCancel, modifierOnly: true }, 'textarea');
        key(el, { key: 'Enter' });
        key(el, { key: 'Enter', shiftKey: true });
        expect(onSubmit).not.toHaveBeenCalled();
        key(el, { key: 'Enter', metaKey: true });
        expect(onSubmit).toHaveBeenCalledTimes(1);
        key(el, { key: 'Enter', ctrlKey: true });
        expect(onSubmit).toHaveBeenCalledTimes(2);
        key(el, { key: 'Escape' });
        expect(onCancel).toHaveBeenCalledTimes(1);
    });
});
