// workItemBoardList.test.tsx —— 任务页「目标」视图（WorkItemBoardView）渲染。
//
// 2026-12-28 u74：验收 / 打回改为 **Work 级**（不是 WorkItem 级）——
//   · 条目行不再有「验收 / 打回」按钮；
//   · 有 WorkItem 且全部 done/closed 时出现 Work 级「验收 Work（归档）」/「打回 Work」。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { WorkItemBoardView as Board, WorkItemItem } from '@diy-agent/chat-transport-rpc';

const board = { value: null as Board | null };

vi.mock('../src/useWorkItemBoard', () => ({
    useWorkItemBoard: () => ({
        board: board.value,
        error: null,
        reload: () => undefined,
        acceptWork: async () => true,
        rejectWork: async () => true,
        setClosed: () => undefined,
        removeWorkItem: async () => true,
        saveWorkItem: async () => true,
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

function workitem(id: string, extra: Partial<WorkItemItem> = {}): WorkItemItem {
    return {
        id,
        number: 0,
        workitem: `WorkItem ${id}`,
        source: '',
        status: 'open',
        seq: 1,
        ...extra,
    };
}

function boardOf(rows: WorkItemItem[]): Board {
    return { rows, ready: [], toFix: [], toCheck: [], closed: [] };
}

const chat = { id: 'task-1', type: 'task', name: '任务' } as never;

describe('WorkItemBoardView（Work 级验收）', () => {
    it('条目行不再有 WorkItem 级验收 / 打回按钮；有改正文 / 删除', () => {
        board.value = boardOf([workitem('a', { number: 1, status: 'done' })]);
        const html = renderToStaticMarkup(<WorkItemBoardView chat={chat} />);
        expect(html).toContain('#W1');
        expect(html).toContain('改正文');
        expect(html).toContain('删除');
        expect(html).not.toContain('data-workitem-accept');
        expect(html).not.toContain('data-workitem-reject');
    });

    it('全部 done/closed → 出现 Work 级验收 / 打回；还有 open → 不出现', () => {
        board.value = boardOf([
            workitem('a', { number: 1, status: 'done' }),
            workitem('b', { number: 2, status: 'closed' }),
        ]);
        const allVerified = renderToStaticMarkup(<WorkItemBoardView chat={chat} />);
        expect(allVerified).toContain('data-work-accept');
        expect(allVerified).toContain('验收 Work（归档）');
        expect(allVerified).toContain('打回 Work');

        board.value = boardOf([
            workitem('a', { number: 1, status: 'done' }),
            workitem('c', { number: 3, status: 'open' }),
        ]);
        const withOpen = renderToStaticMarkup(<WorkItemBoardView chat={chat} />);
        expect(withOpen).not.toContain('data-work-accept');
        expect(withOpen).not.toContain('data-work-reject');
    });

    it('空账本：提示先让 agent 记 WorkItem', () => {
        board.value = boardOf([]);
        const html = renderToStaticMarkup(<WorkItemBoardView chat={chat} />);
        expect(html).toContain('还没有工作');
    });
});
