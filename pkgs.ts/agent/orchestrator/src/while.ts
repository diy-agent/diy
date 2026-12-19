// while.ts —— 单 Agent 的 while 骨架（纯逻辑，无 IO）。
//
// 第一版只有这一种骨架：一轮 `loop_report` → 调 `policy.next` → 得到决策。
// Host 负责把决策落成投递 / 停止 / 阻塞；这里只算，不做任何副作用。

import type { LoopDecision, LoopPolicy, LoopResult, LoopStep } from './types';

export class WhileOrchestrator<State = unknown> {
    constructor(private readonly policy: LoopPolicy<State>) {}

    start(input: { instruction: string }): LoopStep<State> {
        return this.policy.initial(input);
    }

    /**
     * 一轮报告后的决定。
     *
     * 两条 Host 级硬判据也放在这里（Policy 说继续也不能越过）：
     *   · `result.status === 'blocked'` → 阻塞；
     *   · 到 `maxRounds` 还想 continue → 阻塞（最后一轮可以 complete）。
     *
     * `status === 'complete'` 只在 Policy 声明 `allowModelComplete: true`（开放循环）时直接生效；
     * 其余 Policy（如 dev-review）继续交给 `policy.next` 判（完成权仍在 Policy）。
     */
    onReport(ctx: { state: State; result: LoopResult; round: number }): LoopDecision<State> {
        if (ctx.result.status === 'blocked') return { action: 'blocked', reason: ctx.result.summary };
        if (ctx.result.status === 'complete' && this.policy.allowModelComplete === true) {
            return { action: 'complete', result: ctx.result };
        }
        const decision = this.policy.next(ctx);
        if (decision.action === 'continue' && ctx.round >= this.policy.maxRounds) {
            return { action: 'blocked', reason: `达到最大轮次限制（${this.policy.maxRounds}）` };
        }
        return decision;
    }
}
