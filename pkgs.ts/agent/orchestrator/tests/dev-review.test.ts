// dev-review.test.ts —— WhileOrchestrator + dev-review 策略（纯逻辑，无 IO）。
//
// 锁五件事：
//   1. 正常路径：开发 → 复审 fail → 修复（dev）→ 复审 pass → 交付 → complete；
//   2. 完成权在 Policy：dev 轮报 delivered / verdict 也不能跳过复审；
//   3. 阻塞：report status=blocked、复审无有效 verdict；
//   4. 轮次硬上限：maxRounds 到顶还想 continue → blocked（最后一轮仍可 complete）；
//   5. 每轮指令回灌原始任务 + 已完成轮次（自动压缩折叠旧轮次后不丢任务 / 知道走到哪）。

import { describe, expect, it } from 'vitest';

import { WhileOrchestrator } from '../src/while';
import {
    DEV_REVIEW_MAX_ROUNDS,
    createDevReviewPolicy,
    devReviewBriefOf,
    type DevReviewState,
} from '../src/policies/dev-review';
import type { LoopResult } from '../src/types';

function stateOf(stage: DevReviewState['stage'], over: Partial<DevReviewState> = {}): DevReviewState {
    return { stage, task: '实现 X', progress: [], ...over };
}

function runFlow(policy = createDevReviewPolicy(12)) {
    const orch = new WhileOrchestrator<DevReviewState>(policy);
    const steps: Array<{ instruction: string; state: DevReviewState }> = [];
    steps.push(orch.start({ instruction: '实现 X' }));
    return { orch, steps };
}

