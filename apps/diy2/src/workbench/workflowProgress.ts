// workflowProgress.ts —— 工作流页「进度」（已完成 / 工作项总数）的**唯一判据**。
//
// 为什么单独一个文件：这个数在三个地方要（区域标题栏的徽标、图 view 的进度一行、
// 画布 Done 栏的计数）。以前每个地方各写一遍 filter，判据一改就只改一处
// （`state === 'completed' && verdict === 'pass'` 这套在两步模板上是错的 ——
//  第一节点 pass 完就成 completed，会把「走完 dev」算成「这个工作项做完了」）。
//
// 判据取 server 已经算好的字段，不自己再推一遍状态（2026-12-03 用户：状态只由 server 管）：
//
//   · **总数** = `snapshot.units.length`（server 已剔掉人裁决丢弃的工作项 ——
//     丢弃的永远到不了 Done，算进分母会让进度永远差最后一格）；
//   · **已完成** = `lane >= steps.length`，即「这一项走进了 Done 虚拟栏」——
//     与 server 的 `passedEveryNode()`（模板每个节点都 completed + pass）是同一件事，
//     画布上的 Done 栏、卡片的「执行中/排队」也用它。
//
// 数据全部来自 `workflow.status` 已有的返回，不新造接口。

/** 只用到 `lane` 一个字段（结构类型，调用方传 `WorkflowStatus` 里的单元即可） */
export interface ProgressUnit {
    /** 所在节点下标；等于 `steps.length` = 已进 Done 虚拟栏 */
    readonly lane: number;
}

export interface Progress {
    /** 已完成（走完全部节点）的工作项数 */
    readonly done: number;
    /** 工作项总数；0 = 这次运行还没有工作项 */
    readonly total: number;
}

export function progressOf(steps: readonly string[], units: readonly ProgressUnit[]): Progress {
    // 没有步骤的模板工作项永远走不完（server 的 `passedEveryNode()` 这时返回 false）；
    // 而 `lane >= 0` 会把每项都算成完成 —— 得先挡掉这种退化情形，否则界面说「3/3 完成」
    // 而 server 一个都没算完。
    const done = steps.length === 0 ? 0 : units.filter((unit) => unit.lane >= steps.length).length;
    return { done, total: units.length };
}

/** 徽标上的写法：`已完成/总数`（形式如 `3/5`）；还没有工作项时只有一个 `0` */
export function progressLabel(progress: Progress): string {
    if (progress.total === 0) return '工作项 0';
    return `工作项 ${String(progress.done)}/${String(progress.total)}`;
}
