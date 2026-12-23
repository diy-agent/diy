// @vitest-environment happy-dom
// composer-empty-match-enter.test.tsx —— 菜单开着但**一个候选都没有**时，Enter 不能被吞掉（2026-12-23，批 29 / u63）。
//
// 用户报：输入框敲 `#xxx` / `@xxx` 有时候没效果。
// 原来 @ / # 菜单只要「查询非空」就算开着（menuOpen / refMenuOpen），哪怕 matches 是空的：
// 按 Enter 先 preventDefault 再找 picked，picked 是 undefined → 什么都不干，键却被吃掉了
// （发不出去、也选不了，看着就是「没效果」）。
// 判据：空候选时 Enter 落到「发送」，把正文发出去。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatViewComposer, type ChatComposerAttachments } from '../src/chat-view/composer';
import type { MentionCandidate } from '@diy-agent/chat-core';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ATTACHMENTS: ChatComposerAttachments = {
    items: [],
    supported: false,
    busy: false,
    error: undefined,
    addFiles: () => {},
    remove: () => {},
    clear: () => {},
    refs: undefined,
    warn: () => {},
};

const BOT: MentionCandidate = { id: 'bot-1', name: 'diy', isOwner: true };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    try {
        act(() => root.unmount());
    } catch {
        /* 用例里已卸载过 */
    }
    container.remove();
});

function renderComposer(text: string, send: (text: string) => void): void {
    act(() => {
        root.render(
            <ChatViewComposer
                chatId="chat-1"
                draft={{ text, setText: () => {}, clearIfMatches: () => {} }}
                skills={[]}
                mentionCandidates={[BOT]}
                refCandidates={[]}
                attachments={ATTACHMENTS}
                placeholder="说点什么"
                send={(value) => {
                    send(value);
                    return Promise.resolve();
                }}
                cancel={() => {}}
            />,
        );
    });
}

function pressEnter(): void {
    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]');
    if (editor === null) throw new Error('没找到输入框编辑器');
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
}

describe('空候选时 Enter 不吞', () => {
    it('`@` 查询匹配不到任何候选 → Enter 发送正文', async () => {
        const send = vi.fn();
        renderComposer('@zzz', send);
        await act(async () => {
            pressEnter();
            await Promise.resolve();
        });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0]).toBe('@zzz');
    });

    it('`#` 查询匹配不到任何候选 → Enter 发送正文', async () => {
        const send = vi.fn();
        renderComposer('#zzz', send);
        await act(async () => {
            pressEnter();
            await Promise.resolve();
        });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0]).toBe('#zzz');
    });
});
