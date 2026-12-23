// @vitest-environment happy-dom
// floatingAssistantDefault.test.tsx —— 全局页面助手默认收成头像球（不默认展开）。
//
// 2026-12-22 用户：「全局助手默认为头像状态不要默认为展开状态」。
// 组件缺省仍是展开（迁移页助手照旧），只有主 app 的 PageAssistant 传 defaultOpen={false}。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FloatingAssistant } from '../src/workbench/FloatingAssistant';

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
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('FloatingAssistant 初始形态', () => {
    it('defaultOpen={false} → 初始只有头像球；点开后出现内容', async () => {
        await act(async () => {
            root.render(
                <FloatingAssistant title="页面助手" storageKey="test:pos" defaultOpen={false}>
                    <div>助手内容</div>
                </FloatingAssistant>,
            );
        });
        expect(container.textContent).not.toContain('助手内容');
        const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="展开页面助手"]');
        expect(toggle).not.toBeNull();

        await act(async () => {
            toggle?.click();
        });
        expect(container.textContent).toContain('助手内容');
    });

    it('不传 defaultOpen → 仍默认展开（迁移页助手等老宿主不变）', async () => {
        await act(async () => {
            root.render(
                <FloatingAssistant title="迁移助手" storageKey="test:pos2">
                    <div>助手内容</div>
                </FloatingAssistant>,
            );
        });
        expect(container.textContent).toContain('助手内容');
    });
});
