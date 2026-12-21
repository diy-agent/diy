// requirementStatus.ts —— 账本状态的**唯一词表与配色**（2026-11-27 用户：「work / goal / requirement
// 的状态是否需要统一？」→ 统一在「进度态」这一层，不是把所有状态揉成一个）。
//
// 2026-12-16 批次为中心：需求三态（bot 标完成 → 人整批验收）：
//
//   | 状态   | 词     | 点             | 什么时候是这样 |
//   |--------|--------|----------------|----------------|
//   | open   | 未开始  | 灰 40%（中）    | 还没做完（bot 还没标完成） |
//   | done   | 已完成  | 前景 70%（最深）| **bot 标注完成**：人看着是一个勾 |
//   | closed | 已验收  | 灰 20%（最淡）  | 人整批验收收口了 |
//
// **三档是「同一块墨的浓淡」，不是三种颜色**（2026-12-11 用户：「你用颜色太多恶劣」）：
// 颜色要留给真正不同的语义（错误 / 危险），状态之间的差别只是「轻重」，用浓淡 + 文字就够。
export type RequirementStatusKey = 'open' | 'done' | 'closed';

export interface RequirementStatusMeta {
    /** 界面上给人看的词（不在别处再写一遍中文） */
    label: string;
    /** 状态点的 className（点在 title 前，宽度恒定） */
    dot: string;
    /** 文字色（详情头部等需要整段染色时用） */
    text: string;
}

/** 落库状态的三档 */
export const REQUIREMENT_STATUS_META: Record<RequirementStatusKey, RequirementStatusMeta> = {
    open: { label: '未开始', dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' },
    done: { label: '已完成', dot: 'bg-foreground/70', text: 'text-foreground' },
    closed: { label: '已验收', dot: 'bg-muted-foreground/20', text: 'text-muted-foreground' },
};

/**
 * 状态 → 词 / 点 / 文字色。
 *
 * 旧词 `doing` / 未知值一律按 open 处理（脏数据不该让界面崩）。
 */
export function requirementStatusMeta(status: string, _focused: boolean): RequirementStatusMeta {
    if (status === 'closed') return REQUIREMENT_STATUS_META.closed;
    if (status === 'done') return REQUIREMENT_STATUS_META.done;
    return REQUIREMENT_STATUS_META.open;
}
