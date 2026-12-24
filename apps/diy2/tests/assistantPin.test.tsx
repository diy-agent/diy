// @vitest-environment happy-dom
// assistantPin.test.tsx —— 页面助手形态（float / docked）与自动收缩偏好。
//
// 批 26：drawer + dock 合并成 docked（旧值读回来迁移成 docked）；pin 按钮改作自动收缩开关。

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

/** 挂一个探针组件，读两态（用动态 import 拿一份新加载的模块状态） */
async function probe(): Promise<{
    setAssistantPin: (next: 'float' | 'docked') => void;
    setAssistantAutoCollapse: (next: boolean) => void;
    state: () => { pin: string; autoCollapse: boolean };
}> {
    const m = await import('../src/workbench/assistantPin');
    let state = { pin: '', autoCollapse: false };
    function Probe(): null {
        state = { pin: m.useAssistantPin(), autoCollapse: m.useAssistantAutoCollapse() };
        return null;
    }
    await act(async () => {
        root.render(<Probe />);
    });
    return {
        setAssistantPin: m.setAssistantPin,
        setAssistantAutoCollapse: m.setAssistantAutoCollapse,
        state: () => state,
    };
}

describe('assistantPin：形态与自动收缩', () => {
    it('缺省 float + 自动收缩关；切 docked / 开自动收缩后刷新仍记得', async () => {
        const p = await probe();
        expect(p.state()).toEqual({ pin: 'float', autoCollapse: false });

        await act(async () => {
            p.setAssistantPin('docked');
            p.setAssistantAutoCollapse(true);
        });
        expect(p.state()).toEqual({ pin: 'docked', autoCollapse: true });

        vi.resetModules();
        const again = await probe();
        expect(again.state()).toEqual({ pin: 'docked', autoCollapse: true });
    });

    it('旧值 drawer / dock 读回来迁移成 docked', async () => {
        localStorage.setItem('diy2:page-assistant.pin', 'drawer');
        vi.resetModules();
        const p = await probe();
        expect(p.state().pin).toBe('docked');

        localStorage.setItem('diy2:page-assistant.pin', 'dock');
        vi.resetModules();
        const q = await probe();
        expect(q.state().pin).toBe('docked');
    });
});
