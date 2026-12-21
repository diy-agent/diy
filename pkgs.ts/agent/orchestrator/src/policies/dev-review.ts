// dev-review.ts —— 第一个 LoopPolicy：开发 → 复审（不通过打回）→ 交付。
//
// 每轮的话术是**策略里的固定文本**（含「结束前必须调 loop_report」与硬判据）；
// 模型只报告事实（verdict / delivered），下一步全由 Policy 决定。
// 完成权在 Policy：`dev` 轮无论模型怎么说完成，都只能被推进 `review`。
//
// 2026-12-19：状态里带上**原始任务 + 已完成轮次小结**，每一轮的指令都原样带上它们 ——
// 自动压缩（keepTurns=0、不摘要）把旧轮次折叠掉之后，循环仍能知道「本来要做什么、已经走到哪」。
// 同时每轮都要求小步汇报（一轮只推一小步），别让单轮膨胀到几十/上百步。

import type { LoopDecision, LoopPolicy, LoopResult, LoopStep } from '../types';

export type DevReviewStage = 'dev' | 'review' | 'deliver';

/** 已结束的一轮小结（随每轮指令回灌，压缩失忆后靠它续命） */
export interface DevReviewProgressEntry {
    round: number;
    stage: DevReviewStage;
    summary: string;
    /** 复审轮的结论（pass / fail）；其它阶段没有 */
    verdict?: string;
}

export interface DevReviewState {
    stage: DevReviewStage;
    /** 用户原始任务（每轮指令都原样带上） */
    task: string;
    /** 已结束轮次的小结（最近 MAX_PROGRESS 条） */
    progress: DevReviewProgressEntry[];
}

export const DEV_REVIEW_MAX_ROUNDS = 12;

/**
 * 连续复审不通过的上限（「不绕一圈」硬约束，2026-12-19）：
 * 修了又打回、打回又修，连续 3 轮复审 verdict=fail 就停 loop 交还人（不再烧下去）。
 */
export const MAX_CONSECUTIVE_REVIEW_FAILS = 3;

/** 随指令回灌的进度最多保留几条（等于轮次上限：不截掉任何一轮） */
const MAX_PROGRESS = DEV_REVIEW_MAX_ROUNDS;

/** 单条 summary 进进度表的最大长度（防模型写一大段把每轮指令撑爆） */
const MAX_SUMMARY_CHARS = 400;

/** 固定话术（可读、可测；不要写进模型动态生成） */
export const DEV_REVIEW_PROMPTS = {
    dev: (): string =>
        '【第 1 轮 · 开发】按上面的用户要求完成开发并自测（跑相关测试 / 检查）。\n' +
        '一轮只推进一小步：做完就汇报，不要一口气把整个任务做到底；' +
        '如果跑了很多步仍未做完，也先汇报进度（summary 写清已完成 / 未完成），下一轮接着做。\n' +
        '本轮结束前调用 `loop_report` 汇报（每轮只报一次，受理即结束本轮）：' +
        "`loop_report({status:'continue', summary:'…'})`；做不了就 `status:'blocked'` 说明原因。",
    review:
        '【复审】独立检查上一轮的开发成果：读 diff、跑相关测试、对照上面的原始任务找 bug 与遗漏（不要直接交付）。\n' +
        '本轮结束前调用 `loop_report` 给出复审结论（每轮只报一次）：\n' +
        "- 通过：`loop_report({status:'continue', summary:'复审通过', output:{verdict:'pass'}})`\n" +
        "- 有问题：`loop_report({status:'continue', summary:'发现 N 个问题', output:{verdict:'fail', issues:['…']}})`\n" +
        "- 无法继续：`loop_report({status:'blocked', summary:'…'})`",
    fix: (issues: unknown): string =>
        `【修复】上一轮复审发现以下问题：${JSON.stringify(issues ?? [])}\n` +
        '逐条修复并验证，一轮只推进一小步（做完就汇报；没做完先汇报进度）。然后本轮结束调用 ' +
        "`loop_report({status:'continue', summary:'修复完成'})`；修不了用 `status:'blocked'` 说明原因。",
    deliver:
        '【交付】复审已通过。按项目流程完成交付（提交 / 推送分支 / 开 PR 或合并，遵守仓库规则）。\n' +
        '本轮结束调用 `loop_report`：' +
        "- 交付完成：`loop_report({status:'continue', summary:'交付完成', output:{delivered:true}})`\n" +
        "- 需要人处理：`loop_report({status:'blocked', summary:'…'})`",
} as const;

/** 单条 summary 的超长截断（记录与回灌两头都用同一把尺子） */
function clipSummary(summary: string): string {
    return summary.length > MAX_SUMMARY_CHARS ? `${summary.slice(0, MAX_SUMMARY_CHARS)}…` : summary;
}

/**
 * 旧快照兼容（2026-12-19）：升级前落盘的 `notice.data.loop.state` 只有 `{ stage }`
 * （没有 task / progress）——恢复后进来必须归一化，不能直接 spread / trim / length 就炸。
 */
