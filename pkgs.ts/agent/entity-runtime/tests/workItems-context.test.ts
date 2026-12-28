// workItems-context.test.ts —— `vars.workItems` 上下文文本（2026-12-28 批退役后：全量列表 + flow）。
import { describe, expect, it } from 'vitest';

import { defaultFlowCatalog } from '@diy-agent/protocol';
import { workItemsContextText, workItemsContextValue, type WorkItemFacts } from '@diy-agent/work';

const items: WorkItemFacts[] = [
    { id: 'u1', number: 1, workitem: '第一步', status: 'open', seq: 1 },
    { id: 'u2', number: 2, workitem: '第二步', status: 'done', seq: 2 },
    { id: 'u3', number: 3, workitem: '已收的', status: 'closed', seq: 3 },
];

describe('workItems 上下文文本', () => {
    it('空账本 → 整节缺席（empty，text 为空串）', () => {
        expect(workItemsContextText({ workItems: [] })).toEqual({ text: '', chars: 0, mode: 'empty', poolLines: 0 });
    });

    it('全量 WorkItem 列表 + counts（YAML）', () => {
        const out = workItemsContextText({ workItems: items });
        expect(out.mode).toBe('full');
        expect(out.text).toContain('workItems:');
        expect(out.text).toContain('- [open] #1 第一步 (u1)');
        expect(out.text).toContain('- [done] #2 第二步 (u2)');
        expect(out.text).toContain('- [closed] #3 已收的 (u3)');
        expect(out.text).toContain('counts:');
        expect(out.text).not.toContain('batches');
    });

    it('有 flow 时带 flow 视图（steps / current / assess）', () => {
        const out = workItemsContextText({
            workItems: items,
            catalog: defaultFlowCatalog(),
            taskFlowId: 'dev',
            flowCurrent: 'verify',
        });
        expect(out.text).toContain('flow:');
        expect(out.text).toContain('current: verify');
        expect(workItemsContextValue({
            workItems: items,
            catalog: defaultFlowCatalog(),
            taskFlowId: 'dev',
            flowCurrent: null,
        })?.flow?.done).toBe(true);
    });

    it('超线退化成摘要（不给 items，给 note + counts）', () => {
        const many = Array.from({ length: 45 }, (_, i) => ({
            id: `u${i + 1}`,
            number: i + 1,
            workitem: `条目 ${i + 1}`,
            status: 'open' as const,
            seq: i + 1,
        }));
        const out = workItemsContextText({ workItems: many });
        expect(out.mode).toBe('summary');
        expect(out.text).not.toContain('items:');
        expect(out.text).toContain('note:');
    });

    it('hint 单独出现（空账本也有这一节）', () => {
        const out = workItemsContextText({ workItems: [] }, '账本还是空的');
        expect(out.mode).toBe('summary');
        expect(out.text).toContain('hint: "账本还是空的"');
    });
});
