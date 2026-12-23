// @vitest-environment happy-dom
// recoveryNotice.test.tsx —— 启动恢复提示条：展开 / 勾选 / 跳过 / 恢复按钮都必须有可见响应。
//
// 2026-12-21 用户报：提示条能看见，但「看看是哪些」「跳过」点不动，只有「恢复已选」能发请求。
// 这里用真实 React 根渲染 + 点击，钉住每个动作都会重新渲染（不是只改模块对象）。

import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    list: vi.fn(),
    run: vi.fn(),
    navigate: vi.fn(),
}));

vi.mock('@diy-agent/entity-chat', () => ({
    diy2: {
        recovery: {
            list: () => mocks.list(),
            run: (input: unknown) => mocks.run(input),
        },
    },
    navigate: (...args: unknown[]) => mocks.navigate(...args),
    chatAddressOf: (room: { id: string }) => room.id,
}));

const CHATS = {
    bootAt: 1_767_000_000_000,
    chats: [
        { id: 'c1', title: '房间一', messages: 3, idleMs: 120_000 },
        { id: 'c2', title: '房间二', messages: 1 },
    ],
};

describe('RecoveryNotice：动作都要重渲染', () => {
    let container: HTMLDivElement;
    let root: Root;
    let act: typeof import('react').act;

    beforeEach(async () => {
        vi.resetModules();
        mocks.list.mockReset().mockResolvedValue(CHATS);
        mocks.run.mockReset().mockResolvedValue({ chats: ['c1'] });
        mocks.navigate.mockReset();
        localStorage.clear();

        container = document.createElement('div');
        document.body.appendChild(container);
        act = (await import('react')).act;
        const { createRoot } = await import('react-dom/client');
        root = createRoot(container);
        const { RecoveryNotice } = await import('../src/workbench/RecoveryNotice');
        await act(async () => {
            root.render(<RecoveryNotice />);
        });
        // 等 effect 里的 recovery.list Promise 落地
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    const click = async (element: Element | null): Promise<void> => {
        expect(element).not.toBeNull();
        await act(async () => {
            element!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
    };

    const buttonByText = (text: string): HTMLButtonElement => {
        const found = Array.from(container.querySelectorAll('button')).find((button) =>
            (button.textContent ?? '').includes(text),
        );
        if (found === undefined) throw new Error(`找不到按钮：${text}`);
        return found;
    };

    it('展开清单、取消勾选、跳过都会立刻反映到界面', async () => {
        expect(container.textContent).toContain('上次还有 2 项没跑完');

        await click(buttonByText('看看是哪些'));
        expect(buttonByText('收起').getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('还有消息没处理');
        expect(container.textContent).toContain('房间一');
        expect(container.textContent).toContain('房间二');
        expect(container.textContent).toContain('静了 2 分钟');

        await click(container.querySelector('[aria-label="恢复 房间一"]'));
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');
        expect(container.querySelector('[aria-label="恢复 房间一"]')?.getAttribute('aria-checked')).toBe('false');

        await click(buttonByText('跳过'));
        expect(container.textContent).not.toContain('上次还有');
        expect(localStorage.getItem('diy2:recovery:dismissed')).toBe(
            JSON.stringify({ bootAt: CHATS.bootAt, chats: ['c1', 'c2'] }),
        );
    });

    it('恢复已选：只提交勾选项，完成后隐藏提示', async () => {
        await click(buttonByText('看看是哪些'));
        await click(container.querySelector('[aria-label="恢复 房间二"]'));
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');

        await click(buttonByText('恢复已选的'));
        await act(async () => {
            await Promise.resolve();
        });
        expect(mocks.run).toHaveBeenCalledWith({ chats: ['c1'] });
        expect(container.textContent).not.toContain('上次还有');
        // 恢复完也记指纹：刷新后再拉回同一份清单（服务端缓存可重复读）不该又弹
        expect(localStorage.getItem('diy2:recovery:dismissed')).toBe(
            JSON.stringify({ bootAt: CHATS.bootAt, chats: ['c1', 'c2'] }),
        );
    });

    it('刷新（模块重置）后同一份清单不再提示；新一次启动（新 bootAt）的清单会重新提示', async () => {
        // 服务端恢复清单现在可重复读（结果缓存）：刷新/重连/第二个标签页再拉拿到的是同一份。
        // 「只提示一次」归前端指纹：同 bootAt + 同房间 ids = 已处理过 → 不再弹。
        await click(buttonByText('跳过'));
        await act(async () => root.unmount());

        const mountFresh = async (payload: typeof CHATS): Promise<void> => {
            mocks.list.mockResolvedValue(payload);
            vi.resetModules();
            act = (await import('react')).act;
            const { createRoot } = await import('react-dom/client');
            root = createRoot(container);
            const { RecoveryNotice } = await import('../src/workbench/RecoveryNotice');
            await act(async () => {
                root.render(<RecoveryNotice />);
            });
            await act(async () => {
                await Promise.resolve();
                await Promise.resolve();
            });
        };

        await mountFresh(CHATS);
        expect(container.textContent).not.toContain('上次还有');

        await act(async () => root.unmount());
        await mountFresh({ ...CHATS, bootAt: CHATS.bootAt + 60_000 });
        expect(container.textContent).toContain('上次还有 2 项没跑完');
    });
});
