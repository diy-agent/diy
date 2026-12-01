// unitRefNav.ts —— 「点一条需求引用」跳到哪里（2026-12-01）
//
// 为什么用模块级注册表而不是 prop 一路传：
// 引用 chip 出现在**任意一段 markdown** 里（正文 / 工具结果 / 压缩摘要），把 `onOpenUnit`
// 从工作台穿过 Surface → Markdown → 每个 block 是纯粹为渲染细节加的一条竖井；
// 而「点开一条需求」是**宿主才知道的事**（工作台要开 tab，独立页面只能滚动）。
//
// 所以：entity-chat 自己不知道往哪跳，宿主启动时注册一次；没注册就退化成「不导航」（仍可看卡片）。

export type UnitRefOpener = (unitId: string) => void;

let opener: UnitRefOpener | undefined;

/** 宿主注册一次（工作台在启动时调，参数一般是 `api.openView({kind:'unit-detail', …})`） */
export function setUnitRefOpener(fn: UnitRefOpener | undefined): void {
    opener = fn;
}

/** 点一条需求引用：没注册宿主时什么也不做（不要假装能跳） */
export function openUnitRef(unitId: string): void {
    opener?.(unitId);
}
