/** @vitest-environment happy-dom */
// originTag.test.tsx —— 跨房间「← 来自 X」标签的点击跳转（2027-01-01 / Work #340）。
//
// 判据（用户报的 bug）：来源房间是 worker 会话（`type='worker'`，不进 `chat.list`）时，
// 裸 `navigate` 会被 isKnown 当坏地址落回原地（观感 = 点不动）。所以：
//   · 来源在列表里（chatOf 有）→ navigate(chatAddressOf)；
//   · 不在（worker 会话）→ openLinkedChat（chat.get → extraChats → navigate）。
// 有 `itemId` 时跳之前仍要登记「到了那边滚到它」。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const calls: Array<[string, unknown]> = [];
const known = new Set<string>();

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        chatOf: (id: string) => (known.has(id) ? { id, type: 'task' } : undefined),
        actions: {
            navigate: (target: unknown) => {
                calls.push(['navigate', target]);
            },
            openLinkedChat: (id: string) => {
                calls.push(['openLinkedChat', id]);
                return Promise.resolve();
            },
        },
    };
});

const { OriginTag } = await import('../src/components/OriginTag');
const { takeLocate } = await import('../src/originLocate');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    calls.length = 0;
    known.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function renderTag(origin: { chatId: string; name?: string; itemId?: string }): HTMLElement {
    act(() => {
        root.render(<OriginTag origin={origin} />);
    });
    const button = container.querySelector<HTMLElement>('button');
    expect(button).not.toBeNull();
    return button!;
}

describe('OriginTag 点击跳转（Work #340）', () => {
    it('来源在列表里（chatOf 有）→ 直接 navigate 到那个房间', () => {
        known.add('01a2aaaa');
        const button = renderTag({ chatId: '01a2aaaa', name: '别的房间' });
        act(() => button.click());
        expect(calls).toEqual([['navigate', { page: 'chat', id: '01a2aaaa' }]]);
    });

    it('来源是 worker 会话（不在 chat.list）→ 走 openLinkedChat（裸 navigate 会被当坏地址落回原地）', () => {
        const button = renderTag({ chatId: '01a2cba2-954d-7d09', name: '默认参数治理' });
        act(() => button.click());
        expect(calls).toEqual([['openLinkedChat', '01a2cba2-954d-7d09']]);
        expect(calls.some(([kind]) => kind === 'navigate')).toBe(false);
    });

    it('带 itemId：跳之前登记「到了那边滚到它」（取走即焚）', () => {
        const button = renderTag({ chatId: '01a2cba2-954d-7d09', itemId: 'item-7' });
        act(() => button.click());
        expect(takeLocate('01a2cba2-954d-7d09')).toBe('item-7');
        expect(takeLocate('01a2cba2-954d-7d09')).toBeUndefined();
    });
});
