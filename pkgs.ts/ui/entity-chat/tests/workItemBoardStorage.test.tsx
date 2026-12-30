// @vitest-environment happy-dom
// workItemBoardStorage.test.tsx —— 「目标」视图「源码 → 存储」页签跟着 ledger.changed 重拉。
//
// 回归（2026-12-30）：`useLedgerChange` 推进的 storageRev 没进 storage 加载 effect 的依赖，
// 收到 ledger.changed 后状态 +1 但 effect 不重跑 —— 源码页永远停在打开时那份快照。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Chat } from '../src/model';

const mocks = vi.hoisted(() => ({
    watch: vi.fn(),
    storage: vi.fn(),
    listeners: [] as Array<(event: { kind: string }) => void>,
}));

vi.mock('../src/store', () => ({
    diy: {
        watch: (chatId: string, listener: (event: { kind: string }) => void) => {
            mocks.listeners.push(listener);
            return mocks.watch(chatId);
        },
        workItems: {
            storage: mocks.storage,
        },
    },
}));
vi.mock('../src/useWorkItemBoard', () => ({
    useWorkItemBoard: () => ({
        board: { rows: [], ready: [], toFix: [], toCheck: [], closed: [] },
        error: null,
        reload: () => undefined,
        acceptWork: async () => true,
        rejectWork: async () => true,
        setClosed: () => undefined,
        removeWorkItem: async () => true,
        saveWorkItem: async () => true,
        setPriority: async () => true,
        advanceFlow: async () => true,
        skipFlow: async () => true,
        assessFlow: async () => true,
        rejectFlow: async () => true,
    }),
}));
vi.mock('../src/useWorkItemText', () => ({
    useWorkItemText: () => ({ view: null, error: null }),
}));

const { WorkItemBoardView } = await import('../src/components/WorkItemBoardView');
const { setWorkItemsSource } = await import('../src/workItemsSource');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const chat = { id: 'task-1', type: 'task', title: '任务' } as unknown as Chat;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    mocks.watch.mockReset();
    mocks.storage.mockReset();
    mocks.listeners.length = 0;
    mocks.storage.mockResolvedValue({ workItems: [], work: null });
    setWorkItemsSource(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setWorkItemsSource(false);
});

describe('WorkItemBoardView 源码-存储：ledger.changed 触发重拉', () => {
    it('收到 ledger.changed 后重新拉 workItems.storage', async () => {
        await act(async () => {
            root.render(<WorkItemBoardView chat={chat} />);
        });
        await act(async () => {
            await flush();
        });
        expect(mocks.storage).toHaveBeenCalledTimes(1);

        await act(async () => {
            for (const listener of mocks.listeners) listener({ kind: 'ledger.changed' });
        });
        await act(async () => {
            await flush();
        });
        expect(mocks.storage).toHaveBeenCalledTimes(2);
        expect(mocks.storage).toHaveBeenLastCalledWith('task-1');
    });
});
