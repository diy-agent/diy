// unitStatus.ts —— 账本状态的**唯一词表与配色**（2026-11-27 用户：「work / goal / requirement
// 的状态是否需要统一？」→ 统一在「进度态」这一层，不是把所有状态揉成一个）。
//
// 一句话词表（2026-12-09 与任务同构之后只剩两档 + 一个聚焦标记）：
//
//   | 状态      | 词   | 点         | 什么时候是这样 |
//   |-----------|------|------------|----------------|
//   | closed    | 已完成 | 最淡（灰 20%） | 这条工作收口了 |
//   | open（聚焦）| 在做 | 最深（前景 70%） | 它是任务**现在**做的那条（`tasks.focus_unit`） |
//   | open      | 未开始 | 中（灰 40%）  | 还没做的（清单里等着人挑） |
//
// **三档是「同一块墨的浓淡」，不是三种颜色**（2026-12-11 用户：「你用颜色太多恶劣」）：
// 颜色要留给真正不同的语义（错误 / 危险），状态之间的差别只是「轻重」，用浓淡 + 文字就够。
//
// **「在做」不是卡的状态**（2026-12-09 用户裁「卡和任务同构，open/closed」）：一个任务同时只做
// 一件事，写成每张卡各带一个 doing 时，多张卡同时 doing 就说不清谁在做（生产库里实测 2~3 条）。
// 所以聚焦是任务级的**单值指针**，这里只把它渲染成第三档「看着像状态」的深点 —— 数据上它仍
// 是一条 open 的卡。
//
// 为什么要有这个文件：原先目标列表、需求详情各写一遍「未开始 / 在做 / 已完成」和三种颜色，
// 改一处忘一处就出现「同一个 done 在两个地方是两种绿」。
export type UnitStatusKey = 'open' | 'closed';

export interface UnitStatusMeta {
    /** 界面上给人看的词（不在别处再写一遍中文） */
    label: string;
    /** 状态点的 className（点在 title 前，宽度恒定） */
    dot: string;
    /** 文字色（详情头部等需要整段染色时用） */
    text: string;
}

/** 落库状态的两档 */
export const UNIT_STATUS_META: Record<UnitStatusKey, UnitStatusMeta> = {
    open: { label: '未开始', dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' },
    closed: { label: '已完成', dot: 'bg-muted-foreground/20', text: 'text-muted-foreground' },
};

/**
 * 「现在做的那条」的第三档外观：数据上是 open，读起来是「在做」（蓝）。
 *
 * 为什么不并进 `UNIT_STATUS_META`：它不是落库值 —— 并进去会诱使别人拿它去写库
 * （`status = 'doing'` 这个值已经从 schema 里删掉了，写进去只会被拒）。
 */
export const UNIT_FOCUS_META: UnitStatusMeta = {
    label: '在做',
    dot: 'bg-foreground/70',
    text: 'text-foreground',
};

/**
 * 状态 → 词 / 点 / 文字色；`focused` = 它是这个任务现在做的那条。
 *
 * 未知值一律按 open 处理（脏数据不该让界面崩）。
 */
export function unitStatusMeta(status: string, focused = false): UnitStatusMeta {
    if (status === 'closed') return UNIT_STATUS_META.closed;
    return focused ? UNIT_FOCUS_META : UNIT_STATUS_META.open;
}
