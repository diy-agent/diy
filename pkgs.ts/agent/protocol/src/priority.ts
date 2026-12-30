// priority.ts —— 优先级（WorkItem 上挂 `priority`）的枚举与排序口径。
//
// 2026-12-30（Work #278）：
//   · 优先级挂在 **WorkItem** 上（`work_items.priority`）：`P0` 最高 → `P3` 最低；`null` = 未设（**没有默认值**）。
//   · **Work 的优先级 = 它的 WorkItems 的最大优先级投影**（P0 最高）—— 不落列，实时算（同 lastActivityAt 一样是只读投影）。
//   · 枚举值与任务头 `priority` 字段同一套口径（P0-P3）。

export const WORKITEM_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type WorkItemPriority = (typeof WORKITEM_PRIORITIES)[number];

export function isWorkItemPriority(value: unknown): value is WorkItemPriority {
    return typeof value === 'string' && (WORKITEM_PRIORITIES as readonly string[]).includes(value);
}

/** 排序用的数值序：P0 = 0（最高）… P3 = 3；未设（null / undefined）排最后（99） */
export function workItemPriorityRank(value: WorkItemPriority | null | undefined): number {
    if (value === null || value === undefined) return 99;
    const index = WORKITEM_PRIORITIES.indexOf(value);
    return index < 0 ? 99 : index;
}

/** 一组 WorkItem 的最大优先级（P0 最高）；都没设 → undefined（= 未定级） */
export function maxWorkItemPriority(
    items: readonly { readonly priority?: WorkItemPriority | null }[],
): WorkItemPriority | undefined {
    let best: WorkItemPriority | undefined;
    for (const item of items) {
        const p = item.priority ?? undefined;
        if (p === undefined) continue;
        if (best === undefined || workItemPriorityRank(p) < workItemPriorityRank(best)) best = p;
    }
    return best;
}
