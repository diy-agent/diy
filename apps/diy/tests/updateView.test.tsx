// @vitest-environment happy-dom
// updateView.test.tsx —— 「设置 → 更新」：浏览器直开要说清不可用；有 preload API 时能检查内容更新并展示新版。

import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentUpdateStatus } from '../src/workbench/UpdateView';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let act: typeof import('react').act;

function buttonByText(text: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text)) as
        | HTMLButtonElement
        | undefined;
}

beforeEach(async () => {
    vi.resetModules();
    delete window.diyUpdater;
    delete window.diyContentUpdater;
    container = document.createElement('div');
    document.body.appendChild(container);
    act = (await import('react')).act;
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => {
        root.unmount();
    });
    container.remove();
});

async function renderView(): Promise<void> {
    const { UpdateView } = await import('../src/workbench/UpdateView');
    const { createElement } = await import('react');
    await act(async () => {
        root.render(createElement(UpdateView));
    });
    // 让 status() 的 promise 落地
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe('UpdateView', () => {
    it('没有 preload API（浏览器直开）→ 说明更新只在桌面壳可用', async () => {
        await renderView();
        expect(container.textContent).toContain('更新入口只在桌面壳');
    });

    it('有内容更新 API：展示当前版本，点「检查内容更新」→ 出现新版本与「安装并生效」', async () => {
        const idle: ContentUpdateStatus = { phase: 'idle', currentVersion: '0.1.2', currentSource: 'bundled' };
        const available: ContentUpdateStatus = {
            phase: 'available',
            currentVersion: '0.1.2',
            currentSource: 'bundled',
            latestVersion: '0.1.3',
            registry: 'https://registry.npmmirror.com',
        };
        const check = vi.fn(async () => available);
        window.diyContentUpdater = {
            status: vi.fn(async () => idle),
            check,
            install: vi.fn(async () => ({ ...idle, currentVersion: '0.1.3' })),
            onStatus: () => () => undefined,
        };

        await renderView();
        expect(container.textContent).toContain('0.1.2');
        expect(container.textContent).toContain('内嵌快照');

        const checkBtn = buttonByText('检查内容更新');
        expect(checkBtn).toBeDefined();
        await act(async () => {
            checkBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(check).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('0.1.3');
        expect(container.textContent).toContain('https://registry.npmmirror.com');
        expect(buttonByText('安装并生效')).toBeDefined();
    });
});