describe('dev-review 策略（WhileOrchestrator 骨架）', () => {
    it('开发 → 复审 fail → 修复 → 复审 pass → 交付 → complete', () => {
        const policy = createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS);
        const { orch } = runFlow(policy);

        const s1 = stateOf('dev');
        const d1 = orch.onReport({ state: s1, result: { status: 'continue', summary: '开发完成' }, round: 1 });
        expect(d1.action).toBe('continue');
        if (d1.action !== 'continue') return;
        expect(d1.step.state.stage).toBe('review');
        expect(d1.step.state.task).toBe('实现 X');
        expect(d1.step.state.progress).toEqual([{ round: 1, stage: 'dev', summary: '开发完成' }]);

        const d2 = orch.onReport({
            state: d1.step.state,
            result: { status: 'continue', summary: '2 个问题', output: { verdict: 'fail', issues: ['a', 'b'] } },
            round: 2,
        });
        expect(d2.action === 'continue' && d2.step.state.stage).toBe('dev');
        expect(d2.action === 'continue' && d2.step.instruction.includes('修复')).toBe(true);
        if (d2.action !== 'continue') return;

        const d3 = orch.onReport({
            state: d2.step.state,
            result: { status: 'continue', summary: '修好了' },
            round: 3,
        });
        expect(d3.action === 'continue' && d3.step.state.stage).toBe('review');
        if (d3.action !== 'continue') return;

        const d4 = orch.onReport({
            state: d3.step.state,
            result: { status: 'continue', summary: '通过', output: { verdict: 'pass' } },
            round: 4,
        });
        expect(d4.action === 'continue' && d4.step.state.stage).toBe('deliver');
        if (d4.action !== 'continue') return;

        const d5 = orch.onReport({
            state: d4.step.state,
            result: { status: 'continue', summary: '已合入', output: { delivered: true } },
            round: 5,
        });
        expect(d5).toMatchObject({ action: 'complete' });
    });

    it('完成权在 Policy：dev 轮无论模型报什么事实都只能被推进复审', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const d = orch.onReport({
            state: stateOf('dev'),
            result: { status: 'continue', summary: '我全部完成了', output: { delivered: true, verdict: 'pass' } },
            round: 1,
        });
        expect(d.action).toBe('continue');
        expect(d.action === 'continue' && d.step.state.stage).toBe('review');
    });

    it('status=blocked 直接阻塞（停 loop 等人）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const d = orch.onReport({
            state: stateOf('dev'),
            result: { status: 'blocked', summary: '没有权限，需要人来定' },
            round: 1,
        });
        expect(d).toEqual({ action: 'blocked', reason: '没有权限，需要人来定' });
    });

    it('复审没给有效 verdict → blocked（不盲续）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const d = orch.onReport({
            state: stateOf('review', { progress: [{ round: 1, stage: 'dev', summary: '开发完成' }] }),
            result: { status: 'continue', summary: '看完了', output: { foo: 1 } },
            round: 2,
        });
        expect(d.action).toBe('blocked');
    });

    it('到 maxRounds 还想 continue → blocked；最后一轮仍可 complete', () => {
        const policy = createDevReviewPolicy(2);
        const orch = new WhileOrchestrator(policy);

        // round 1 < max：可以 continue
        const d1 = orch.onReport({ state: stateOf('dev'), result: { status: 'continue', summary: 'ok' }, round: 1 });
        expect(d1.action).toBe('continue');

        // round 2 == max 且还想 continue → blocked
        const d2 = orch.onReport({
            state: stateOf('review'),
            result: { status: 'continue', summary: 'fail', output: { verdict: 'fail' } },
            round: 2,
        });
        expect(d2).toMatchObject({ action: 'blocked' });

        // 最后一轮 complete 允许
        const d3 = orch.onReport({
            state: stateOf('deliver'),
            result: { status: 'continue', summary: 'done', output: { delivered: true } },
            round: 2,
        });
        expect(d3).toMatchObject({ action: 'complete' });
    });

    it('不绕圈子：连续 3 轮复审 fail → blocked 交还人（不再无限修 → 审 → 修）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const state = stateOf('review', {
            progress: [
                { round: 1, stage: 'dev', summary: '开发' },
                { round: 2, stage: 'review', summary: '问题 1', verdict: 'fail' },
                { round: 3, stage: 'dev', summary: '修 1' },
                { round: 4, stage: 'review', summary: '问题 2', verdict: 'fail' },
                { round: 5, stage: 'dev', summary: '修 2' },
            ],
        });
        // 第 3 次复审 fail（含本轮共 3 条）→ 停 loop，不再继续打回
        const d = orch.onReport({
            state,
            result: { status: 'continue', summary: '还有问题', output: { verdict: 'fail', issues: ['x'] } },
            round: 6,
        });
        expect(d.action).toBe('blocked');
        expect(d.action === 'blocked' && d.reason).toContain('连续 3 轮复审未通过');

        // 中间夹的 dev 轮不重置计数（仍算连续 fail）；一次 pass 才清零
        const onceFails = orch.onReport({
            state: stateOf('review', {
                progress: [
                    { round: 1, stage: 'review', summary: '问题 1', verdict: 'fail' },
                    { round: 2, stage: 'dev', summary: '修 1' },
                ],
            }),
            result: { status: 'continue', summary: '问题 2', output: { verdict: 'fail', issues: ['x'] } },
            round: 3,
        });
        expect(onceFails.action).toBe('continue');
    });

    it('初始指令带用户任务与「调 loop_report」要求', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const step = orch.start({ instruction: '加一个字段' });
        expect(step.instruction).toContain('加一个字段');
        expect(step.instruction).toContain('loop_report');
        expect(step.state).toEqual({ stage: 'dev', task: '加一个字段', progress: [] });
    });

    it('压缩失忆保护：每轮指令都回灌原始任务 + 已完成轮次（任务 / 进度不随旧轮次被折叠而丢）', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const s1 = orch.start({ instruction: '实现 A 功能' });
        expect(s1.instruction).toContain('【原始任务】实现 A 功能');

        const d1 = orch.onReport({
            state: s1.state,
            result: { status: 'continue', summary: '写了骨架 + 单测' },
            round: 1,
        });
        expect(d1.action).toBe('continue');
        if (d1.action !== 'continue') return;
        // 第 2 轮（复审）指令：原始任务 + 第 1 轮小结都在
        expect(d1.step.instruction).toContain('【原始任务】实现 A 功能');
        expect(d1.step.instruction).toContain('第 1 轮 · dev：写了骨架 + 单测');

        const d2 = orch.onReport({
            state: d1.step.state,
            result: {
                status: 'continue',
                summary: '发现缺测试',
                output: { verdict: 'fail', issues: ['缺测试'] },
            },
            round: 2,
        });
        expect(d2.action).toBe('continue');
        if (d2.action !== 'continue') return;
        // 第 3 轮（修复）指令：任务原文 + 前两轮小结（含复审 verdict）+ issues 都在
        expect(d2.step.instruction).toContain('【原始任务】实现 A 功能');
        expect(d2.step.instruction).toContain('第 1 轮 · dev：写了骨架 + 单测');
        expect(d2.step.instruction).toContain('第 2 轮 · review：发现缺测试（verdict=fail）');
        expect(d2.step.instruction).toContain('缺测试');
    });

    it('旧快照状态（只有 stage，缺 task/progress）兼容：onReport 不崩、继续推进', () => {
        const orch = new WhileOrchestrator(createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS));
        const legacy = { stage: 'dev' } as unknown as DevReviewState;
        const d = orch.onReport({
            state: legacy,
            result: { status: 'continue', summary: '开发完成' },
            round: 1,
        });
        expect(d.action).toBe('continue');
        if (d.action !== 'continue') return;
        expect(d.step.state.progress).toHaveLength(1);
        expect(d.step.state.task).toBe('');
        expect(d.step.instruction).toContain('【复审】');
        // 旧 state 直接渲染 brief 也不崩
        expect(devReviewBriefOf(legacy)).toContain('这是第一轮');
    });

    it('devReviewBriefOf：空进度写明第一轮；超长 summary 截断', () => {
        expect(devReviewBriefOf({ stage: 'dev', task: ' 任务 ', progress: [] })).toContain('这是第一轮');
        const brief = devReviewBriefOf({
            stage: 'dev',
            task: '任务',
            progress: [{ round: 1, stage: 'dev', summary: 'x'.repeat(9999) }],
        });
        expect(brief.length).toBeLessThan(600);
    });

    it('LoopResult 是 continue|blocked（没有 complete 让模型跳过阶段）', () => {
        const r: LoopResult = { status: 'continue', summary: 'x' };
        expect(['continue', 'blocked']).toContain(r.status);
    });
});
