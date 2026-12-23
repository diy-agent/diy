// @vitest-environment happy-dom
// recoveryReconnect.test.tsx —— 后端重启、页面不刷新（WS 重连）时恢复提示条要默认可恢复项。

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
    connectionListeners: new Set<(connected: boolean) => void>(),
}));

vi.mock('@diy-agent/entity-chat', () => ({
    diy2: {
        recovery: {
            list: () => mocks.list(),
            run: (input: unknown) => mocks.run(input),
        },
        subscribeConnection: (listener: (connected: boolean) => void) => {
            mocks.connectionListeners.add(listener);
            return () => mocks.connectionListeners.delete(listener);
        },
    },
    navigate: (...args: unknown[]) => mocks.navigate(...args),
    chatAddressOf: (room: { id: string }) => room.id,
}));

const OLD_LIST = {
    bootAt: 1_767_000_000_000,
    chats: [{ id: 'c-old', title: '旧房间', messages: 1 }],
};
const NEW_LIST = {
    bootAt: 1_767_000_060_000,
    chats: [{ id: 'c-new', title: '助理:UI操纵', messages: 1, idleMs: 0 }],
};

describe('RecoveryNotice 重连', () => {
    let container: HTMLDivElement;
    let root: Root;
    let act: typeof import('react').act;

    beforeEach(async () => {
        vi.resetModules();
        mocks.list.mockReset().mockResolvedValue(OLD_LIST);
        mocks.run.mockReset().mockResolvedValue({ chats: [] });
        mocks.navigate.mockReset();
        mocks.connectionListeners.clear();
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

    const fireConnected = async (nextList: typeof OLD_LIST): Promise<void> => {
        mocks.list.mockResolvedValue(nextList);
        await act(async () => {
            for (const listener of mocks.connectionListeners) listener(true);
            await Promise.resolve();
            await Promise.resolve();
        });
    };

    it('重连到新一次启动的清单：新房间缺省勾选，点击勾选可用', async () => {
        expect(container.textContent).toContain('上次还有 1 项没跑完');
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');

        // 后端重启：清单换成新 bootAt 的新房间；不刷新页面，靠 WS 重连触发重拉
        await fireConnected(NEW_LIST);

        expect(container.textContent).toContain('上次还有 1 项没跑完');
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');

        await click(buttonByText('看看是哪些'));
        expect(container.textContent).toContain('助理:UI操纵');
        const box = container.querySelector('[aria-label="恢复 助理:UI操纵"]');
        expect(box?.getAttribute('aria-checked')).toBe('true');

        // 勾选可来回切（不是只能看不能改）
        await click(box);
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 0 项');
        await click(container.querySelector('[aria-label="恢复 助理:UI操纵"]'));
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');
    });

    it('同一份清单（同 bootAt）重连重拉：保留用户的取消勾选，新冒出的房间缺省勾上', async () => {
        await click(buttonByText('看看是哪些'));
        await click(container.querySelector('[aria-label="恢复 旧房间"]'));
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 0 项');

        await fireConnected({
            bootAt: OLD_LIST.bootAt,
            chats: [...OLD_LIST.chats, { id: 'c-newer', title: '新加入', messages: 1 }],
        });

        expect(container.querySelector('[aria-label="恢复 旧房间"]')?.getAttribute('aria-checked')).toBe('false');
        expect(container.querySelector('[aria-label="恢复 新加入"]')?.getAttribute('aria-checked')).toBe('true');
        expect(buttonByText('恢复已选的').textContent).toContain('恢复已选的 1 项');
    });

    it('重连到空清单的新启动：旧横条不再残留', async () => {
        expect(container.textContent).toContain('上次还有 1 项没跑完');
        await fireConnected({ bootAt: NEW_LIST.bootAt, chats: [] });
        expect(container.textContent).not.toContain('上次还有');
    });
});
