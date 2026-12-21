// @vitest-environment happy-dom
// message-source-inline.test.tsx —— 用户消息「看源码」内联展开（u43）：
// 点图标在发言下方展开文本块（与 tool 的调用原文 / 助理结论正文同款），再点收起；不再弹层。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TimelineEntry } from '@diy-agent/chat-core';

import { ChatViewProvider } from '@diy-agent/agent-ui-shadcn';

import { EntryView } from '../src/chat-view/entry';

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

describe('用户消息看源码：内联展开（u43）', () => {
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

    const click = async (element: Element): Promise<void> => {
        await act(async () => {
            element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
    };

    it('点源码图标 → 发言下方出现源码块（不弹层）；再点收起', async () => {
        const source = 'chat:\n  - from: "human:我"\n    text: 你好';
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{ userMessageSource: () => source }}>
                    <EntryView entry={USER_ENTRY} chatId="demo" />
                </ChatViewProvider>,
            );
        });
        expect(container.textContent).not.toContain('消息源码');

        const button = container.querySelector('button[aria-label="看源码（发给模型的消息）"]');
        expect(button).not.toBeNull();
        expect(button?.getAttribute('aria-expanded')).toBe('false');

        await click(button!);
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(container.textContent).toContain('消息源码');
        expect(container.textContent).toContain('from: "human:我"');
        expect(button?.getAttribute('aria-expanded')).toBe('true');

        await click(button!);
        expect(container.textContent).not.toContain('消息源码');
        expect(button?.getAttribute('aria-expanded')).toBe('false');
    });

    it('跨 bot 消息（assistant + origin）：不新增头部图标，底部总结栏图标看源码（u45）', async () => {
        const crossBot: TimelineEntry = {
            key: 'turn-1:bot-diy',
            kind: 'assistant',
            turnId: 'turn-1',
            author: { id: 'bot:diy', name: 'diy', color: '', role: 'bot' },
            parts: [{ kind: 'text', text: 'hello' }],
            streaming: false,
            deliveries: [],
            visibility: { scope: 'public', recipients: [] },
            origin: { chatId: '01a29612-5594-70df-a6e2-7ed589f72658', name: 'diy' },
            turn: { startedAt: 1000, endedAt: 2000 },
            at: 1000,
        };
        const source = 'chat:\n  - from: agent:diy\n    text: hello\n    chat: diy';
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{ userMessageSource: (entry) => (entry.origin === undefined ? undefined : source) }}>
                    <EntryView entry={crossBot} chatId="demo" />
                </ChatViewProvider>,
            );
        });
        // 头部（标题行）不再多一颗；底部结算行只有一颗（看源码，不另画「看这一轮的结论正文」）
        const buttons = [...container.querySelectorAll('button[aria-label="看源码（发给模型的消息）"]')];
        expect(buttons).toHaveLength(1);
        expect(container.querySelector('button[aria-label="看这一轮的结论正文"]')).toBeNull();
        const button = buttons[0]!;
        expect(button.closest('.mt-2')).not.toBeNull();
        await click(button);
        expect(container.textContent).toContain('消息源码');
        expect(container.textContent).toContain('from: agent:diy');
        expect(container.textContent).toContain('chat: diy');
        await click(button);
        expect(container.textContent).not.toContain('消息源码');
    });
});
