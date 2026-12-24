// page-assistant-avoid.ts —— 页面助手浮窗的「自动避让」约定（批 8 / u30）。
//
// 问题：全局页面助手（float / drawer 收起轨道）是 `fixed z-40` 的浮层，会盖住页面元素；
// `obstructionOf` 会认出它并拒执行（「目标被页面助手浮窗挡住 —— 先把浮窗收起 / 拖开再操作」），
// 于是「代理点列表项」被人类自己的助手挡住，效率低还甩锅给人。
//
// 约定：页面侧执行动作 / 指路前，若目标被 `[data-page-assistant-root]` 挡住，就临时让浮窗
// 「隐身」（opacity 0 + pointer-events none），做完恢复。这里只改 DOM 内联样式，不动 React 状态
// （页面助手节点自己就带 `data-page-assistant-root`，折叠头像 / 抽屉 / 浮窗三种形态都覆盖）。

export const PAGE_ASSISTANT_ROOT_SELECTOR = '[data-page-assistant-root]';

const SAMPLE_POINTS: ReadonlyArray<readonly [number, number]> = [
    [0.5, 0.5],
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
];

/** 目标此刻是不是被页面助手自己的浮窗挡住（采样命中落在助手根节点子树里） */
export function blockedByPageAssistant(element: Element): boolean {
    const doc = element.ownerDocument;
    const view = doc.defaultView;
    if (view === null || typeof doc.elementFromPoint !== 'function') return false;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0) || !(view.innerWidth > 0) || !(view.innerHeight > 0)) return false;
    for (const [fx, fy] of SAMPLE_POINTS) {
        const x = rect.left + rect.width * fx;
        const y = rect.top + rect.height * fy;
        if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) continue;
        const hit = doc.elementFromPoint(x, y);
        if (hit === null) continue;
        if (hit === element || element.contains(hit)) return false;
        if (hit.closest(PAGE_ASSISTANT_ROOT_SELECTOR) !== null) return true;
    }
    return false;
}

/** 立刻让页面助手浮窗避让（透明 + 不接指针）；返回恢复函数（幂等；没有浮窗时是 noop） */
export function hidePageAssistantOverlay(): () => void {
    if (typeof document === 'undefined') return () => undefined;
    const roots = Array.from(document.querySelectorAll<HTMLElement>(PAGE_ASSISTANT_ROOT_SELECTOR));
    if (roots.length === 0) return () => undefined;
    const saved = roots.map((el) => ({
        el,
        pointerEvents: el.style.pointerEvents,
        opacity: el.style.opacity,
        transition: el.style.transition,
    }));
    for (const item of saved) {
        item.el.style.transition = 'opacity 60ms linear';
        item.el.style.pointerEvents = 'none';
        item.el.style.opacity = '0';
    }
    let restored = false;
    return () => {
        if (restored) return;
        restored = true;
        for (const item of saved) {
            item.el.style.pointerEvents = item.pointerEvents;
            item.el.style.opacity = item.opacity;
            item.el.style.transition = item.transition;
        }
    };
}

function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                resolve();
            });
        } else {
            setTimeout(resolve, 16);
        }
    });
}

/** 先隐藏浮窗、等两帧让样式生效（elementFromPoint 能跳过它），返回恢复函数 */
export async function avoidPageAssistantForAction(): Promise<() => void> {
    const restore = hidePageAssistantOverlay();
    await nextFrame();
    await nextFrame();
    return restore;
}
