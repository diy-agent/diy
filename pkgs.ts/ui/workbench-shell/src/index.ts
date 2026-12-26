// index.ts — 工作台 UI 壳骨架的公开出口（##531）。
//
// 这里只有「窗口 + 槽位/区域布局 + page/area/view 模型」。**没有任何页面定义、没有地址类型、
// 没有任何业务组件** —— 加一个 app 用它 = 写自己的 page 模板 + view，然后 `<Workbench>` 摆出来。
//
// 依赖白名单：react / lucide-react / @diy-agent/ui-shadcn / motion（手势动画）。
// 禁：entity-chat / chat-core / rpc / dev-core（壳不认识业务，加了就退化成 diy2 的私有件）。

export * from './model';

export { usePageWorkbench, useWb, Workbench } from './AreaHost';
export type { AreaSlot, WbApi } from './AreaHost';

export { combineWindow, useChrome, Window } from './window';
export type { AreaContribution, ButtonContribution, WindowContribution, WindowParts } from './window';

export { ShellFrame } from './frame';

export { applyLaneStyle, restoreLaneStyle, rubber, useSwipeFolds, widthAt } from './swipe';
export {
    DEFAULT_SWIPE_PARAMS,
    getSwipeParams,
    resetSwipeParams,
    setSwipeParam,
    SWIPE_PARAMS_KEY,
    useSwipeParams,
} from './swipeParams';
export type { SwipeParams } from './swipeParams';
export type { LaneGeom, LaneStyleSnapshot, SavedLaneStyle, SwipeFoldLane, UseSwipeFoldsResult } from './swipe';

export { FarGlyph } from './glyphs';

export {
    buildSemanticTree,
    readSemanticSnapshot,
    SemanticTreeHost,
    useSemanticView,
    ViewSemanticScope,
} from './semantic';
export type { SemanticAction, SemanticField, SemanticKind, SemanticNode } from './semantic';
