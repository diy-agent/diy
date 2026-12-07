// 工作流状态的显示口径：**一份**，列表卡片与详情页共用（2026-12-05）。
//
// 为什么单独成文件：`TaskWorkflows`（任务页左栏卡片）和 `FlowPage`（工作流页）各写过一份
// `STATUS_TEXT`，于是状态词漂了 —— 卡片上还写着 `waiting / blocked / paused`（旧工作流模型的
// 残留，`FlowRunStatus` 里根本没有这三个值），跑起来那些分支永远走不到，状态字和色调一直是错的。
// 谁再想加一个状态，加在这里，两份界面一起跟上。
//
// 真源是 `FlowRunStatus`（`@diy-agent/entity-runtime` 的 flow.ts）；这里的 `Record<...>` 用它
// 约束，缺一个键就编译不过 —— 这就是「不漂」的机制，不靠人记得同步。

import type { FlowReason, FlowRunStatus } from '@diy-agent/entity-runtime';

/** 状态 → 中文。同一个状态在列表和详情页必须说同一种话 */
export const FLOW_STATUS_TEXT: Record<FlowRunStatus, string> = {
    queued: '排队中',
    running: '处理中',
    pending: '搁置',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
};

/**
 * `pending` 的原因 → 中文：同一个状态在界面上要说清「为什么停」。
 *
 * 键是 `FlowReason`，但只覆盖「需要跟人解释」的那几个 —— 所以是 `Partial<Record<>>`，
 * 叫不出名字的原因退回状态词（比编一个更好）。
 */
export const FLOW_REASON_TEXT: Partial<Record<FlowReason, string>> = {
    not_started: '还没开始',
    human_stage: '等你处理',
    manual: '干预中：等你处理',
    no_report: '跑完没交结论',
    failed: '这一步失败了',
    interrupted: '你停止了本轮',
    stopped: '已停工',
};

/** 一个 run 该显示的那句话：有原因说原因（更具体），没有就说状态 */
export function flowStatusText(status: FlowRunStatus, reason?: FlowReason | null): string {
    if (status === 'pending' && reason !== null && reason !== undefined) {
        const named = FLOW_REASON_TEXT[reason];
        if (named !== undefined) return named;
    }
    return FLOW_STATUS_TEXT[status];
}
