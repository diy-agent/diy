// assistantPin.ts —— 页面助手的形态 / 自动收缩偏好。
//
// 批 26（2026-12-24 用户）把三种形态收成两种：
//   · float  —— 悬浮窗：可拖可调、盖在内容上；收起成浮动球；
//   · docked —— 黏合到右侧（原 drawer + dock 合并）：和左侧导航栏同构 ——
//               收缩时也占右侧窄栏（不浮动覆盖任务对话），展开时可占宽。
//
// 另有一份「自动收缩」开关（pin 按钮切）：
//   · 关 = 手动点头像放大/缩小；
//   · 开 = 鼠标离开面板区域就自动收缩（悬浮态 → 浮动球；黏合态 → 窄栏），
//          黏合态鼠标移进窄栏也会自动展开。
//
// 偏好存 localStorage（跨页共享）；用 useSyncExternalStore 订阅，dock 那处渲染在
// WorkbenchApp 的 flex 兄弟里，要和 FloatingAssistant 读同一个值。

import { useSyncExternalStore } from 'react';

export type AssistantPin = 'float' | 'docked';

/** 侧栏（黏合态）收起时的窄栏宽（与左侧导航 rail 同一档 28px；批 26：56 → 28） */
export const ASSISTANT_RAIL_W = 28;

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

/**
 * 展开请求信号：恢复提示清单里点「页面助手」时让助手展开（它不在 chat.list 里，导航到普通对话页打不开）。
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

function load(): AssistantPin {
    try {
        const raw = localStorage.getItem(KEY);
        // 旧值迁移：drawer / dock 合并成 docked
        if (raw === 'docked' || raw === 'float') return raw;
        if (raw === 'drawer' || raw === 'dock') return 'docked';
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

// ── 自动收缩（pin 按钮切）────────────────────────────────────────────────

const AUTO_COLLAPSE_KEY = 'diy2:page-assistant.auto-collapse';

function loadAutoCollapse(): boolean {
    try {
        return localStorage.getItem(AUTO_COLLAPSE_KEY) === '1';
    } catch {
        return false;
    }
}

let currentAutoCollapse = loadAutoCollapse();
const autoListeners = new Set<() => void>();

function subscribeAuto(listener: () => void): () => void {
    autoListeners.add(listener);
    return () => {
        autoListeners.delete(listener);
    };
}

export function setAssistantAutoCollapse(next: boolean): void {
    currentAutoCollapse = next;
    try {
        localStorage.setItem(AUTO_COLLAPSE_KEY, next ? '1' : '0');
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of autoListeners) listener();
}

export function useAssistantAutoCollapse(): boolean {
    return useSyncExternalStore(subscribeAuto, () => currentAutoCollapse, () => currentAutoCollapse);
}

// ── 嵌入右侧时的宽度（docked 展开态；drag 左缘竖条改）────────────────────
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
