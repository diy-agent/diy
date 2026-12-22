/** @vitest-environment happy-dom */
// picker-sheet.test.tsx —— u106：统一半屏选择器点击外部 / 右上角关闭按钮都能关掉。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PickerSheet } from '../src/chat-view/picker-sheet';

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

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function renderSheet(onClose: () => void): void {
    act(() => {
        root.render(
            <PickerSheet
                kind="mention"
                label="提及"
                height={null}
                onHeight={() => undefined}
                splitWidth={320}
                onSplitWidth={() => undefined}
                list={<div>列表</div>}
                detail={<div>详情</div>}
                onClose={onClose}
            />,
        );
    });
}

describe('PickerSheet（u106）', () => {
    it('右上角关闭按钮：点一下触发 onClose', () => {
        const onClose = vi.fn();
        renderSheet(onClose);
        const button = container.querySelector<HTMLButtonElement>('[data-picker-close]');
        expect(button).not.toBeNull();
        act(() => {
            button?.click();
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('点击弹层外部关闭；点弹层内部不关', () => {
        const onClose = vi.fn();
        renderSheet(onClose);
        const inside = container.querySelector<HTMLElement>('[data-picker-sheet="mention"]');
        act(() => {
            inside?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        });
        expect(onClose).not.toHaveBeenCalled();
        act(() => {
            document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
