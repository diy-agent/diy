// workItems-context.test.ts —— `batches` + `workItems` 两节：模型读到的原文（2026-12-16 批次为中心）。
//
// 钉三件：
//   · 原文里确实是 YAML：`batches:`（map，key=批号）+ `workItems:`（counts 汇总）
//   · 只列未完成批（prep / active），已收批不进上下文
//   · 空账本 = 两节都缺席（mode: 'empty'，不是一段空 YAML）
import { describe, expect, it } from 'vitest';

import { batchesContextText, batchesContextValue, workItemsSummaryValue, type BatchFacts, type WorkItemFacts } from '@diy-agent/work';

function workitem(id: string, status: WorkItemFacts['status'] = 'open', seq = Number(id.replace(/\D/g, '') || 0)): WorkItemFacts {
    return { id, workitem: `标题 ${id}`, status, seq };
}

function batch(id: string, status: BatchFacts['status'], workItems: string[]): BatchFacts {
    return {
        id,
        title: `批 ${id}`,
        status,
        workItems,
        plan: '先改数据层',
        todos: [{ id: 'c1', text: '表建好', done: false }],
        git: [],
        notes: [],
    };
}

describe('batches / workItems 上下文文本', () => {
    it('空账本 → 两节都缺席（empty，text 为空串）', async () => {
        const out = batchesContextText({ workItems: [], batches: [] });
        expect(out).toEqual({ text: '', chars: 0, mode: 'empty', poolLines: 0 });
        expect(workItemsSummaryValue({ workItems: [], batches: [] })).toBeUndefined();
        expect(batchesContextValue({ workItems: [], batches: [] })).toBeUndefined();
    });

    it('未完成批次 → YAML 的 batches map（key = 批号），带WorkItem状态 / plan / todos（memo 已删）', async () => {
        const src = {
            workItems: [workitem('u1', 'open'), workitem('u2', 'done')],
            batches: [batch('1', 'active', ['u1', 'u2']), batch('2', 'closed', [])],
        };
        const out = batchesContextText(src);
        expect(out.mode).toBe('full');
        expect(out.text.startsWith('batches:\n')).toBe(true);
        expect(out.text).toContain('\n  1:\n');
        expect(out.text).not.toContain('\n  2:\n');
        expect(out.text).toContain('批 1');
        expect(out.text).toContain('status: active');
        expect(out.text).not.toContain('memo:');
        expect(out.text).toContain('先改数据层');
        expect(out.text).toContain('表建好');
        // WorkItem在批里带状态：done 是 bot 标的完成
        const value = batchesContextValue(src);
        expect(value?.['1']?.workItems).toEqual([
            { id: 'u1', number: 0, workitem: '标题 u1', status: 'open' },
            { id: 'u2', number: 0, workitem: '标题 u2', status: 'done' },
        ]);
        // workItems 只剩汇总
        expect(out.text).toContain('counts:');
        expect(workItemsSummaryValue(src)).toEqual({ counts: { open: 1, done: 1, closed: 0 } });
    });

    it('准备批（prep）也进上下文（可多条）', async () => {
        const src = { workItems: [workitem('u1')], batches: [batch('1', 'prep', ['u1']), batch('2', 'prep', [])] };
        const value = batchesContextValue(src);
        expect(Object.keys(value ?? {})).toEqual(['1', '2']);
        expect(value?.['1']?.status).toBe('prep');
    });
});
