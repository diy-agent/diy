// assistantPin.ts —— 页面助手的「pin 形态」偏好。
//
// 三种形态：
//   · float  —— 悬浮窗：可拖可调、盖在内容上；
//   · drawer —— 右侧贴边抽屉：满高、悬停展开、盖在内容上；
//   · dock   —— 挤占屏幕的侧边栏位置：占布局（flex 兄弟），主区自动让宽。
//
// 标题栏只留两颗图标按钮（悬浮：pin + 收起；停靠/抽屉：pin + 抽屉⇄停靠）：
//   · pin 是悬浮 ⇄ 「上次停靠形态」的开关（点击回上次选的 drawer / dock）；
//   · 「上次停靠形态」单独落盘（`diy2:page-assistant.last-dock`，缺省 dock），
//     在抽屉/停靠之间切换时更新。
//
// 偏好存 localStorage（跨页共享）；用 useSyncExternalStore 订阅，dock 那处渲染在
// WorkbenchApp 的 flex 兄弟里，要和 FloatingAssistant 读同一个值。

import { useSyncExternalStore } from 'react';

export type AssistantPin = 'float' | 'drawer' | 'dock';
/** 两种「钉住」形态（pin 记住上次选的是哪一个） */
export type DockedPin = 'drawer' | 'dock';

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

/**
 * 展开请求信号：恢复提示清单里点「页面助手」时让悬浮窗展开（它不在 chat.list 里，导航到普通对话页打不开）。
 * 自增信号而不是布尔：每次点击都能触发一次展开，不依赖之前的开关状态。
 */
let openSignal = 0;
const openListeners = new Set<() => void>();

export function requestOpenAssistant(): void {
    openSignal += 1;
    for (const listener of openListeners) listener();
}

function subscribeOpenSignal(listener: () => void): () => void {
    openListeners.add(listener);
    return () => {
        openListeners.delete(listener);
    };
}

export function assistantOpenSignalOf(): number {
    return openSignal;
}

export function useAssistantOpenSignal(): number {
    return useSyncExternalStore(subscribeOpenSignal, assistantOpenSignalOf, assistantOpenSignalOf);
}

const KEY = 'diy2:page-assistant.pin';
const LAST_DOCK_KEY = 'diy2:page-assistant.last-dock';

function load(): AssistantPin {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw === 'float' || raw === 'drawer' || raw === 'dock') return raw;
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 'float';
}

function loadLastDock(): DockedPin {
    try {
        const raw = localStorage.getItem(LAST_DOCK_KEY);
        if (raw === 'drawer' || raw === 'dock') return raw;
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 'dock';
}

let current: AssistantPin = load();
/** 上次选的钉住形态（当前就钉住时 = 当前；否则从落盘读，缺省 dock） */
let currentLastDock: DockedPin = current === 'float' ? loadLastDock() : current;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setAssistantPin(next: AssistantPin): void {
    current = next;
    try {
        localStorage.setItem(KEY, next);
        if (next !== 'float') localStorage.setItem(LAST_DOCK_KEY, next);
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    if (next !== 'float') currentLastDock = next;
    for (const listener of listeners) listener();
}

export function useAssistantPin(): AssistantPin {
    return useSyncExternalStore(subscribe, () => current, () => current);
}

/** 上次选的钉住形态（drawer / dock）—— pin 从悬浮回切时用 */
export function useAssistantLastDock(): DockedPin {
    return useSyncExternalStore(subscribe, () => currentLastDock, () => currentLastDock);
}

// ── 嵌入右侧时的宽度（drawer / dock 共用一份；drag 左缘竖条改）────────────────────
// 缺省 384（w-96，与悬浮窗同宽）；下限 280、上限 720（别让助手把主区挤没）。

export const ASSISTANT_WIDTH_DEFAULT = 384;
export const ASSISTANT_WIDTH_MIN = 280;
export const ASSISTANT_WIDTH_MAX = 720;
const WIDTH_KEY = 'diy2:page-assistant.width';

function clampWidth(px: number): number {
    if (!Number.isFinite(px)) return ASSISTANT_WIDTH_DEFAULT;
    return Math.min(ASSISTANT_WIDTH_MAX, Math.max(ASSISTANT_WIDTH_MIN, Math.round(px)));
}

function loadWidth(): number {
    try {
        const raw = Number(localStorage.getItem(WIDTH_KEY));
        return raw > 0 ? clampWidth(raw) : ASSISTANT_WIDTH_DEFAULT;
    } catch {
        return ASSISTANT_WIDTH_DEFAULT;
    }
}

let currentWidth = loadWidth();
const widthListeners = new Set<() => void>();

function subscribeWidth(listener: () => void): () => void {
    widthListeners.add(listener);
    return () => {
        widthListeners.delete(listener);
    };
}

/** persist=false：拖拽途中只改内存（每帧写 localStorage 是白费），松手时再落盘 */
export function setAssistantWidth(px: number, persist = true): void {
    currentWidth = clampWidth(px);
    if (persist) {
        try {
            localStorage.setItem(WIDTH_KEY, String(currentWidth));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }
    for (const listener of widthListeners) listener();
}

export function useAssistantWidth(): number {
    return useSyncExternalStore(subscribeWidth, () => currentWidth, () => currentWidth);
}
