// @vitest-environment happy-dom
// composer.test.tsx —— 通用输入区（无皮肤）的行为：Enter/Shift+Enter/IME/多行/禁用/停止/extras。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentComposer, isSubmitKey } from '@diy-agent/agent-ui';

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

function mount(node: React.ReactNode): HTMLDivElement {
    cleanup();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
        root?.render(<>{node}</>);
    });
    return container;
}

function setValue(el: HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
        setter?.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

function key(el: HTMLElement, init: KeyboardEventInit): void {
    act(() => {
        el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });
}

describe('isSubmitKey', () => {
    it('Enter 提交；Shift+Enter / IME 组合态不提交', () => {
        expect(isSubmitKey({ key: 'Enter' })).toBe(true);
        expect(isSubmitKey({ key: 'Enter', shiftKey: true })).toBe(false);
        expect(isSubmitKey({ key: 'Enter', isComposing: true })).toBe(false);
        expect(isSubmitKey({ key: 'a' })).toBe(false);
    });
});

describe('AgentComposer（无皮肤）交互', () => {
    it('Enter 发送并清空；Shift+Enter 不发送', () => {
        const onSend = vi.fn();
        const el = mount(<AgentComposer onSend={onSend} />);
        const textarea = el.querySelector('textarea')!;
        setValue(textarea, '你好');
        key(textarea, { key: 'Enter', shiftKey: true });
        expect(onSend).not.toHaveBeenCalled();
        expect(textarea.value).toBe('你好');
        key(textarea, { key: 'Enter' });
        expect(onSend).toHaveBeenCalledWith('你好');
        expect(textarea.value).toBe('');
    });

    it('IME 组合态 Enter 不提交；组合结束后的 Enter 才提交', () => {
        const onSend = vi.fn();
        const el = mount(<AgentComposer onSend={onSend} />);
        const textarea = el.querySelector('textarea')!;
        setValue(textarea, '中文');
        act(() => {
            textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        });
        key(textarea, { key: 'Enter' });
        expect(onSend).not.toHaveBeenCalled();
        act(() => {
            textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
        });
        key(textarea, { key: 'Enter' });
        expect(onSend).toHaveBeenCalledWith('中文');
    });

    it('空白不发；disabled 禁用输入；running 显示停止；extras 渲染', () => {
        const onSend = vi.fn();
        const el = mount(<AgentComposer onSend={onSend} disabled extras={<span data-extras>模型</span>} />);
        const textarea = el.querySelector('textarea')!;
        setValue(textarea, '   ');
        key(textarea, { key: 'Enter' });
        expect(onSend).not.toHaveBeenCalled();
        expect(textarea.disabled).toBe(true);
        expect(el.querySelector('[data-extras]')).not.toBeNull();

        const onStop = vi.fn();
        const el2 = mount(<AgentComposer onSend={onSend} onStop={onStop} running />);
        const stopButton = Array.from(el2.querySelectorAll('button')).find((button) => button.textContent === '停止');
        expect(stopButton).toBeDefined();
        act(() => {
            stopButton?.click();
        });
        expect(onStop).toHaveBeenCalled();
    });
});
