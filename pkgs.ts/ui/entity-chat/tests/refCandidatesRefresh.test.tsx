// @vitest-environment happy-dom
// refCandidatesRefresh.test.tsx —— `#` 引用候选的热更新（2026-12-23，批 29 / u63）。
//
// 用户报：输入框里敲 `#xxx` 有时候搜不到东西，刷新一下才好。
// 原来 workItems.list 只在挂载（chatId 变化）时拉一次 —— bot 在会话里写了新WorkItem、
// 或别的窗口改了账本，这份候选就是旧的，`#W62` 这类刚建的条目根本搜不到；
// 批次那份却跟着 `ledger.changed` 重拉，两边一新一旧。
// 判据：收到 `ledger.changed` / 重连 `ready` 就重拉 workItems.list，候选跟着更新。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    watch: vi.fn(),
    workItemsList: vi.fn(),
    batchesList: vi.fn(),
}));
vi.mock('../src/store', () => ({
    diy2: {
        watch: mocks.watch,
        workItems: { list: mocks.workItemsList },
        batches: { list: mocks.batchesList },
    },
    useChats: () => [],
    useBotProfiles: () => [],
    useStore: () => ({ chats: [], bots: {} }),
}));

const { useRefCandidates } = await import('../src/mentions');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ chatId }: { chatId: string }): React.JSX.Element {
    const refs = useRefCandidates(chatId);
    return <span>{refs.map((item) => item.id).join(',')}</span>;
}

describe('useRefCandidates 热更新', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        mocks.watch.mockReset();
        mocks.workItemsList.mockReset();
        mocks.batchesList.mockReset();
        mocks.batchesList.mockResolvedValue({ batches: [] });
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

    it('ledger.changed 后就重拉WorkItem候选（新WorkItem能搜到，不必刷新页面）', async () => {
        let listener: ((event: { kind: string }) => void) | undefined;
        mocks.watch.mockImplementation((_chatId: string, cb: (event: { kind: string }) => void) => {
            listener = cb;
            return () => undefined;
        });
        mocks.workItemsList.mockResolvedValueOnce({
            rows: [{ id: 'u1', number: 1, workitem: '旧WorkItem', status: 'open' }],
        });
        mocks.workItemsList.mockResolvedValueOnce({
            rows: [
                { id: 'u1', number: 1, workitem: '旧WorkItem', status: 'open' },
                { id: 'u2', number: 2, workitem: '新WorkItem', status: 'open' },
            ],
        });

        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(container.textContent).toContain('u1');
        expect(container.textContent).not.toContain('u2');

        await act(async () => listener?.({ kind: 'ledger.changed' }));
        expect(mocks.workItemsList).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('u2');
    });

    it('别的 kind 不重拉', async () => {
        let listener: ((event: { kind: string }) => void) | undefined;
        mocks.watch.mockImplementation((_chatId: string, cb: (event: { kind: string }) => void) => {
            listener = cb;
            return () => undefined;
        });
        mocks.workItemsList.mockResolvedValue({ rows: [] });
        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(mocks.workItemsList).toHaveBeenCalledTimes(1);
        await act(async () => listener?.({ kind: 'item' }));
        expect(mocks.workItemsList).toHaveBeenCalledTimes(1);
    });
});
