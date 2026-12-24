// assistantPin.ts —— 页面助手的 dock 面板偏好（同左侧导航栏）。
//
// 批 26（2026-12-24 用户）：面板只保留 dock（贴右）一种形态，不再有悬浮窗/任意坐标拖动；
// 与左侧导航栏同构 —— 两种导航态（pin 按钮切）：
//   · pinned（缺省固定）—— 手动展开/折叠；展开时占宽（主区让宽），折叠 = 28px 窄栏；
//   · hover-float（悬浮）—— 窄栏占位，hover 展开浮层覆盖（不挤主区），离开缩回。
// 另保留一颗可拖动 + 记位置的浮动头像球（入口与窄栏头像并存；点它展开 / 再点折叠）。
//
// 偏好存 localStorage（跨页共享）；用 useSyncExternalStore 订阅。

import { useSyncExternalStore } from 'react';

export type AssistantNavMode = 'pinned' | 'hover-float';

/** 侧栏（dock）收起时的窄栏宽（与左侧导航 rail 同一档 28px） */
export const ASSISTANT_RAIL_W = 28;

/** 内置页面助手会话 id（与 apps/diy2/server/app.ts 的 PAGE_ASSISTANT_CHAT_ID 一致） */
export const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';

/**
 * 展开请求信号：恢复提示清单里点「页面助手」时让面板展开（它不在 chat.list 里，导航到普通对话页打不开）。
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

const MODE_KEY = 'diy2:page-assistant.nav-mode';
const OPEN_KEY = 'diy2:page-assistant.open';

function loadMode(): AssistantNavMode {
    try {
        const raw = localStorage.getItem(MODE_KEY);
        if (raw === 'pinned' || raw === 'hover-float') return raw;
        // 旧值迁移：旧 float → hover-float；旧 docked/drawer/dock/自动收缩开 → pinned
        if (raw === 'float') return 'hover-float';
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 'pinned';
}

let currentMode: AssistantNavMode = loadMode();
const modeListeners = new Set<() => void>();

function subscribeMode(listener: () => void): () => void {
    modeListeners.add(listener);
    return () => {
        modeListeners.delete(listener);
    };
}

export function setAssistantNavMode(next: AssistantNavMode): void {
    currentMode = next;
    try {
        localStorage.setItem(MODE_KEY, next);
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of modeListeners) listener();
}

export function useAssistantNavMode(): AssistantNavMode {
    return useSyncExternalStore(subscribeMode, () => currentMode, () => currentMode);
}

export function nextAssistantNavMode(mode: AssistantNavMode): AssistantNavMode {
    return mode === 'pinned' ? 'hover-float' : 'pinned';
}

function loadOpen(): boolean {
    try {
        return localStorage.getItem(OPEN_KEY) === '1';
    } catch {
        return false;
    }
}

let currentOpen: boolean = loadOpen();
const openStateListeners = new Set<() => void>();

function subscribeOpenState(listener: () => void): () => void {
    openStateListeners.add(listener);
    return () => {
        openStateListeners.delete(listener);
    };
}

/** 固定态的面板开合（跨重挂保留；缺省收起成窄栏） */
export function setAssistantPanelOpen(next: boolean): void {
    currentOpen = next;
    try {
        localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of openStateListeners) listener();
}

export function useAssistantPanelOpen(): boolean {
    return useSyncExternalStore(subscribeOpenState, () => currentOpen, () => currentOpen);
}

// ── dock 展开时的宽度（drag 左缘竖条改）──────────────────────────────────
// 缺省 384（w-96）；下限 280、上限 720（别让助手把主区挤没）。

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
