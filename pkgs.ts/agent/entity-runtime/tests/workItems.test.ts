// workItems.test.ts —— WorkItem 账本的派生量（`workItemBoard` / `workItemsContextValue`），2026-12-28 批退役后。
import { describe, expect, it } from 'vitest';

import { defaultFlowCatalog } from '@diy-agent/protocol';
import { workItemBoard, workItemsContextText, workItemsContextValue, type WorkItemFacts } from '@diy-agent/work';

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

    it('历史按最后关闭时间倒序', () => {
        const board = workItemBoard([
            { id: 'a', workitem: 'A', status: 'closed', seq: 1, updatedAt: 100 },
            { id: 'b', workitem: 'B', status: 'closed', seq: 2, updatedAt: 300 },
            { id: 'c', workitem: 'C', status: 'closed', seq: 3, updatedAt: 200 },
        ]);
        expect(board.closed).toEqual(['b', 'c', 'a']);
    });
});

describe('workItemsContextValue：全量列表 + Work 级 flow', () => {
    it('空账本且无 flow / hint → undefined（整节缺席）', () => {
        expect(workItemsContextValue({ workItems: [] })).toBeUndefined();
        expect(workItemsContextText({ workItems: [] })).toEqual({ text: '', chars: 0, mode: 'empty', poolLines: 0 });
    });

    it('有账本 → 全量 items 行（状态 + 号 + 首行 + id）+ counts', () => {
        const value = workItemsContextValue({
            workItems: [workitem('u1', 'open', 1), workitem('u2', 'done', 2), workitem('u3', 'closed', 3)],
        });
        expect(value?.counts).toEqual({ open: 1, done: 1, closed: 1 });
        expect(value?.items).toEqual([
            '- [open] #1 标题 u1 (u1)',
            '- [done] #2 标题 u2 (u2)',
            '- [closed] #3 标题 u3 (u3)',
        ]);
        expect(value).not.toHaveProperty('batches');
    });

    it('有 flow → 带 flow 视图（步骤 state / current / assess / done）', () => {
        const value = workItemsContextValue({
            workItems: [workitem('u1')],
            catalog: defaultFlowCatalog(),
            taskFlowId: 'dev',
            flowCurrent: 'dev',
        });
        expect(value?.flow?.id).toBe('dev');
        expect(value?.flow?.current).toBe('dev');
        expect(value?.flow?.steps[0]).toMatchObject({ id: 'dev', state: 'current' });
        expect(value?.flow?.steps[1]).toMatchObject({ id: 'verify', state: 'pending' });
        expect(value?.flow?.done).toBe(false);
    });

    it('flow 待评估 → assess=true', () => {
        const value = workItemsContextValue({
            workItems: [workitem('u1')],
            catalog: defaultFlowCatalog(),
            taskFlowId: 'dev',
            flowCurrent: '__assess__',
        });
        expect(value?.flow?.assess).toBe(true);
        expect(value?.flow?.steps.every((step) => step.state === 'pending')).toBe(true);
    });

    it('给 hint 时即使空账本也有这一节（内容就是 hint）', () => {
        const value = workItemsContextValue({ workItems: [] }, '账本还是空的');
        expect(value).toEqual({ hint: '账本还是空的' });
    });

    it('超线退化：>40 行只给 counts + note（不给 items）', () => {
        const items = Array.from({ length: 45 }, (_, i) => workitem(`u${i + 1}`, 'open', i + 1));
        const value = workItemsContextValue({ workItems: items });
        expect(value?.items).toBeUndefined();
        expect(value?.counts?.open).toBe(45);
        expect(value?.note).toContain('45');
    });

    it('workItemsContextText：full / summary', () => {
        const full = workItemsContextText({ workItems: [workitem('u1')] });
        expect(full.mode).toBe('full');
        expect(full.text).toContain('workItems');
        expect(full.poolLines).toBe(1);
        const big = Array.from({ length: 45 }, (_, i) => workitem(`u${i + 1}`, 'open', i + 1));
        expect(workItemsContextText({ workItems: big }).mode).toBe('summary');
    });
});
