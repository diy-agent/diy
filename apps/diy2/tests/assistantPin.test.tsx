// @vitest-environment happy-dom
// assistantPin.test.tsx —— 页面助手 pin：悬浮 ⇄ 上次钉住形态（抽屉/停靠），记住上次选择。
//
// 标题栏只有 2 颗按钮（批 3 u12）：悬浮态 = pin + 收起；停靠/抽屉态 = pin + 抽屉⇄停靠切换。
// 这里只测状态层：pin 回切永远去「上次选的」抽屉/停靠，且落盘（刷新还认）。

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

/** 挂一个探针组件，读两个 hook 的值（用动态 import 拿一份新加载的模块状态） */
async function probe(): Promise<{
    setAssistantPin: (next: 'float' | 'drawer' | 'dock') => void;
    state: () => { pin: string; lastDock: string };
}> {
    const m = await import('../src/workbench/assistantPin');
    let state = { pin: '', lastDock: '' };
    function Probe(): null {
        state = { pin: m.useAssistantPin(), lastDock: m.useAssistantLastDock() };
        return null;
    }
    await act(async () => {
        root.render(<Probe />);
    });
    return { setAssistantPin: m.setAssistantPin, state: () => state };
}

describe('assistantPin：pin 记住上次钉住形态', () => {
    it('缺省 float + 上次 dock；钉到 drawer 再回 float 仍记 drawer；随后切 dock 记 dock 并落盘', async () => {
        const p = await probe();
        expect(p.state()).toEqual({ pin: 'float', lastDock: 'dock' });

        await act(async () => {
            p.setAssistantPin('drawer');
        });
        expect(p.state()).toEqual({ pin: 'drawer', lastDock: 'drawer' });

        // 回悬浮：lastDock 留着（下次 pin 回 drawer）
        await act(async () => {
            p.setAssistantPin('float');
        });
        expect(p.state()).toEqual({ pin: 'float', lastDock: 'drawer' });

        // 钉住态第二颗按钮切到 dock
        await act(async () => {
            p.setAssistantPin('dock');
        });
        expect(p.state()).toEqual({ pin: 'dock', lastDock: 'dock' });

        // 刷新（重新加载模块）仍记得
        vi.resetModules();
        const again = await probe();
        expect(again.state()).toEqual({ pin: 'dock', lastDock: 'dock' });
    });
});
