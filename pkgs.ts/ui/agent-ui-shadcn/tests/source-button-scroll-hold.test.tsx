// @vitest-environment happy-dom
// source-button-scroll-hold.test.tsx —— 源码按钮展开时保持滚动位置（批 18 / u47）：
// 点击带 data-scroll-hold 的按钮前，先让 MessageScroller 退出 following-bottom（派发一次
// 零位移 wheel 触发 userScrollIntent），否则内容向下撑高时自动滚到底、按钮被挤走。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TimelineEntry } from '@diy-agent/chat-core';
import { MessageScrollerProvider } from '@diy-agent/ui-shadcn';

import { ChatViewProvider } from '@diy-agent/agent-ui-shadcn';

import { ThreadViewport } from '../src/chat-view/message-list';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const USER_ENTRY: TimelineEntry = {
    key: 'u-1',
    kind: 'user',
    turnId: 'turn-1',
    author: { id: 'human:我', name: '我', color: '', role: 'human' },
    parts: [{ kind: 'text', text: '你好' }],
    streaming: false,
    deliveries: [],
    visibility: { scope: 'public', recipients: [] },
    at: 1000,
};

describe('源码按钮：点击前通知滚动器退出跟随底部（u47）', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('点用户消息的看源码按钮 → 在滚动视口上派发一次 wheel（userScrollIntent）', async () => {
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{ userMessageSource: () => 'chat:\n  - text: 你好' }}>
                    <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                        <ThreadViewport entries={[USER_ENTRY]} chatId="demo" />
                    </MessageScrollerProvider>
                </ChatViewProvider>,
            );
        });
        const viewport = container.querySelector('[data-slot="message-scroller-viewport"]');
        expect(viewport).not.toBeNull();
        const seen: string[] = [];
        viewport!.addEventListener('wheel', () => seen.push('wheel'));
        const button = container.querySelector('button[aria-label="看源码（发给模型的消息）"]');
        expect(button).not.toBeNull();
        await act(async () => {
            button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(seen).toEqual(['wheel']);
        // 面板确实展开了（行为没被拦截）
        expect(container.textContent).toContain('消息源码');
    });
});
