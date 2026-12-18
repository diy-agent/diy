// dev-review.test.ts —— WhileOrchestrator + dev-review 策略（纯逻辑，无 IO）。
//
// 锁四件事：
//   1. 正常路径：开发 → 复审 fail → 修复（dev）→ 复审 pass → 交付 → complete；
//   2. 完成权在 Policy：dev 轮报 delivered / verdict 也不能跳过复审；
//   3. 阻塞：report status=blocked、复审无有效 verdict；
//   4. 轮次硬上限：maxRounds 到顶还想 continue → blocked（最后一轮仍可 complete）。

import { describe, expect, it } from 'vitest';

import { WhileOrchestrator } from '../src/while';
import { createDevReviewPolicy, type DevReviewState } from '../src/policies/dev-review';
import type { LoopResult } from '../src/types';

function runFlow(policy = createDevReviewPolicy(12)) {
    const orch = new WhileOrchestrator<DevReviewState>(policy);
    const steps: Array<{ instruction: string; state: DevReviewState }> = [];
    steps.push(orch.start({ instruction: '实现 X' }));
    return { orch, steps };
}

describe('dev-review 策略（WhileOrchestrator 骨架）', () => {
    it('开发 → 复审 fail → 修复 → 复审 pass → 交付 → complete', () => {
        const policy = createDevReviewPolicy();
        const { orch } = runFlow(policy);

        const d1 = orch.onReport({ state: { stage: 'dev' }, result: { status: 'continue', summary: '开发完成' }, round: 1 });
        expect(d1.action).toBe('continue');
        expect(d1.action === 'continue' && d1.step.state).toEqual({ stage: 'review' });

        const d2 = orch.onReport({
            state: { stage: 'review' },
            result: { status: 'continue', summary: '2 个问题', output: { verdict: 'fail', issues: ['a', 'b'] } },
            round: 2,
        });
        expect(d2.action === 'continue' && d2.step.state).toEqual({ stage: 'dev' });
        expect(d2.action === 'continue' && d2.step.instruction.includes('修复')).toBe(true);

        const d3 = orch.onReport({ state: { stage: 'dev' }, result: { status: 'continue', summary: '修好了' }, round: 3 });
        expect(d3.action === 'continue' && d3.step.state).toEqual({ stage: 'review' });

        const d4 = orch.onReport({
            state: { stage: 'review' },
            result: { status: 'continue', summary: '通过', output: { verdict: 'pass' } },
            round: 4,
        });
        expect(d4.action === 'continue' && d4.step.state).toEqual({ stage: 'deliver' });

        const d5 = orch.onReport({
            state: { stage: 'deliver' },
            result: { status: 'continue', summary: '已合入', output: { delivered: true } },
            round: 5,
        });
        expect(d5).toMatchObject({ action: 'complete' });
    });

    it('完成权在 Policy：dev 轮无论模型报什么事实都只能被推进复审', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy());
        const d = orch.onReport({
            state: { stage: 'dev' },
            result: { status: 'continue', summary: '我全部完成了', output: { delivered: true, verdict: 'pass' } },
            round: 1,
        });
        expect(d.action).toBe('continue');
        expect(d.action === 'continue' && d.step.state).toEqual({ stage: 'review' });
    });

    it('status=blocked 直接阻塞（停 loop 等人）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy());
        const d = orch.onReport({
            state: { stage: 'dev' },
            result: { status: 'blocked', summary: '没有权限，需要人来定' },
            round: 1,
        });
        expect(d).toEqual({ action: 'blocked', reason: '没有权限，需要人来定' });
    });

    it('复审没给有效 verdict → blocked（不盲续）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy());
        const d = orch.onReport({
            state: { stage: 'review' },
            result: { status: 'continue', summary: '看完了', output: { foo: 1 } },
            round: 2,
        });
        expect(d.action).toBe('blocked');
    });

    it('到 maxRounds 还想 continue → blocked；最后一轮仍可 complete', () => {
        const policy = createDevReviewPolicy(2);
        const orch = new WhileOrchestrator(policy);

        // round 1 < max：可以 continue
        const d1 = orch.onReport({ state: { stage: 'dev' }, result: { status: 'continue', summary: 'ok' }, round: 1 });
        expect(d1.action).toBe('continue');

        // round 2 == max 且还想 continue → blocked
        const d2 = orch.onReport({
            state: { stage: 'review' },
            result: { status: 'continue', summary: 'fail', output: { verdict: 'fail' } },
            round: 2,
        });
        expect(d2).toMatchObject({ action: 'blocked' });

        // 最后一轮 complete 允许
        const d3 = orch.onReport({
            state: { stage: 'deliver' },
            result: { status: 'continue', summary: 'done', output: { delivered: true } },
            round: 2,
        });
        expect(d3).toMatchObject({ action: 'complete' });
    });

    it('初始指令带用户任务与「调 loop_report」要求', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy());
        const step = orch.start({ instruction: '加一个字段' });
        expect(step.instruction).toContain('加一个字段');
        expect(step.instruction).toContain('loop_report');
        expect(step.state).toEqual({ stage: 'dev' });
    });

    it('LoopResult 是 continue|blocked（没有 complete 让模型跳过阶段）', () => {
        const r: LoopResult = { status: 'continue', summary: 'x' };
        expect(['continue', 'blocked']).toContain(r.status);
    });
});
