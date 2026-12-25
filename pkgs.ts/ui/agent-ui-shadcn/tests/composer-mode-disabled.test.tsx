// @vitest-environment happy-dom
// composer-mode-disabled.test.tsx —— u65 / u69 两件事：
//   · u65：「普通对话」对话模式 chip 不收在底栏，收进 `+` 菜单里；
//   · u69：已关闭会话 → 输入区 disable（只留提示，不能输入 / 发送）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ChatViewComposer, type ChatComposerAttachments } from '../src/chat-view/composer';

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

function render(extra: { disabled?: boolean; disabledReason?: string; modeChip?: React.ReactNode } = {}): void {
    act(() => {
        root.render(
            <ChatViewComposer
                chatId="chat-1"
                draft={{ text: '', setText: () => {}, clearIfMatches: () => {} }}
                skills={[]}
                mentionCandidates={[]}
                refCandidates={[]}
                attachments={ATTACHMENTS}
                placeholder="说点什么"
                send={() => Promise.resolve()}
                cancel={() => {}}
                {...extra}
            />,
        );
    });
}

describe('u65 对话模式 chip 收进 + 菜单', () => {
    it('底栏不再直接画模式 chip；点 + 后才在菜单里出现「对话模式」', async () => {
        render({ modeChip: <span data-mode-chip>普通对话</span> });
        expect(container.querySelector('[data-mode-chip]')).toBeNull();
        const plus = container.querySelector<HTMLButtonElement>('button[title^="添加"]');
        expect(plus).not.toBeNull();
        await act(async () => {
            plus?.click();
        });
        expect(container.textContent).toContain('对话模式');
        expect(container.querySelector('[data-mode-chip]')?.textContent).toBe('普通对话');
    });
});

describe('u69 已关闭会话输入区 disable', () => {
    it('disabled → 不渲染编辑器，只显示提示文本', () => {
        render({ disabled: true, disabledReason: '任务已关闭，不能再发送消息' });
        expect(container.querySelector('[data-composer-disabled]')).not.toBeNull();
        expect(container.querySelector('[contenteditable="true"]')).toBeNull();
        expect(container.textContent).toContain('任务已关闭，不能再发送消息');
    });

    it('不传 disabled → 正常渲染编辑器', () => {
        render();
        expect(container.querySelector('[data-composer-disabled]')).toBeNull();
        expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
    });
});
