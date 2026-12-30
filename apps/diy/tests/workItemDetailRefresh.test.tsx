// @vitest-environment happy-dom
// workItemDetailRefresh.test.tsx —— WorkItem 详情弹窗跟着 ledger.changed 重拉（2026-12-30）。
//
// 回归：弹窗只在打开 / 切条目时拉一次 —— worker 写 deliverable/receipt、评审、人改正文
// 都得关掉重开才看得到。现在订阅 workId 房间的 ledger.changed 就地重拉。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    get: vi.fn(),
    storage: vi.fn(),
    ledger: new Map<string, () => void>(),
}));

vi.mock('@diy-agent/entity-chat', async () => {
    return {
        diy: {
            workItems: {
                get: mocks.get,
                storage: mocks.storage,
                setPriority: vi.fn(),
            },
        },
        useLedgerChange: (workId: string, onChange: () => void) => {
            mocks.ledger.set(workId, onChange);
        },
        Markdown: ({ text }: { text: string }) => React.createElement('pre', { 'data-markdown': text }),
        Modal: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
        PriorityBadge: () => null,
        PrioritySelect: () => null,
    };
});

const { WorkItemDetailDialog } = await import('../src/workbench/WorkItemDetailDialog');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    mocks.get.mockReset();
    mocks.storage.mockReset();
    mocks.ledger.clear();
    mocks.get.mockResolvedValue({
        need: { id: 'u1', number: 1, workitem: '做一件事', status: 'open', priority: null },
        decisions: [],
        notes: [],
    });
    mocks.storage.mockResolvedValue({ workItems: [{ id: 'u1', deliverable: '', receipt: '' }], work: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('WorkItemDetailDialog：ledger.changed 重拉详情', () => {
    it('收到 work 的 ledger.changed 后重拉 get / storage', async () => {
        await act(async () => {
            root.render(
                <WorkItemDetailDialog
                    target={{ workId: 'w1', workTitle: 'W', workitemId: 'u1' }}
                    onClose={() => undefined}
                />,
            );
        });
        await act(async () => {
            await flush();
        });
        expect(mocks.get).toHaveBeenCalledTimes(1);
        expect(mocks.storage).toHaveBeenCalledTimes(1);

        // 新内容（worker 写了回执）
        mocks.storage.mockResolvedValue({
            workItems: [{ id: 'u1', deliverable: '交付', receipt: '回执' }],
            work: null,
        });
        await act(async () => {
            mocks.ledger.get('w1')?.();
        });
        await act(async () => {
            await flush();
        });
        expect(mocks.get).toHaveBeenCalledTimes(2);
        expect(mocks.storage).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain('交付');
        expect(container.textContent).toContain('回执');
    });
});
