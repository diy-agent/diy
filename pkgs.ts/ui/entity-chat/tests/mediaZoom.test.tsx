// @vitest-environment happy-dom
// mediaZoom.test.tsx —— MediaZoom（双击放大查看）的行为护栏：
// 双击打开半屏浮层 + Esc 关闭 + 竖向按钮条缩放 / 重置 + 滚轮缩放 + 拖底边调高度。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MediaZoom } from '@diy-agent/ui-shadcn';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root.render(
            <MediaZoom title="测试图" content={<img src="data:image/png;base64,AA" alt="放大" />}>
                <img src="data:image/png;base64,AA" alt="页内" />
            </MediaZoom>,
        );
    });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const triggerOf = (): HTMLElement => {
    const el = container.querySelector<HTMLElement>('[data-slot="media-zoom-trigger"]');
    if (el === null) throw new Error('missing trigger');
    return el;
};
const panelOf = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[data-slot="media-zoom-panel"]');

const fire = (el: Element, type: string, init: Record<string, unknown> = {}): void => {
    act(() => {
        el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, ...init }));
    });
};

describe('MediaZoom', () => {
    it('双击触发容器打开浮层；Esc 关闭', async () => {
        expect(panelOf()).toBeNull();
        fire(triggerOf(), 'dblclick');
        const panel = panelOf();
        expect(panel).not.toBeNull();
        expect(panel?.getAttribute('aria-label')).toBe('测试图');
        // 贴顶全宽 drawer：默认 3/4 视口高
        expect(Math.round(panel?.style.height.replace('px', '') ?? '0')).toBe(Math.round(window.innerHeight * 0.75));
        expect(panel?.style.top).toBe('0px');
        expect(panel?.style.left).toBe('0px');
        expect(panel?.style.right).toBe('0px');
        act(() => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        });
        expect(panelOf()).toBeNull();
    });

    it('竖向按钮条：放大 / 缩小 / 重置改变百分比', async () => {
        fire(triggerOf(), 'dblclick');
        const percent = (): string =>
            document.body.querySelector<HTMLElement>('[data-slot="media-zoom-percent"]')?.textContent ?? '';
        expect(percent()).toBe('100%');
        const zoomIn = document.body.querySelector<HTMLButtonElement>('[aria-label="放大"]');
        const zoomOut = document.body.querySelector<HTMLButtonElement>('[aria-label="缩小"]');
        const reset = document.body.querySelector<HTMLButtonElement>('[aria-label="重置缩放"]');
        if (zoomIn === null || zoomOut === null || reset === null) throw new Error('missing zoom buttons');
        await act(async () => zoomIn.click());
        expect(percent()).toBe('125%');
        await act(async () => zoomOut.click());
        expect(percent()).toBe('100%');
        await act(async () => zoomIn.click());
        await act(async () => reset.click());
        expect(percent()).toBe('100%');
    });

    it('滚轮缩放视口（不用按 ctrl）', async () => {
        fire(triggerOf(), 'dblclick');
        const viewport = document.body.querySelector<HTMLElement>('[data-slot="media-zoom-viewport"]');
        if (viewport === null) throw new Error('missing viewport');
        const percent = (): string =>
            document.body.querySelector<HTMLElement>('[data-slot="media-zoom-percent"]')?.textContent ?? '';
        act(() => {
            viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true }));
        });
        expect(percent()).not.toBe('100%');
        const zoomedIn = percent();
        act(() => {
            viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true, cancelable: true }));
        });
        expect(percent()).toBe('100%');
        expect(zoomedIn).toBe('135%');
    });

    it('拖底边把浮层调高', async () => {
        fire(triggerOf(), 'dblclick');
        const panel = panelOf();
        const handle = document.body.querySelector<HTMLElement>('[data-slot="media-zoom-resize"]');
        if (panel === null || handle === null) throw new Error('missing resize handle');
        const before = panel.style.height;
        const startY = 100;
        act(() => {
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientY: startY, button: 0 }));
        });
        act(() => {
            window.dispatchEvent(new PointerEvent('pointermove', { clientY: startY + 60 }));
        });
        act(() => {
            window.dispatchEvent(new PointerEvent('pointerup', { clientY: startY + 60 }));
        });
        const after = panel.style.height;
        expect(after).not.toBe(before);
        expect(Math.round(Number.parseFloat(after)) - Math.round(Number.parseFloat(before))).toBe(60);
    });
});