function normalizeState(state: Partial<DevReviewState> | undefined): DevReviewState {
    const stage: DevReviewStage =
        state?.stage === 'review' || state?.stage === 'deliver' || state?.stage === 'dev' ? state.stage : 'dev';
    return {
        stage,
        task: typeof state?.task === 'string' ? state.task : '',
        progress: Array.isArray(state?.progress) ? state.progress : [],
    };
}

/** 每轮指令的开头：原始任务 + 已完成轮次（压缩把旧轮次折叠掉也不丢） */
export function devReviewBriefOf(input: DevReviewState): string {
    const state = normalizeState(input);
    const lines = [`【原始任务】${state.task.trim()}`];
    if (state.progress.length === 0) {
        lines.push('【已完成轮次】无（这是第一轮）');
    } else {
        lines.push('【已完成轮次】');
        for (const entry of state.progress) {
            const verdict = entry.verdict === undefined ? '' : `（verdict=${entry.verdict}）`;
            lines.push(`- 第 ${entry.round} 轮 · ${entry.stage}：${clipSummary(entry.summary)}${verdict}`);
        }
    }
    return lines.join('\n');
}

/** 把刚结束的这一轮记进进度表（state 的 stage 是这一轮所在的阶段） */
function withProgress(
    state: DevReviewState,
    round: number,
    result: LoopResult,
    output: Record<string, unknown>,
): DevReviewState {
    const summary = clipSummary(result.summary);
    const verdict = output['verdict'];
    const entry: DevReviewProgressEntry = {
        round,
        stage: state.stage,
        summary,
        ...(typeof verdict === 'string' ? { verdict } : {}),
    };
    return { ...state, progress: [...state.progress, entry].slice(-MAX_PROGRESS) };
}

/** 进度表里自上次复审通过以来连续「复审 fail」的条数（含刚结束的这一轮；中间夹的 dev 修复轮跳过） */
function trailingReviewFails(progress: readonly DevReviewProgressEntry[]): number {
    let n = 0;
    for (let i = progress.length - 1; i >= 0; i -= 1) {
        const entry = progress[i]!;
        if (entry.stage !== 'review') continue;
        if (entry.verdict === 'fail') n += 1;
        else break;
    }
    return n;
}

/** 造一轮：指令 = 原始任务 + 已完成轮次 + 本阶段话术；状态换到下一阶段 */
function stepTo(state: DevReviewState, stage: DevReviewStage, body: string): LoopStep<DevReviewState> {
    const next: DevReviewState = { ...state, stage };
    return { instruction: `${devReviewBriefOf(next)}\n\n${body}`, state: next };
}

/** 造一份 dev-review 策略；`maxRounds` 缺省 12 */
export function createDevReviewPolicy(maxRounds: number): LoopPolicy<DevReviewState> {
    return {
        id: 'dev-review',
        maxRounds,
        initial(input) {
            const state: DevReviewState = { stage: 'dev', task: input.instruction, progress: [] };
            return {
                instruction: `${devReviewBriefOf(state)}\n\n${DEV_REVIEW_PROMPTS.dev()}`,
                state,
            };
        },
        next({ state, result, round }): LoopDecision<DevReviewState> {
            const out = result.output ?? {};
            const current = normalizeState(state);
            const base = withProgress(current, round, result, out);
            switch (current.stage) {
                case 'dev':
                    // 完成权在 Policy：dev 轮报什么事实都只能被推进 review（不能跳过复审）
                    return { action: 'continue', step: stepTo(base, 'review', DEV_REVIEW_PROMPTS.review) };
                case 'review':
                    if (out['verdict'] === 'pass') {
                        return { action: 'continue', step: stepTo(base, 'deliver', DEV_REVIEW_PROMPTS.deliver) };
                    }
                    if (out['verdict'] === 'fail') {
                        const fails = trailingReviewFails(base.progress);
                        if (fails >= MAX_CONSECUTIVE_REVIEW_FAILS) {
                            // 不绕一圈：连续打回已达上限 → 停下交还人，而不是无限修 → 审 → 修
                            return {
                                action: 'blocked',
                                reason: `连续 ${String(fails)} 轮复审未通过（原地打转）：停 loop 交还人决定下一步`,
                            };
                        }
                        return {
                            action: 'continue',
                            step: stepTo(base, 'dev', DEV_REVIEW_PROMPTS.fix(out['issues'])),
                        };
                    }
                    return { action: 'blocked', reason: '复审未给出有效 verdict（pass / fail）' };
                case 'deliver':
                    if (out['delivered'] === true) return { action: 'complete', result };
                    return { action: 'continue', step: stepTo(base, 'deliver', DEV_REVIEW_PROMPTS.deliver) };
            }
        },
    };
}

/** 缺省实例（id: dev-review，12 轮） */
export const devReviewPolicy: LoopPolicy<DevReviewState> = createDevReviewPolicy(DEV_REVIEW_MAX_ROUNDS);

/** 循环结束时（complete）的中间结果类型，方便 Host 记结果 */
export type DevReviewDecision = LoopDecision<DevReviewState>;
export type DevReviewStep = LoopStep<DevReviewState>;
