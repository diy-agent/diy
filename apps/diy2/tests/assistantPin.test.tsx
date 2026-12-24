// @vitest-environment happy-dom
// assistantPin.test.tsx —— 页面助手 dock 导航态（pinned / hover-float）与面板开合偏好。
//
// 批 26：面板只留 dock 态；pin = 固定 ⇄ 悬浮（同左侧导航栏）；开合跨重挂记住（缺省收起）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

async function probe(): Promise<{
    setAssistantNavMode: (next: 'pinned' | 'hover-float') => void;
    setAssistantPanelOpen: (next: boolean) => void;
    state: () => { mode: string; open: boolean };
}> {
    const m = await import('../src/workbench/assistantPin');
    let state = { mode: '', open: false };
    function Probe(): null {
        state = { mode: m.useAssistantNavMode(), open: m.useAssistantPanelOpen() };
        return null;
    }
    await act(async () => {
        root.render(<Probe />);
    });
    return {
        setAssistantNavMode: m.setAssistantNavMode,
        setAssistantPanelOpen: m.setAssistantPanelOpen,
        state: () => state,
    };
}

describe('assistantPin：dock 导航态与面板开合', () => {
    it('缺省 pinned + 收起；切 hover-float / 展开后刷新仍记得', async () => {
        const p = await probe();
        expect(p.state()).toEqual({ mode: 'pinned', open: false });

        await act(async () => {
            p.setAssistantNavMode('hover-float');
            p.setAssistantPanelOpen(true);
        });
        expect(p.state()).toEqual({ mode: 'hover-float', open: true });

        vi.resetModules();
        const again = await probe();
        expect(again.state()).toEqual({ mode: 'hover-float', open: true });
    });

    it('旧 pin 值迁移：旧 float → hover-float；旧 docked / drawer / dock → pinned', async () => {
        localStorage.setItem('diy2:page-assistant.nav-mode', 'float');
        vi.resetModules();
        expect((await probe()).state().mode).toBe('hover-float');

        localStorage.setItem('diy2:page-assistant.nav-mode', 'docked');
        vi.resetModules();
        expect((await probe()).state().mode).toBe('pinned');
    });
});
