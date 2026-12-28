// workItems-context.test.ts —— `vars.works` 上下文文本（2026-12-28 u74 修订：唯一账本上下文）。
import { describe, expect, it } from 'vitest';

import { defaultFlowCatalog } from '@diy-agent/protocol';
import { worksContextText, worksContextValue, type WorkContextFacts, type WorkItemFacts } from '@diy-agent/work';

const items: WorkItemFacts[] = [
    { id: 'u1', number: 1, workitem: '第一步', status: 'open', seq: 1 },
    { id: 'u2', number: 2, workitem: '第二步', status: 'done', seq: 2 },
    { id: 'u3', number: 3, workitem: '已收的', status: 'closed', seq: 3 },
];

const work: WorkContextFacts = {
    id: 'w1',
    number: 7,
    title: 'Work 一',
    status: 'open',
    workItems: items,
};

describe('works 上下文文本（vars.works）', () => {
    it('空 / 全归档 → 整节缺席（empty，text 为空串）', () => {
        expect(worksContextText({ works: [] })).toEqual({ text: '', chars: 0, mode: 'empty', poolLines: 0 });
        expect(worksContextText({ works: [{ ...work, status: 'closed' }] }).mode).toBe('empty');
    });

    it('唯一账本上下文：vars.works（YAML）—— 只列未 closed 行 + counts；不再有 vars.workItems/vars.work', () => {
        const out = worksContextText({ works: [work], focusedWorkId: work.id });
        expect(out.mode).toBe('full');
        expect(out.text).toContain('works:');
        expect(out.text).toContain("'7':");
        expect(out.text).toContain('Work 一');
        expect(out.text).toContain('- [open] #1 第一步 (u1)');
        expect(out.text).toContain('- [done] #2 第二步 (u2)');
        expect(out.text).not.toContain('已收的');
        expect(out.text).toContain('counts:');
        expect(out.text).not.toContain('workItems:');
        expect(out.text).not.toContain('batches');
    });

    it('有 flow 时带 flow 视图（steps / current / assess）', () => {
        const out = worksContextText({
            works: [{ ...work, flowId: 'dev', flowCurrent: 'verify' }],
            catalog: defaultFlowCatalog(),
            focusedWorkId: work.id,
        });
        expect(out.text).toContain('flow:');
        expect(out.text).toContain('current: verify');
        expect(
            worksContextValue({
                works: [{ ...work, flowId: 'dev', flowCurrent: null }],
                catalog: defaultFlowCatalog(),
                focusedWorkId: work.id,
            })?.['7']?.flow?.done,
        ).toBe(true);
    });

    it('超线退化成摘要（不给 items，给 note + counts）', () => {
        const many: WorkItemFacts[] = Array.from({ length: 45 }, (_, i) => ({
            id: `u${i + 1}`,
            number: i + 1,
            workitem: `条目 ${i + 1}`,
            status: 'open' as const,
            seq: i + 1,
        }));
        const out = worksContextText({ works: [{ ...work, workItems: many }], focusedWorkId: work.id });
        expect(out.mode).toBe('summary');
        expect(out.text).not.toContain('items:');
        expect(out.text).toContain('note:');
    });

    it('hint 挂在 focused 条目的条目上（无 focused 不投）', () => {
        const withHint = worksContextText({
            works: [work],
            focusedWorkId: work.id,
            hint: '账本还是空的',
        });
        expect(withHint.text).toContain('hint: "账本还是空的"');
        expect(withHint.text).toContain('focused: true');
        const noFocus = worksContextText({ works: [work], hint: '账本还是空的' });
        expect(noFocus.text).not.toContain('hint:');
    });
});
