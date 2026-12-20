// requirementLocate —— 「把 UI 定位到某条需求」的跨组件信号（2026-12-12）
//
// 用户 2026-12-12：点正文里的 `#41` **不要改状态**（不调 requirements.focus），只把界面定位到
// 账本里那一条。正文在 Markdown 里、账本在左栏的「目标」视图，两边没有父子关系，
// 所以用一个 DOM 事件传话（与 `setPathRefOpener` 一样是模块级单例，不引 store）。
//
// 接收方（`RequirementBoardView`）负责滚动 + 短暂高亮；没人接时什么也不发生（不报错）。

/** 可定位的目标（与 workbench-shell 的 `LocateTarget` 同构；不 import 它避免包依赖倒挂） */
export type LocateTarget = { kind: 'requirement' | 'task' | 'batch'; id: string };

/**
 * 宿主注入的定位器（2026-12-12 用户：`window` 事件对插件太粗糙）。
 *
 * workbench 启动时注册 `(target) => api.locate(target)`：view 声明 `locate` 就能接，
 * 插件作者只看 ViewDef 的类型，不用翻文档。**没注册时**退回下面的 DOM 事件（兜底，
 * 让 lab / 老宿主不至于点了没反应）。
 */
let locator: ((target: LocateTarget) => boolean) | undefined;

export function setLocator(fn: ((target: LocateTarget) => boolean) | undefined): void {
    locator = fn;
}

export const LOCATE_REQUIREMENT_EVENT = 'diy2:locate-requirement';

/** 请界面把某条需求滚到可见处并闪一下 */
export function locateRequirement(requirementId: string): void {
    if (locator?.({ kind: 'requirement', id: requirementId }) === true) return;
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(LOCATE_REQUIREMENT_EVENT, { detail: requirementId }));
}

/** 订阅定位请求；返回取消订阅 */
export function onLocateRequirement(handler: (requirementId: string) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const listener = (event: Event): void => {
        const detail = (event as CustomEvent<string>).detail;
        if (typeof detail === 'string' && detail !== '') handler(detail);
    };
    window.addEventListener(LOCATE_REQUIREMENT_EVENT, listener);
    return () => window.removeEventListener(LOCATE_REQUIREMENT_EVENT, listener);
}

export const LOCATE_TASK_EVENT = 'diy2:locate-task';
export const LOCATE_BATCH_EVENT = 'diy2:locate-batch';

/** 请侧栏把某个任务号的那一行滚到可见处并闪一下（不改当前页面） */
export function locateTask(number: string): void {
    if (locator?.({ kind: 'task', id: number }) === true) return;
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(LOCATE_TASK_EVENT, { detail: number }));
}

/** 请侧栏把某个批号的那张卡片滚到可见处并闪一下（不改当前页面） */
export function locateBatch(batchId: string): void {
    if (locator?.({ kind: 'batch', id: batchId }) === true) return;
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(LOCATE_BATCH_EVENT, { detail: batchId }));
}

/** 订阅批定位请求；返回取消订阅 */
export function onLocateBatch(handler: (batchId: string) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const listener = (event: Event): void => {
        const detail = (event as CustomEvent<string>).detail;
        if (typeof detail === 'string' && detail !== '') handler(detail);
    };
    window.addEventListener(LOCATE_BATCH_EVENT, listener);
    return () => window.removeEventListener(LOCATE_BATCH_EVENT, listener);
}

/** 订阅任务定位请求；返回取消订阅 */
export function onLocateTask(handler: (number: string) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const listener = (event: Event): void => {
        const detail = (event as CustomEvent<string>).detail;
        if (typeof detail === 'string' && detail !== '') handler(detail);
    };
    window.addEventListener(LOCATE_TASK_EVENT, listener);
    return () => window.removeEventListener(LOCATE_TASK_EVENT, listener);
}
