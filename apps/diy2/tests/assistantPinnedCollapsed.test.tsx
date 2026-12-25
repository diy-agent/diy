// @vitest-environment happy-dom
// assistantPinnedCollapsed.test.tsx —— u70：全局助手固定态收起时不占窄栏（彻底消失，靠头像球拉起）；
// 只有悬浮态（hover-float）才保留 28px 窄栏。

import type { ComponentType } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@diy-agent/entity-chat', () => ({
    diy2: {},
    navigate: () => {},
    registerPage: () => {},
    addressOf: (page: string, id?: string) => (id === undefined ? `/${page}` : `/${page}/${id}`),
    ComposerBar: () => null,
    Diy2ChatView: () => null,
    StatusMotionMark: ({ icon: Icon, iconClass }: { icon: ComponentType<{ className?: string }>; iconClass?: string }) => (
        <Icon className={`${iconClass ?? ''} animate-pulse`} />
    ),
    PendingAskBadge: () => null,
    UnreadBadge: () => null,
    DraftBadge: () => null,
    EdgeHandle: () => null,
    useRunningOf: () => 0,
    useBrokenOf: () => 0,
    useUnreadOf: () => 0,
    usePendingAskOf: () => 0,
    useHasDraft: () => false,
    useMarkChatRead: () => {},
}));

let container: HTMLDivElement;
let root: Root;
let act: typeof import('react').act;

beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    act = (await import('react')).act;
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('u70 固定态收起不占窄栏', () => {
    it('pinned 收起 → 只剩头像球，没有 aside 窄栏', async () => {
        const { PageAssistant } = await import('../src/workbench/PageAssistant');
        await act(async () => {
            root.render(<PageAssistant />);
        });
        expect(container.querySelector('[data-assistant-ball]')).not.toBeNull();
        expect(container.querySelector('[data-page-assistant-root]')).toBeNull();
    });

    it('pinned 展开 → aside 出现；悬浮态收起仍保留窄栏', async () => {
        const pin = await import('../src/workbench/assistantPin');
        const { PageAssistant } = await import('../src/workbench/PageAssistant');
        await act(async () => {
            root.render(<PageAssistant />);
        });
        await act(async () => {
            pin.setAssistantPanelOpen(true);
        });
        expect(container.querySelector('[data-page-assistant-root]')).not.toBeNull();

        // 切到悬浮态并收起 → aside 仍在（窄栏占位防遮挡）
        await act(async () => {
            pin.setAssistantPanelOpen(false);
            pin.setAssistantNavMode('hover-float');
        });
        expect(container.querySelector('[data-page-assistant-root]')).not.toBeNull();
    });
});
