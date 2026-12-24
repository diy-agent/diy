// @vitest-environment happy-dom
// pageAssistantStatus.test.tsx —— 批 26：浮动球头像状态与任务图标一致 + 问号 / 未读 / 草稿角标。
import type { ComponentType } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
    running: 0,
    broken: 0,
    unread: 0,
    asking: 0,
    draft: false,
}));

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
    PendingAskBadge: ({ title }: { title?: string }) => (
        <span title={title} aria-label="有提问等你回答" />
    ),
    UnreadBadge: ({ count }: { count: number }) => <span aria-label="有未读消息">{count}</span>,
    DraftBadge: () => <span aria-label="有未提交的草稿" />,
    EdgeHandle: () => null,
    useRunningOf: () => state.running,
    useBrokenOf: () => state.broken,
    useUnreadOf: () => state.unread,
    usePendingAskOf: () => state.asking,
    useHasDraft: () => state.draft,
    useMarkChatRead: () => {},
}));

let container: HTMLDivElement;
let root: Root;
let act: typeof import('react').act;

beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    state.running = 0;
    state.broken = 0;
    state.unread = 0;
    state.asking = 0;
    state.draft = false;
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

async function renderBall(): Promise<HTMLElement> {
    const { PageAssistant } = await import('../src/workbench/PageAssistant');
    await act(async () => {
        root.render(<PageAssistant />);
    });
    const ball = container.querySelector<HTMLElement>('[data-page-assistant-root] [data-agent-id="page-assistant.toggle"]');
    if (ball === null) throw new Error('没找到浮动球');
    return ball;
}

describe('浮动球头像状态（与任务图标一致）', () => {
    it('在跑：头像变绿 + 呼吸动效', async () => {
        state.running = 1;
        const ball = await renderBall();
        expect(ball.innerHTML).toContain('text-emerald-400');
        expect(ball.querySelector('.animate-pulse')).not.toBeNull();
    });

    it('上一轮出错：头像变红（压过在跑的颜色）', async () => {
        state.broken = 1;
        state.running = 1;
        const ball = await renderBall();
        expect(ball.innerHTML).toContain('text-destructive');
    });

    it('问号 / 未读 / 草稿三颗角标都挂上', async () => {
        state.asking = 2;
        state.unread = 3;
        state.draft = true;
        const ball = await renderBall();
        expect(ball.querySelector('[aria-label="有提问等你回答"]')).not.toBeNull();
        expect(ball.querySelector('[aria-label="有未读消息"]')?.textContent).toBe('3');
        expect(ball.querySelector('[aria-label="有未提交的草稿"]')).not.toBeNull();
    });

    it('浮动头像球：点一下展开面板，再点折叠（窄栏 28px 收起）', async () => {
        await renderBall();
        const rootOf = (): HTMLElement | null => container.querySelector('[data-page-assistant-root]');
        expect(rootOf()?.hasAttribute('data-docked-collapsed')).toBe(true);
        const floatBall = container.querySelector<HTMLButtonElement>('[data-agent-id="page-assistant.ball"]');
        expect(floatBall).not.toBeNull();
        await act(async () => {
            floatBall?.click();
        });
        expect(rootOf()?.hasAttribute('data-docked-collapsed')).toBe(false);
        await act(async () => {
            floatBall?.click();
        });
        expect(rootOf()?.hasAttribute('data-docked-collapsed')).toBe(true);
    });
});
