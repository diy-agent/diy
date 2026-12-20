// @vitest-environment happy-dom
// loopMode.test.tsx —— 对话模式 chip（普通对话 / Loop 状态）。
//
// 2026-12-19 用户提议的实验：loop 不再是 `/loop:` 指令，而是房间状态 —— 可切换 / 退出；
// 循环结束服务端自动退回普通。这里锁：label 三态、菜单只有两项、点选发出切换意图。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoopModeChip, loopModeLabel } from '../src/components/LoopModeChip';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('loopModeLabel：普通 / Loop 待命 / Loop 第 N 轮', () => {
    it('三种状态各说人话', () => {
        expect(loopModeLabel({ mode: 'normal', active: false })).toBe('普通对话');
        expect(loopModeLabel({ mode: 'loop', active: false })).toBe('Loop 模式');
        expect(loopModeLabel({ mode: 'loop', active: false, policyId: 'mad-research' }, [
            { id: 'mad-research', name: '研究模式', text: '调研' },
        ])).toBe('研究模式');
        expect(
            loopModeLabel({ mode: 'loop', active: true, policyId: 'dev-review', round: 2 }, [
                { id: 'dev-review', name: '开发复审（dev-review）', text: '', builtin: true },
            ]),
        ).toBe('开发复审（dev-review） · 第 2 轮');
    });
});

describe('LoopModeChip：底栏状态切换（只剩 Loop 与普通）', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const click = async (element: Element) => {
        await act(async () => {
            element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
    };

    it('普通对话：菜单只有 普通对话 / Loop 模式 两项，选 Loop ⇒ onChange(loop)', async () => {
        const onChange = vi.fn();
        await act(async () => {
            root.render(<LoopModeChip value={{ mode: 'normal', active: false }} onChange={onChange} />);
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]');
        expect(trigger?.getAttribute('aria-label')).toBe('对话模式：普通对话');

        await click(trigger!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        expect(items.length).toBe(2);
        expect(items[0]!.textContent).toContain('普通对话');
        expect(items[1]!.textContent).toContain('Loop 模式');

        await click(items[1]!);
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange.mock.calls[0]).toEqual(['loop', 'open']);
    });

    it('多个工作模式：菜单列出普通 + 所有模式，选自定义模式 ⇒ onChange(loop, policyId)', async () => {
        const onChange = vi.fn();
        const modes = [
            { id: 'open', name: 'Loop 模式', text: '', builtin: true },
            { id: 'mode-research', name: '研究模式', text: '【研究模式】每轮调研一个小问题', builtin: false },
        ];
        await act(async () => {
            root.render(
                <LoopModeChip
                    value={{ mode: 'loop', active: false, policyId: 'open' }}
                    modes={modes}
                    onChange={onChange}
                />,
            );
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]');
        expect(trigger?.getAttribute('aria-label')).toBe('对话模式：Loop 模式');
        await click(trigger!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        expect(items.length).toBe(3);
        expect(items[2]!.textContent).toContain('研究模式');
        await click(items[2]!);
        expect(onChange).toHaveBeenCalledWith('loop', 'mode-research');
    });

    it('普通对话运转中（running）：chip 禁用，不能选 Loop（避免以为已切换）', async () => {
        const onChange = vi.fn();
        await act(async () => {
            root.render(<LoopModeChip value={{ mode: 'normal', active: false }} running onChange={onChange} />);
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null;
        expect(trigger?.disabled).toBe(true);
        expect(trigger?.getAttribute('title')).toContain('等这一轮结束');
        await click(trigger!);
        expect(document.querySelectorAll('[role="menuitem"]').length).toBe(0);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('循环在跑（running）：仍可点普通对话退出；换模式项被禁用', async () => {
        const onChange = vi.fn();
        await act(async () => {
            root.render(
                <LoopModeChip
                    value={{ mode: 'loop', active: true, policyId: 'dev-review', round: 2 }}
                    running
                    modes={[
                        { id: 'open', name: 'Loop 模式', text: '', builtin: true },
                        { id: 'dev-review', name: '开发复审（dev-review）', text: '', builtin: true },
                    ]}
                    onChange={onChange}
                />,
            );
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement;
        expect(trigger.disabled).toBe(false);
        await click(trigger);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        // 普通对话（可退出）/ open（禁用）/ dev-review（禁用）
        expect(items).toHaveLength(3);
        expect(document.body.textContent ?? '').toContain('等这一轮结束');
        await click(items[1]!);
        expect(onChange).not.toHaveBeenCalledWith('loop', 'open');
        await click(items[0]!);
        expect(onChange).toHaveBeenCalledWith('normal');
    });

    it('循环在跑：显示第 N 轮；选普通对话 = 手工退出 ⇒ onChange(normal)', async () => {
        const onChange = vi.fn();
        await act(async () => {
            root.render(
                <LoopModeChip
                    value={{ mode: 'loop', active: true, policyId: 'dev-review', round: 3 }}
                    modes={[
                        { id: 'open', name: 'Loop 模式', text: '', builtin: true },
                        { id: 'dev-review', name: '开发复审（dev-review）', text: '', builtin: true },
                    ]}
                    onChange={onChange}
                />,
            );
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]');
        expect(trigger?.getAttribute('aria-label')).toBe('对话模式：开发复审（dev-review） · 第 3 轮');
        await click(trigger!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        expect(items[0]!.textContent).toContain('退出当前循环');
        await click(items[0]!);
        expect(onChange).toHaveBeenCalledWith('normal');
        const menuText = items.map((item) => item.textContent ?? '').join('|');
        expect(menuText).toContain('开发复审（dev-review）');
    });
});
