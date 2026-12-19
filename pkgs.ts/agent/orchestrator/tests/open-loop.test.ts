// open-loop.test.ts —— 通用自主循环策略（Loop 模式默认）：循环是能力，不是固定流程。
//
// 锁四件事：
//   1. 首轮指令只讲能力与原始消息，不限定开发 / 复审 / 交付流程；
//   2. 模型 status='continue' → 下一轮指令带原始消息 + 已完成轮次小结 + 轮号；
//   3. 模型 status='complete' → 直接完成（allowModelComplete）；blocked → 阻塞；
//   4. dev-review 不吃这一套（完成权仍在 Policy）：status='complete' 也要过 policy.next。

import { describe, expect, it } from 'vitest';

import {
    createDevReviewPolicy,
    createOpenLoopPolicy,
    createTextLoopPolicy,
    OPEN_LOOP_HINT,
    WhileOrchestrator,
} from '../src';

describe('open-loop 策略（Loop 模式默认：能力而非固定流程）', () => {
    const policy = createOpenLoopPolicy(5);
    const orch = new WhileOrchestrator(policy);

    it('首轮只给原始消息 + 循环能力说明（不写死开发 / 复审 / 交付）', () => {
        const step = orch.start({ instruction: '写一首关于秋天的曲子' });
        expect(step.instruction).toContain('【原始消息】写一首关于秋天的曲子');
        expect(step.instruction).toContain(OPEN_LOOP_HINT);
        expect(step.instruction).toContain('loop_report');
        expect(step.instruction).not.toContain('开发');
        expect(step.instruction).not.toContain('复审');
        expect(step.instruction).not.toContain('交付');
    });

    it("continue → 下一轮带原始消息 + 已完成轮次小结", () => {
        const start = orch.start({ instruction: '随便聊聊再干点啥' });
        const decision = orch.onReport({
            state: start.state,
            result: { status: 'continue', summary: '先聊了两句，下一轮打算讲个笑话' },
            round: 1,
        });
        expect(decision.action).toBe('continue');
        if (decision.action !== 'continue') return;
        expect(decision.step.instruction).toContain('【原始消息】随便聊聊再干点啥');
        expect(decision.step.instruction).toContain('- 第 1 轮：先聊了两句，下一轮打算讲个笑话');
        expect(decision.step.instruction).toContain('【第 2 轮】');
    });

    it('complete 直接完成；blocked 直接阻塞（不需要 output 字段）', () => {
        const start = orch.start({ instruction: '任务' });
        expect(
            orch.onReport({ state: start.state, result: { status: 'complete', summary: '做完了' }, round: 1 }),
        ).toMatchObject({ action: 'complete', result: { status: 'complete', summary: '做完了' } });
        expect(
            orch.onReport({ state: start.state, result: { status: 'blocked', summary: '需要人决定' }, round: 1 }),
        ).toEqual({ action: 'blocked', reason: '需要人决定' });
    });

    it('loop_report.next：下一轮指令逐字带【下一步指令】块（同时保留原消息与进度回灌）', () => {
        const start = orch.start({ instruction: '做个任务' });
        const decision = orch.onReport({
            state: start.state,
            result: {
                status: 'continue',
                summary: '第一步完成',
                next: '进入复审阶段：检查刚才的改动',
            },
            round: 1,
        });
        expect(decision.action).toBe('continue');
        if (decision.action !== 'continue') return;
        expect(decision.step.instruction).toContain('【原始消息】做个任务');
        expect(decision.step.instruction).toContain('- 第 1 轮：第一步完成');
        expect(decision.step.instruction).toContain(OPEN_LOOP_HINT);
        expect(decision.step.instruction).toContain('【下一步指令】\n进入复审阶段：检查刚才的改动');
        expect(decision.step.instruction).not.toContain('【第 2 轮】继续推进');
    });

    it('自定义文本策略（工作模式）：首轮/后续轮都附模式文本，next 作为下轮指令', () => {
        const mode = createTextLoopPolicy({ id: 'm-research', text: '【研究模式】每轮做一小步，结束时用 next 给下一轮指令。' });
        const o = new WhileOrchestrator(mode);
        const start = o.start({ instruction: '调研 X' });
        expect(start.instruction).toContain('【原始消息】调研 X');
        expect(start.instruction).toContain('【研究模式】');
        expect(start.instruction).not.toContain('【Loop 模式】');
        const decision = o.onReport({
            state: start.state,
            result: { status: 'continue', summary: '第一轮调研完成', next: '第二轮：查对比方案' },
            round: 1,
        });
        expect(decision.action).toBe('continue');
        if (decision.action !== 'continue') return;
        expect(decision.step.instruction).toContain('【研究模式】');
        expect(decision.step.instruction).toContain('【下一步指令】\n第二轮：查对比方案');
        // 没有 next 时回落「继续推进」
        const noNext = o.onReport({
            state: decision.step.state,
            result: { status: 'continue', summary: '第二轮完成' },
            round: 2,
        });
        expect(noNext.action).toBe('continue');
        if (noNext.action !== 'continue') return;
        expect(noNext.step.instruction).toContain('【第 3 轮】继续推进');
    });

    it('策略带 allowModelComplete / silentEnd=exited（机器人可自己结束，不报也自动退出）', () => {
        expect(policy.allowModelComplete).toBe(true);
        expect(policy.silentEnd).toBe('exited');
    });

    it('dev-review 不允许模型直接 status=complete 跳过阶段（仍交给 policy.next）', () => {
        const dev = new WhileOrchestrator(createDevReviewPolicy(5));
        const start = dev.start({ instruction: '实现 X' });
        const decision = dev.onReport({
            state: start.state,
            result: { status: 'complete', summary: '我宣布完成' },
            round: 1,
        });
        // dev 阶段完成权在 Policy：仍推进到 review，而不是直接完成
        expect(decision.action).toBe('continue');
        if (decision.action !== 'continue') return;
        expect(decision.step.instruction).toContain('【复审】');
    });
});
