// @vitest-environment happy-dom
// refCandidatesRefresh.test.tsx —— `#` 引用候选的热更新（2026-12-23，批 29 / u63；#312 u4 后改为 boards 批量口）。
//
// 用户报：输入框里敲 `#xxx` 有时候搜不到东西，刷新一下才好。
// 原来候选只在挂载时拉一次 —— bot 在会话里写了新WorkItem、或别的窗口改了账本，这份候选就是旧的；
// 判据：收到 `ledger.changed` / 重连 `ready` 就重拉，候选跟着更新。
//
// #312 u4：`#` 候选改成「全库 Works（#312）+ 进行中 Works 的 WorkItem 账本（#312.1）」，
// 拉的是 `workItems.boards(openIds)`（批量口，只拉进行中 Work 的账本）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    watch: vi.fn(),
    workItemsBoards: vi.fn(),
    works: [] as Array<Record<string, unknown>>,
}));
vi.mock('../src/store', () => ({
    diy: {
        watch: mocks.watch,
        workItems: { boards: mocks.workItemsBoards },
    },
    useChats: () => [],
    useBotProfiles: () => [],
    useWorks: () => mocks.works,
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
        mocks.workItemsBoards.mockReset();
        mocks.works = [{ id: 'w-312', type: 'task', number: 312, title: '当前 Work', status: 'open' }];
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
        mocks.workItemsBoards.mockResolvedValueOnce({
            boards: { 'w-312': { rows: [{ id: 'u1', number: 1, workitem: '旧WorkItem', status: 'open' }] } },
        });
        mocks.workItemsBoards.mockResolvedValueOnce({
            boards: {
                'w-312': {
                    rows: [
                        { id: 'u1', number: 1, workitem: '旧WorkItem', status: 'open' },
                        { id: 'u2', number: 2, workitem: '新WorkItem', status: 'open' },
                    ],
                },
            },
        });

        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(container.textContent).toContain('u1');
        expect(container.textContent).not.toContain('u2');

        await act(async () => listener?.({ kind: 'ledger.changed' }));
        expect(mocks.workItemsBoards).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('u2');
    });

    it('别的 kind 不重拉', async () => {
        let listener: ((event: { kind: string }) => void) | undefined;
        mocks.watch.mockImplementation((_chatId: string, cb: (event: { kind: string }) => void) => {
            listener = cb;
            return () => undefined;
        });
        mocks.workItemsBoards.mockResolvedValue({ boards: {} });
        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(mocks.workItemsBoards).toHaveBeenCalledTimes(1);
        await act(async () => listener?.({ kind: 'item' }));
        expect(mocks.workItemsBoards).toHaveBeenCalledTimes(1);
    });

    it('board 只拉进行中 Work 的账本；全库 Works 都进 # 候选', async () => {
        mocks.works = [
            { id: 'w-312', type: 'task', number: 312, title: '进行中', status: 'open' },
            { id: 'w-100', type: 'task', number: 100, title: '已归档', status: 'closed' },
        ];
        mocks.watch.mockImplementation(() => () => undefined);
        mocks.workItemsBoards.mockResolvedValue({ boards: {} });
        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(mocks.workItemsBoards).toHaveBeenCalledWith(['w-312']);
        expect(container.textContent).toContain('w-312');
        expect(container.textContent).toContain('w-100');
    });
});
