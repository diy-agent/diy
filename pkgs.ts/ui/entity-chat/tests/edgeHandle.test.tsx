// @vitest-environment happy-dom
// edgeHandle.test.tsx —— 批 26 u67：侧栏边缘把手（点击切换 / 上下拖拉 / 半透明 hover 不透明）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EdgeHandle } from '../src/components/EdgeHandle';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    container.getBoundingClientRect = (): DOMRect =>
        ({ top: 0, height: 400, left: 0, width: 200, right: 200, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function mount(onToggle: () => void): HTMLButtonElement {
    // 组件量 parentElement 的 rect（= container，已 stub 成 400 高）
    act(() => {
        root.render(<EdgeHandle side="left" storageKey="test-handle" expanded={false} onToggle={onToggle} />);
    });
    const button = container.querySelector<HTMLButtonElement>('[data-edge-handle="left"]');
    if (button === null) throw new Error('没渲染把手');
    return button;
}

describe('EdgeHandle', () => {
    it('点击切换展开/缩回；默认半透明、hover 与所在侧栏悬停时变不透明', () => {
        const onToggle = vi.fn();
        const button = mount(onToggle);
        expect(button.getAttribute('aria-label')).toBe('展开侧栏');
        // 缺省垂直居中（null 当 0 会被当成顶部 —— 牛角尖回归网）
        expect(button.style.top).toBe('calc(50% - 24px)');
        expect(button.className).toContain('opacity-60');
        expect(button.className).toContain('bg-sidebar-accent');
        // u73：更窄（12px）且箭头图标跟着收小
        expect(button.style.width).toBe('12px');
        expect(button.className).toContain('group-hover:opacity-100');
        expect(button.className).toContain('hover:opacity-100');
        act(() => {
            button.click();
        });
        expect(onToggle).toHaveBeenCalledOnce();
    });

    it('u71：把手是带箭头的圆角小牌（不是细条），收起/展开时箭头方向翻转', () => {
        const onToggle = vi.fn();
        const button = mount(onToggle);
        expect(button.className).not.toContain('w-1');
        // 左侧栏收起态：箭头指向右（展开方向）
        expect(button.querySelector('[data-handle-arrow="right"]')).not.toBeNull();
        act(() => {
            root.render(<EdgeHandle side="left" storageKey="test-handle" expanded onToggle={onToggle} />);
        });
        const expandedButton = container.querySelector<HTMLButtonElement>('[data-edge-handle="left"]');
        // 左侧栏展开态：箭头指向左（收起方向）
        expect(expandedButton?.querySelector('[data-handle-arrow="left"]')).not.toBeNull();
        // 右侧栏（助手）：展开时指向右（往右收）
        act(() => {
            root.render(<EdgeHandle side="right" storageKey="test-handle" expanded onToggle={onToggle} />);
        });
        const rightButton = container.querySelector<HTMLButtonElement>('[data-edge-handle="right"]');
        expect(rightButton?.querySelector('[data-handle-arrow="right"]')).not.toBeNull();
    });

    it('上下拖拉移动位置并落盘；拖拉不触发点击', () => {
        const onToggle = vi.fn();
        const button = mount(onToggle);
        act(() => {
            button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientY: 200 }));
        });
        act(() => {
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientY: 300 }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientY: 300 }));
        });
        act(() => {
            button.click();
        });
        expect(onToggle).not.toHaveBeenCalled();
        const saved = Number(localStorage.getItem('diy2:edge-handle:test-handle'));
        // usable = 400 - 48 = 352；y = 300 - 24 = 276 → 276/352 ≈ 0.784
        expect(saved).toBeGreaterThan(0.75);
        expect(saved).toBeLessThan(0.81);
        expect(button.style.top).toContain('calc(');
    });
});
