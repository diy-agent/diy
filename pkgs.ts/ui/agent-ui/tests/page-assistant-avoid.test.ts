// @vitest-environment happy-dom
// page-assistant-avoid.test.ts —— 页面助手浮窗的自动避让约定（批 8 / u30）。
//
// 判据：
//   ① blockedByPageAssistant 只在「命中点落在 [data-page-assistant-root] 里」时为真（命中自己不算）；
//   ② hidePageAssistantOverlay 把浮窗改透明 + 不接指针，恢复函数还原原内联样式（幂等）。

import { describe, expect, it } from 'vitest';

import { blockedByPageAssistant, hidePageAssistantOverlay } from '@diy-agent/agent-ui';

function giveBox(el: Element): void {
    el.getBoundingClientRect = () =>
        ({
            left: 100,
            top: 100,
            right: 200,
            bottom: 140,
            width: 100,
            height: 40,
            x: 100,
            y: 100,
            toJSON: () => ({}),
        }) as DOMRect;
}

function hitTest(hit: Element | null): void {
    (document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => hit;
}

describe('page-assistant-avoid：浮窗遮挡判定', () => {
    it('命中点在 [data-page-assistant-root] 里 → 被助手挡住；命中自己 → 不算', () => {
        document.body.innerHTML = `
            <button id="save">保存</button>
            <div data-page-assistant-root><div id="bubble">页面助手</div></div>`;
        const button = document.getElementById('save')!;
        giveBox(button);

        hitTest(document.getElementById('bubble')!);
        expect(blockedByPageAssistant(button)).toBe(true);

        hitTest(button);
        expect(blockedByPageAssistant(button)).toBe(false);

        hitTest(null);
        expect(blockedByPageAssistant(button)).toBe(false);
    });
});

describe('page-assistant-avoid：临时隐藏浮窗与恢复', () => {
    it('把根节点设成透明 + pointer-events none；恢复函数还原原来的内联样式（多次调用幂等）', () => {
        document.body.innerHTML = `<div data-page-assistant-root id="root" style="opacity: 0.9; pointer-events: auto">助手</div>`;
        const root = document.getElementById('root')! as HTMLElement;
        const restore = hidePageAssistantOverlay();
        expect(root.style.opacity).toBe('0');
        expect(root.style.pointerEvents).toBe('none');

        restore();
        expect(root.style.opacity).toBe('0.9');
        expect(root.style.pointerEvents).toBe('auto');
        restore(); // 幂等：再调一次不会把样式改坏
        expect(root.style.opacity).toBe('0.9');
    });

    it('没有浮窗时是 noop（不抛错）', () => {
        document.body.innerHTML = `<button>保存</button>`;
        const restore = hidePageAssistantOverlay();
        expect(typeof restore).toBe('function');
        expect(() => restore()).not.toThrow();
    });
});
