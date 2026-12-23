// assistantPin.ts —— 页面助手的「pin 形态」偏好（lab 试探版）。
//
// 三种形态：
//   · float  —— 现在的悬浮窗：可拖可调、盖在内容上；
//   · drawer —— 右侧贴边抽屉：满高、盖在内容上（不拖）；
//   · dock   —— 挤占屏幕的侧边栏位置：占布局（flex 兄弟），主区自动让宽。
//
// 偏好存 localStorage（跨页共享）；用 useSyncExternalStore 订阅，dock 那处渲染在
// WorkbenchApp 的 flex 兄弟里，要和 FloatingAssistant 读同一个值。

import { useSyncExternalStore } from 'react';

export type AssistantPin = 'float' | 'drawer' | 'dock';

const KEY = 'diy2:page-assistant.pin';

function load(): AssistantPin {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw === 'float' || raw === 'drawer' || raw === 'dock') return raw;
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 'float';
}

let current: AssistantPin = load();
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
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of listeners) listener();
}

export function useAssistantPin(): AssistantPin {
    return useSyncExternalStore(subscribe, () => current, () => current);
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
