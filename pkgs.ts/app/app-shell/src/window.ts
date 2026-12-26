// window.ts —— 窗口寿命 / 显示（纯函数层：只依赖结构接口，不 import electron，单测直跑）。
//
// · 强引用：Electron 主进程里的 BrowserWindow 若没有 JS 强引用会被 GC → 窗口无声消失
//   （启动窗 / activate 重建窗都过 retainWindow，直到 closed 才放）。
// · 显示：统一走 showWhenReady —— ready-to-show 再 show（避免首帧白屏）；
//   个别情况下 ready-to-show 不触发（窗口一直 show:false 看不见）→ did-finish-load 兜底 show。
//   两个监听共用一个幂等的 showIfNeeded（谁先到谁 show，另一个变 no-op）。

export interface CloseEventWindow {
    once(event: 'closed', listener: () => void): unknown;
}

/** 活窗口的强引用集（key 是窗口对象本身；closed 时删） */
const liveWindows = new Set<object>();

/** 持有窗口的强引用直到其 `closed` 事件（幂等）。返回同一个 win 便于链式。 */
export function retainWindow<T extends CloseEventWindow>(win: T): T {
    if (liveWindows.has(win)) return win;
    liveWindows.add(win);
    win.once('closed', () => {
        liveWindows.delete(win);
    });
    return win;
}

/** 当前被强引用的窗口数（诊断 / 单测用） */
export function retainedWindowCount(): number {
    return liveWindows.size;
}

/** 能按「就绪再显示」处理的窗口（BrowserWindow 的结构子集） */
export interface ShowableWindow {
    once(event: 'ready-to-show', listener: () => void): unknown;
    isDestroyed(): boolean;
    isVisible(): boolean;
    show(): void;
    webContents: {
        once(event: 'did-finish-load', listener: () => void): unknown;
    };
}

/**
 * ready-to-show 再 show；did-finish-load 兜底（ready-to-show 没触发时窗口不会一直藏着）。
 * 幂等：已显示 / 已销毁都是 no-op（与消费方自己的 ready-to-show 监听共存，互不覆盖）。
 */
export function showWhenReady(win: ShowableWindow): void {
    const showIfNeeded = (): void => {
        if (win.isDestroyed() || win.isVisible()) return;
        win.show();
    };
    win.once('ready-to-show', showIfNeeded);
    win.webContents.once('did-finish-load', showIfNeeded);
}
