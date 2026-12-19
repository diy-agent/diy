// types.ts —— 单 Agent 轮次循环编排的契约（纯类型，无任何 runtime / AI SDK 依赖）。
//
// 分工：
//   · LoopPolicy（可换的任务规则）决定「下一轮做什么 / 停 / 阻塞」；
//   · Host（entity-runtime）负责执行、持久化、恢复、**强制约束**（轮次上限/预算/人工插话）。
//
// 关键取舍（2026-12-18 评审）：有固定流程的 Policy（如 dev-review）里模型只能报告**事实**，
// 不能宣布「我完成了」跳过阶段：`LoopResult.status` 里的 `complete` 仅在 Policy 声明
// `allowModelComplete: true`（开放循环）时才直接结束；否则交给 `policy.next` 判。

/** 一轮结束前模型通过 `loop_report` 工具提交的结构化结果 */
export interface LoopResult {
    /**
     * `continue` = 本轮报完（下一步由 Policy 定）；`complete` = 模型认为已完成（仅 `allowModelComplete` 的 Policy 认）；
     * `blocked` = 卡住 / 需人决定，停 loop 等人
     */
    status: 'continue' | 'complete' | 'blocked';
    /** 一句话小结（给人看 + policy 阻塞原因） */
    summary: string;
    /** 策略自定义的结构化事实（如 `{ verdict: 'pass' }` / `{ delivered: true }`） */
    output?: Record<string, unknown>;
    /**
     * 下一步指令（可选，2026-12-19 u33）：模型给下一轮的开场指令。
     * 文本循环策略（open / 自定义工作模式）把它逐字放进下一轮指令的【下一步指令】块；
     * 固定流程策略（如 dev-review）可以忽略它。
     */
    next?: string;
}

/** 一轮要投给 agent 的指令与 loop 状态 */
export interface LoopStep<State = unknown> {
    instruction: string;
    state: State;
}

/** 一轮报告之后 Policy 的决定 */
export type LoopDecision<State = unknown> =
    | { action: 'continue'; step: LoopStep<State> }
    | { action: 'complete'; result: LoopResult }
    | { action: 'blocked'; reason: string };

/** 任务规则（可替换）。实例由装配方（apps/diy2）按 id 注入。 */
export interface LoopPolicy<State = unknown> {
    id: string;
    /** 连续自动推进的轮次上限（Host 也按它做硬约束） */
    maxRounds: number;
    /**
     * 是否允许模型用 `loop_report status='complete'` 直接结束循环（缺省 false = 完成权在 Policy，
     * 同 dev-review）；开放循环（open-loop）设为 true。
     */
    allowModelComplete?: boolean;
    /**
     * 一轮正常结束但没报 `loop_report` 时怎么算（缺省 `blocked` = 受阻）：
     * `exited` = 自然结束，自动退出循环（开放循环用这个：不报就表示不想再续）。
     */
    silentEnd?: 'blocked' | 'exited';
    /** 第一轮的指令与初始状态（用户任务文本作为 instruction 传入） */
    initial(input: { instruction: string }): LoopStep<State>;
    /** 一轮报告后的下一步：基于 state / result / round 做决定 */
    next(ctx: { state: State; result: LoopResult; round: number }): LoopDecision<State>;
}
