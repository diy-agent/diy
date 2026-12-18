// dev-review.ts —— 第一个 LoopPolicy：开发 → 复审（不通过打回）→ 交付。
//
// 每轮的话术是**策略里的固定文本**（含「结束前必须调 loop_report」与硬判据）；
// 模型只报告事实（verdict / delivered），下一步全由 Policy 决定。
// 完成权在 Policy：`dev` 轮无论模型怎么说完成，都只能被推进 `review`。

import type { LoopDecision, LoopPolicy, LoopStep } from '../types';

export type DevReviewStage = 'dev' | 'review' | 'deliver';

export interface DevReviewState {
    stage: DevReviewStage;
}

export const DEV_REVIEW_MAX_ROUNDS = 12;

/** 固定话术（可读、可测；不要写进模型动态生成） */
export const DEV_REVIEW_PROMPTS = {
    dev: (task: string): string =>
        `${task}\n\n【第 1 轮 · 开发】按上面的用户要求完成开发并自测（跑相关测试 / 检查）。\n` +
        '本轮结束前调用 `loop_report` 汇报（每轮只报一次，受理即结束本轮）：' +
        "`loop_report({status:'continue', summary:'…'})`；做不了就 `status:'blocked'` 说明原因。",
    review:
        '【复审】独立检查上一轮的开发成果：读 diff、跑相关测试、对照用户要求找 bug 与遗漏（不要直接交付）。\n' +
        '本轮结束前调用 `loop_report` 给出复审结论（每轮只报一次）：\n' +
        "- 通过：`loop_report({status:'continue', summary:'复审通过', output:{verdict:'pass'}})`\n" +
        "- 有问题：`loop_report({status:'continue', summary:'发现 N 个问题', output:{verdict:'fail', issues:['…']}})`\n" +
        "- 无法继续：`loop_report({status:'blocked', summary:'…'})`",
    fix: (issues: unknown): string =>
        `【修复】上一轮复审发现以下问题：${JSON.stringify(issues ?? [])}\n` +
        '逐条修复并验证，然后本轮结束调用 ' +
        "`loop_report({status:'continue', summary:'修复完成'})`；修不了用 `status:'blocked'` 说明原因。",
    deliver:
        '【交付】复审已通过。按项目流程完成交付（提交 / 推送分支 / 开 PR 或合并，遵守仓库规则）。\n' +
        '本轮结束调用 `loop_report`：' +
        "- 交付完成：`loop_report({status:'continue', summary:'交付完成', output:{delivered:true}})`\n" +
        "- 需要人处理：`loop_report({status:'blocked', summary:'…'})`",
} as const;

/** 造一份 dev-review 策略；`maxRounds` 缺省 12 */
export function createDevReviewPolicy(maxRounds = DEV_REVIEW_MAX_ROUNDS): LoopPolicy<DevReviewState> {
    return {
        id: 'dev-review',
        maxRounds,
        initial(input) {
            return { instruction: DEV_REVIEW_PROMPTS.dev(input.instruction), state: { stage: 'dev' } };
        },
        next({ state, result, round }): LoopDecision<DevReviewState> {
            const out = result.output ?? {};
            switch (state.stage) {
                case 'dev':
                    // 完成权在 Policy：dev 轮报什么事实都只能被推进 review（不能跳过复审）
                    void round;
                    return { action: 'continue', step: { instruction: DEV_REVIEW_PROMPTS.review, state: { stage: 'review' } } };
                case 'review':
                    if (out['verdict'] === 'pass') {
                        return {
                            action: 'continue',
                            step: { instruction: DEV_REVIEW_PROMPTS.deliver, state: { stage: 'deliver' } },
                        };
                    }
                    if (out['verdict'] === 'fail') {
                        return {
                            action: 'continue',
                            step: {
                                instruction: DEV_REVIEW_PROMPTS.fix(out['issues']),
                                state: { stage: 'dev' },
                            },
                        };
                    }
                    return { action: 'blocked', reason: '复审未给出有效 verdict（pass / fail）' };
                case 'deliver':
                    if (out['delivered'] === true) return { action: 'complete', result };
                    return {
                        action: 'continue',
                        step: { instruction: DEV_REVIEW_PROMPTS.deliver, state },
                    };
            }
        },
    };
}

/** 缺省实例（id: dev-review，12 轮） */
export const devReviewPolicy: LoopPolicy<DevReviewState> = createDevReviewPolicy();

/** 循环结束时（complete）的中间结果类型，方便 Host 记结果 */
export type DevReviewDecision = LoopDecision<DevReviewState>;
export type DevReviewStep = LoopStep<DevReviewState>;
