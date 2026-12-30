// workItems.test.ts —— WorkItem 账本的派生量（`workItemBoard`），2026-12-28 批退役后。
import { describe, expect, it } from 'vitest';

import { workItemBoard, type WorkItemFacts } from '@diy-agent/work';

function workitem(
    id: string,
    status: WorkItemFacts['status'] = 'open',
    seq = Number(id.replace(/\D/g, '') || 0),
): WorkItemFacts {
    return { id, workitem: `标题 ${id}`, status, seq, number: seq };
}

describe('workItemBoard：一本平铺的账本', () => {
    it('顺序 = 书写顺序（seq），与输入顺序无关', () => {
        const board = workItemBoard([workitem('u3'), workitem('u1'), workitem('u2')]);
        expect(board.rows.map((row) => row.id)).toEqual(['u1', 'u2', 'u3']);
    });

    it('ready = open（没有批了）；closed 独立', () => {
        const board = workItemBoard([workitem('u1'), workitem('u2', 'done', 2), workitem('u3', 'closed', 3)]);
        expect(board.ready).toEqual(['u1']);
        expect(board.closed).toEqual(['u3']);
        expect('focus' in board).toBe(false);
        expect('batch' in board).toBe(false);
    });

    it('行上只有「要什么」：没有批级字段', () => {
        const board = workItemBoard([{ id: 'u1', workitem: 'A', status: 'open', seq: 1 }]);
        const row = board.rows[0]! as Record<string, unknown>;
        for (const gone of ['accept', 'plan', 'todos', 'reviewNotes', 'batch', 'owner']) {
            expect(Object.prototype.hasOwnProperty.call(row, gone)).toBe(false);
        }
        expect(row['workitem']).toBe('A');
    });

    it('优先级：行上带 priority（未设不出键）；Work 级 priority = 最大优先级投影（P0 最高）', () => {
        const board = workItemBoard([
            workitem('u1'),
            { ...workitem('u2'), priority: 'P2' as const },
            { ...workitem('u3'), priority: 'P0' as const },
            { ...workitem('u4'), priority: null },
        ]);
        expect(board.rows[0]).not.toHaveProperty('priority');
        expect(board.rows[1]?.priority).toBe('P2');
        expect(board.rows[2]?.priority).toBe('P0');
        expect(board.rows[3]).not.toHaveProperty('priority');
        // Work 级 = 最大优先级投影（P0 最高；不看 done / closed 状态）
        expect(board.priority).toBe('P0');
        // 都没设 → 没有这个键
        expect(workItemBoard([workitem('u1')])).not.toHaveProperty('priority');
    });

    it('历史按最后关闭时间倒序', () => {
        const board = workItemBoard([
            { id: 'a', workitem: 'A', status: 'closed', seq: 1, updatedAt: 100 },
            { id: 'b', workitem: 'B', status: 'closed', seq: 2, updatedAt: 300 },
            { id: 'c', workitem: 'C', status: 'closed', seq: 3, updatedAt: 200 },
        ]);
        expect(board.closed).toEqual(['b', 'c', 'a']);
    });
});
