// @vitest-environment happy-dom
// pageAssistantRecoveryNotice.test.tsx —— 恢复提示清单里的「页面助手」行：
// 点名字应该展开悬浮窗（requestOpenAssistant），而不是导航到普通对话页（page-assistant 不在 chat.list 里）。
import type { ReactElement } from 'react';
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
    // PageAssistant 会连带引 settings（导入即 registerPage）
    registerPage: () => {},
    addressOf: (page: string, id?: string) => (id === undefined ? `/${page}` : `/${page}/${id}`),
    // 页面助手内容区 / 状态角标在这个测试里用不到
    ComposerBar: () => null,
    Diy2ChatView: () => null,
    StatusMotionMark: () => null,
    PendingAskBadge: () => null,
    UnreadBadge: () => null,
    DraftBadge: () => null,
    useRunningOf: () => 0,
    useBrokenOf: () => 0,
    useUnreadOf: () => 0,
    usePendingAskOf: () => 0,
    useHasDraft: () => false,
    useMarkChatRead: () => {},
}));

describe('恢复提示清单：页面助手', () => {
    let container: HTMLDivElement;
    let root: Root;
    let act: typeof import('react').act;

    beforeEach(async () => {
        vi.resetModules();
        mocks.list.mockReset().mockResolvedValue({
            bootAt: 1_767_000_000_000,
            chats: [{ id: 'page-assistant', title: '页面助手', messages: 1 }],
        });
        mocks.run.mockReset();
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
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    it('点「页面助手」名字触发展开悬浮窗，不导航到普通对话页', async () => {
        const expand = Array.from(container.querySelectorAll('button')).find((button) =>
            (button.textContent ?? '').includes('看看是哪些'),
        );
        await act(async () => {
            expand!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });

        const name = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === '页面助手',
        );
        expect(name).toBeDefined();
        await act(async () => {
            name!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });

        expect(mocks.navigate).not.toHaveBeenCalled();
        const { assistantOpenSignalOf } = await import('../src/workbench/assistantPin');
        expect(assistantOpenSignalOf()).toBe(1);
    });

    it('黏合态：收缩也占右侧窄栏（不是浮动球）；收到展开信号从窄栏展开', async () => {
        const { setAssistantPin, requestOpenAssistant } = await import('../src/workbench/assistantPin');
        const { PageAssistant } = await import('../src/workbench/PageAssistant');
        await act(async () => {
            setAssistantPin('docked');
        });
        await act(async () => {
            root.render(<PageAssistant />);
        });
        const rootOf = (): HTMLElement | null => container.querySelector('[data-page-assistant-root]');
        // 展开态：右侧 aside（flex 兄弟，占布局）
        expect(rootOf()?.tagName).toBe('ASIDE');
        const collapse = container.querySelector<HTMLButtonElement>('button[data-agent-id="page-assistant.toggle"]');
        await act(async () => {
            collapse?.click();
        });
        // 收缩态仍占窄栏（aside 宽度 = rail），不是浮动头像球
        expect(rootOf()?.hasAttribute('data-docked-collapsed')).toBe(true);
        expect(rootOf()?.style.width).toBe('28px');

        await act(async () => {
            requestOpenAssistant();
        });
        expect(rootOf()?.hasAttribute('data-docked-collapsed')).toBe(false);
    });

    it('黏合态收到展开信号给可见反馈（不默默无反应）', async () => {
        const { setAssistantPin, requestOpenAssistant } = await import('../src/workbench/assistantPin');
        const { PageAssistant } = await import('../src/workbench/PageAssistant');
        await act(async () => {
            setAssistantPin('docked');
        });
        await act(async () => {
            root.render(<PageAssistant />);
        });
        const rootOf = (): Element | null => container.querySelector('[data-page-assistant-root]');
        expect(rootOf()?.getAttribute('data-open-flash')).toBeNull();

        await act(async () => {
            requestOpenAssistant();
        });
        expect(rootOf()?.getAttribute('data-open-flash')).toBe('true');
    });

    it('FloatingAssistant 收到展开信号后从折叠态展开（不抢首次挂载）', async () => {
        const { FloatingAssistant } = await import('../src/workbench/FloatingAssistant');
        const { requestOpenAssistant, useAssistantOpenSignal } = await import('../src/workbench/assistantPin');
        function Host(): ReactElement {
            const signal = useAssistantOpenSignal();
            return (
                <FloatingAssistant title="页面助手" storageKey="test:assistant" defaultOpen={false} openSignal={signal}>
                    <div>助手内容</div>
                </FloatingAssistant>
            );
        }
        await act(async () => {
            root.render(<Host />);
        });
        expect(container.textContent).not.toContain('助手内容');
        expect(container.querySelector('button[aria-label="展开页面助手"]')).not.toBeNull();

        await act(async () => {
            requestOpenAssistant();
        });
        expect(container.textContent).toContain('助手内容');
    });
});
