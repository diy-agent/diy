// flowStatus.test.ts —— 工作流状态在界面上怎么说（2026-12-05）。
//
// 锁的是一件真发生过的事：任务页左栏卡片（`TaskWorkflows`）和工作流页（`FlowPage`）
// **各写过一份** `STATUS_TEXT`，于是漂了 —— 卡片那侧停在旧模型的
// `waiting / blocked / paused`，而 `FlowRunStatus` 里根本没有这三个值，
// 那两个分支永远走不到，卡片上的状态字和色调一直是错的（跑起来才能发现）。
//
// 所以这里不只是测文案，更是测「只有一份」这件事：
//   · 每个真状态都有说法（漏一个 = 界面上出现空白）；
//   · `pending` 有具体原因时优先说原因（「为什么停」比「搁置」有用）；
//   · 叫不出名字的原因退回状态词，不编。

import { describe, expect, it } from 'vitest';

import { FLOW_REASON_TEXT, FLOW_STATUS_TEXT, flowStatusText } from '../src/workbench/flowStatus';

describe('工作流状态文案', () => {
    it('每个真状态都有中文（新增状态忘了配文案 = 界面空白）', () => {
        // 键集必须与 FlowRunStatus 一致；类型已强约束，这里再按值兜一层，
        // 防止有人写 Record<string, string> 把它放宽
        expect(Object.keys(FLOW_STATUS_TEXT).sort()).toEqual([
            'cancelled',
            'completed',
            // u34（2026-12-06）：failed 从「pending 的一个原因」提成独立状态
            'failed',
            'pending',
            'queued',
            'running',
        ]);
        for (const text of Object.values(FLOW_STATUS_TEXT)) expect(text.trim()).not.toBe('');
    });

    it('旧模型的状态词不该再出现（waiting / blocked / paused 运行时不存在）', () => {
        const all = Object.values(FLOW_STATUS_TEXT).join('');
        expect(all).not.toContain('卡住');
        expect(all).not.toContain('等人');
        expect(all).not.toContain('已暂停');
        expect(Object.keys(FLOW_STATUS_TEXT)).not.toContain('waiting');
        expect(Object.keys(FLOW_STATUS_TEXT)).not.toContain('blocked');
        expect(Object.keys(FLOW_STATUS_TEXT)).not.toContain('paused');
    });

    it('pending 有原因时说原因（比「搁置」有用）', () => {
        expect(flowStatusText('pending', 'failed')).toBe('这一步失败了');
        expect(flowStatusText('pending', 'human_stage')).toBe('等你处理');
        expect(flowStatusText('pending', 'manual')).toBe('干预中：等你处理');
    });

    it('pending 没有原因 / 原因叫不出名字 → 退回状态词，不编', () => {
        expect(flowStatusText('pending', null)).toBe('搁置');
        expect(flowStatusText('pending', undefined)).toBe('搁置');
        expect(flowStatusText('pending', 'stopped')).toBe('已停工');
    });

    it('非 pending 的状态不看原因（原因只对 pending 有意义）', () => {
        expect(flowStatusText('running', 'failed')).toBe('处理中');
        expect(flowStatusText('completed', 'failed')).toBe('已完成');
    });

    it('原因文案只覆盖「需要解释」的那几个 —— 其余留空退回状态词', () => {
        // 收到「已停工」这类不该有的组合时，界面不能崩
        for (const key of Object.keys(FLOW_REASON_TEXT)) {
            const text = FLOW_REASON_TEXT[key as keyof typeof FLOW_REASON_TEXT];
            expect(typeof text).toBe('string');
            expect(text?.trim()).not.toBe('');
        }
    });
});
