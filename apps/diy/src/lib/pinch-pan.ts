// pinch-pan.ts —— 触控板 pinch 放大（visualViewport.scale > 1）后用滚轮 / 双指滑动平移放大画面。
//
// 2026-12-21 用户报：Chrome 触控板双指捏合放大后，app 卡在放大焦点、拖不动看别处，别的网站
// 都能拖动换焦点看细小文字。
//
// 为什么别的网站行、这里不行：pinch 放大不改布局（只缩 visualViewport）。Chrome 默认只在滚轮
// **没被元素吃掉**时才平移放大视口；我们是全屏应用壳（100vh + 各 pane 自己 overflow:auto），
// 鼠标下几乎总是某个内层滚动容器，滚轮被它吃掉 → 放大视口一动不动。
//
// JS 改不了 visualViewport.offset，所以把平移落在 #root 的 CSS translate 上（视觉上等价于
// 移动放大画面的焦点），并夹在「放大后的可视区只能落在布局视口内」的边界里；scale 回到 1
// 时清掉 transform。
//
// ⚠️ pinch 手势在 Chrome 里本身也以 `ctrlKey: true` 的 wheel 事件到达页面（默认动作负责缩放）
// —— 必须放行，拦截掉会把 pinch 缩放也一起废掉。

export interface ViewportLike {
    scale: number;
    offsetLeft: number;
    offsetTop: number;
    width: number;
    height: number;
}

export interface Pan {
    x: number;
    y: number;
}

/**
 * 把内容平移量夹在合法范围内：放大后的可视区（布局坐标 [offset - pan, offset - pan + 视口宽]）
 * 必须落在布局视口 [0, innerWidth] 内。
 */
export function clampPan(viewport: ViewportLike, pan: Pan, viewWidth: number, viewHeight: number): Pan {
    if (viewport.scale <= 1) return { x: 0, y: 0 };
    const minX = viewport.offsetLeft + viewport.width - viewWidth;
    const maxX = viewport.offsetLeft;
    const minY = viewport.offsetTop + viewport.height - viewHeight;
    const maxY = viewport.offsetTop;
    return {
        x: Math.min(maxX, Math.max(minX, pan.x)),
        y: Math.min(maxY, Math.max(minY, pan.y)),
    };
}

/** 滚轮增量（屏幕 px）→ 新的内容平移量（布局 CSS px = 屏幕 px / scale） */
export function panByWheel(viewport: ViewportLike, pan: Pan, delta: { x: number; y: number }): Pan {
    if (viewport.scale <= 1) return { x: 0, y: 0 };
    return { x: pan.x - delta.x / viewport.scale, y: pan.y - delta.y / viewport.scale };
}

/**
 * 挂上 pinch 放大后的滚轮平移。返回卸载函数（测试用）。
 * 只在 `visualViewport.scale > 1` 时接管 wheel；正常态（scale = 1）什么都不做。
 */
export function installPinchPan(options?: { root?: HTMLElement | null; target?: Window | null }): () => void {
    const win = options?.target === undefined ? (typeof window === 'undefined' ? null : window) : options.target;
    if (win === null) return () => {};
    const root = options?.root === undefined ? win.document.getElementById('root') : options.root;
    const vv = win.visualViewport;
    if (root === null || vv === null || vv === undefined) return () => {};
    const viewport = vv as unknown as ViewportLike;
    let pan: Pan = { x: 0, y: 0 };

    const apply = (): void => {
        pan = clampPan(viewport, pan, win.innerWidth, win.innerHeight);
        root.style.transform = viewport.scale > 1 && (pan.x !== 0 || pan.y !== 0)
            ? `translate3d(${pan.x}px, ${pan.y}px, 0)`
            : '';
    };
    const onWheel = (event: WheelEvent): void => {
        if (viewport.scale <= 1) return;
        // pinch 手势自身（ctrl+wheel）放行给浏览器缩放
        if (event.ctrlKey) return;
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? win.innerHeight : 1;
        pan = panByWheel(viewport, pan, { x: event.deltaX * unit, y: event.deltaY * unit });
        apply();
    };
    const onResize = (): void => {
        if (viewport.scale <= 1) pan = { x: 0, y: 0 };
        apply();
    };
    const onScroll = (): void => apply();

    win.addEventListener('wheel', onWheel, { capture: true, passive: false });
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onScroll);
    return () => {
        win.removeEventListener('wheel', onWheel, { capture: true });
        vv.removeEventListener('resize', onResize);
        vv.removeEventListener('scroll', onScroll);
        root.style.transform = '';
    };
}
