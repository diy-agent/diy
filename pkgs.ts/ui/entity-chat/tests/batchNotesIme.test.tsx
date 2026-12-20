// @vitest-environment happy-dom
// batchNotesIme.test.tsx —— 需求批次的「提意见」输入框：中文输入法组合态回车不许提交。
//
// 2026-12-17 用户：「需求批次的意见栏输入有bug，输入中文会跳，自己就提交了」——
// 根因是 Textarea 的 onKeyDown 只看 key === 'Enter'，输入法上屏（选词）那一次回车
// 也落进 submit()（之后 setDraft('') / 收起输入框 → 光标跳、半截话自己提交了）。
//
// 判据（与 dialogEnterIme 同一组）：
//   1. 组合态回车 → 不提交、输入框还在、文案不丢；
//   2. 组合结束后的回车 → 照常提交。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RequirementBatchView, RequirementBoardView as Board } from '@diy-agent/chat-transport-rpc';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const board = { value: null as Board | null };
const batches = { value: [] as RequirementBatchView[] };
const annotate = vi.fn(async () => true);

vi.mock('../src/useRequirementBoard', () => ({
    useRequirementBoard: () => ({
        board: board.value,
        error: null,
        setClosed: () => undefined,
        acceptBatch: async () => true,
        closeBatch: async () => true,
        restoreBatch: async () => true,
        annotate,
        resolveNote: async () => true,
        removeNote: async () => true,
        saveBatch: async () => true,
        saveRequirement: async () => true,
    }),
}));
vi.mock('../src/useRequirementText', () => ({
    useRequirementText: () => ({ view: null, error: null }),
}));
vi.mock('../src/useRequirementBatches', () => ({
    useRequirementBatches: () => ({ batches: batches.value, error: null, reload: () => undefined }),
}));

const { RequirementBoardView } = await import('../src/components/RequirementBoardView');

const chat = { id: 'task-1', type: 'task', name: '任务' } as never;

function batchFull(extra: Partial<RequirementBatchView> = {}): RequirementBatchView {
    return {
        id: '1',
        title: '',
        requirements: [],
        plan: '',
        todos: [],
        accept: '',
        invariant: '',
        memo: '',
        git: { worktree: '', branch: '', pr: '' },
        notes: [],
        status: 'active',
        createdAt: 0,
        closedAt: null,
        ...extra,
    };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    annotate.mockClear();
    board.value = { rows: [], ready: [], toFix: [], toCheck: [], closed: [] };
    batches.value = [batchFull()];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

async function openDraftAndType(text: string): Promise<HTMLTextAreaElement> {
    await act(async () => {
        root.render(<RequirementBoardView chat={chat} />);
    });
    const open = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '提意见');
    expect(open, '「提意见」按钮没渲染出来').toBeDefined();
    await act(async () => {
        open!.click();
    });
    const textarea = container.querySelector('textarea');
    expect(textarea, '输入框没渲染出来').not.toBeNull();
    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, text);
        textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return textarea!;
}

describe('批次意见输入框：IME 组合态回车', () => {
    it('组合态回车只上屏，不提交也不丢掉输入框和文案', async () => {
        const textarea = await openDraftAndType('界面跳了');
        await act(async () => {
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
        });
        expect(annotate).not.toHaveBeenCalled();
        expect(container.querySelector('textarea')?.value).toBe('界面跳了');
    });

    it('组合结束后的回车照常提交一次，提交后清空并收起', async () => {
        const textarea = await openDraftAndType('界面跳了');
        await act(async () => {
            textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: false }));
        });
        expect(annotate).toHaveBeenCalledTimes(1);
        expect(annotate).toHaveBeenCalledWith('1', '界面跳了');
        await act(async () => {
            await Promise.resolve();
        });
        expect(container.querySelector('textarea')).toBeNull();
    });
});
