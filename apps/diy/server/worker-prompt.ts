// worker-prompt.ts —— 给 Work 的执行者（worker）的首条任务说明（Work #281：没有 delegation）。

export interface WorkerPromptInput {
    title: string;
    workItems?: readonly string[];
    plan?: string;
}

/** 给 worker 的首条任务说明：标题 + WorkItem 清单（可选）+ plan */
export function buildWorkerPrompt(input: WorkerPromptInput): string {
    const lines: string[] = [`你是这个 Work 的执行者（worker）：「${input.title}」。`];
    const workItems = input.workItems ?? [];
    if (workItems.length > 0) {
        lines.push('交付 WorkItem（按顺序做）：');
        workItems.forEach((workitem, index) => {
            lines.push(`${String(index + 1)}. ${workitem}`);
        });
    }
    if (input.plan !== undefined && input.plan.trim() !== '') {
        lines.push('', '做法 / 约束：', input.plan.trim());
    }
    lines.push(
        '',
        '完成后用 post_message 发给 parent 请审（或 api.works.report 回报 review-request / blocked / merged）。' +
            '写交付用 work_worker_write({ workId, workitemId, token, deliverable, receipt })；workId 见上下文 vars.works，token / executor 见上下文 / 首条说明。',
    );
    return lines.join('\n');
}
