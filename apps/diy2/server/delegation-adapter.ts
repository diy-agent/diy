// delegation-adapter.ts —— 组合根适配：把 @diy-agent/delegation 的端口接到 diy2 的账本 / 快照上。
//
// 装配三样上层端口：
//   · 上下文贡献者（vars.task.parent / children）+ 目标解析（to: parent / child）—— 来自委派快照（同步）；
//   · 委派提示词（给子任务的首条任务说明）—— 业务文案留在这里，不进 delegation 包；
//   · 存储端口由 app.ts 直接把 AsyncStore 的委派方法透传进 DelegationStorePort（SQL 真源在 entity-runtime）。
import {
    createDelegationContext,
    type DelegationContext,
    type DelegationSnapshot,
} from '@diy-agent/delegation';

export interface DelegationAdapterDeps {
    snapshot: DelegationSnapshot;
}

export function createDelegationAdapter(deps: DelegationAdapterDeps): DelegationContext {
    return createDelegationContext(deps.snapshot);
}

/** 给子任务的首条任务说明（父→子第一条消息）：标题 + 需求清单（可选）+ plan */
export function buildDelegationPrompt(input: {
    title: string;
    requirements?: readonly string[];
    plan?: string;
}): string {
    const lines: string[] = [`你是被委派的子任务「${input.title}」。`];
    const requirements = input.requirements ?? [];
    if (requirements.length > 0) {
        lines.push('交付需求（按顺序做）：');
        requirements.forEach((requirement, index) => {
            lines.push(`${String(index + 1)}. ${requirement}`);
        });
    }
    if (input.plan !== undefined && input.plan.trim() !== '') {
        lines.push('', '做法 / 约束：', input.plan.trim());
    }
    lines.push(
        '',
        // 2026-12-25 Loop 停用：loop_report 不可用（工具已摘掉）—— 完成后用 post_message 报请审回执。
        '完成后用 post_message 发给 parent 报请审回执（可带 replyTo / artifactVersion）；需要父任务复核时同样走它。',
    );
    return lines.join('\n');
}
