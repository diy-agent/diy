// @vitest-environment happy-dom
// conclusion-blank-lines.test.tsx —— 结论正文不拼空行（2026-12-21 用户反馈）：
// 一轮里工具调用每步会落 `text: ''` 的 chat 条目（实测一轮 52 条），拼结论时没滤就会
// 在正文前拼出上百个换行，把内容挤到最下面。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TimelineEntry, TimelinePart } from '@diy-agent/chat-core';

import { ChatViewProvider } from '@diy-agent/agent-ui-shadcn';
import { EntryView } from '../src/chat-view/entry';
import { plainTextOf } from '../src/chat-view/shared';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('结论正文不拼空行', () => {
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

    it('plainTextOf 滤掉空 / 纯空白 text part，首尾不留换行', () => {
        const parts = [
            { kind: 'text', text: '' },
            { kind: 'text', text: '  \n ' },
            { kind: 'text', text: '第一段' },
            { kind: 'text', text: '' },
            { kind: 'text', text: '第二段\n' },
            { kind: 'text', text: '\n\n' },
        ] as TimelinePart[];
        expect(plainTextOf(parts)).toBe('第一段\n\n第二段');
    });

    it('助理消息的结论正文面板不含前导空行（空 text part 不参与拼接）', async () => {
        const entry: TimelineEntry = {
            key: 'turn-1:bot',
            kind: 'assistant',
            turnId: 'turn-1',
            author: { id: 'bot:x', name: '助手', color: '', role: 'bot' },
            parts: [
                { kind: 'text', text: '' },
                { kind: 'text', text: '' },
                { kind: 'text', text: '结论正文' },
                { kind: 'text', text: '' },
            ],
            streaming: false,
            deliveries: [],
            visibility: { scope: 'public', recipients: [] },
            turn: { startedAt: 1000, endedAt: 2000 },
            at: 1000,
        };
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{}}>
                    <EntryView entry={entry} chatId="demo" />
                </ChatViewProvider>,
            );
        });
        const button = container.querySelector('button[aria-label="看这一轮的结论正文"]');
        expect(button).not.toBeNull();
        await act(async () => {
            button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        const panel = container.querySelector('.whitespace-pre-wrap');
        expect(panel).not.toBeNull();
        expect(panel?.textContent).toBe('结论正文');
    });
});
