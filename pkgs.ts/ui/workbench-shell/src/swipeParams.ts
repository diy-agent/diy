// swipeParams.ts —— 横向滑动收栏的手感参数（可实时调，落 localStorage）。
//
// 2026-12-26 用户：这些数值做成调试参数板，从全局助理「⋯」菜单打开自己调。
// 参数表读一个模块级快照：手势代码每次用 `getSwipeParams()` 现取（改了立即生效，不用刷新）；
// 面板用 `useSwipeParams()` 订阅改动；存 `workbench:swipe-params`（只存改过的键）。

import * as React from 'react';

export interface SwipeParams {
    /** 横向判定：|deltaX| > |deltaY| × ratio 才算横向手势 */
    directionRatio: number;
    /** 甩动阈值（px/ms）：≥ 它算快速甩动（带速度投影） */
    flickSpeed: number;
    /** 速度投影时长（ms）：甩动时 target = 当前 + 速度 × 它 */
    projectMs: number;
    /** 快滑的落档等待（ms） */
    settleMs: number;
    /** 慢速阈值（px/ms）：< 它算慢速手势 */
    slowSpeed: number;
    /** 非 macOS 慢速手势的落档等待（ms） */
    settleSlowMs: number;
    /** macOS 慢速手势的兜底超时（ms；正常靠零 delta 手势结束事件落档） */
    macFallbackMs: number;
    /** 吸附弹簧最短时长（ms） */
    springMinMs: number;
    /** 吸附弹簧最长时长（ms） */
    springMaxMs: number;
    /** 吸附弹簧基础时长（ms）：duration = base + 距离 / perPx，夹在 min/max 之间 */
    springBaseMs: number;
    /** 弹簧时长随距离增长的分母（px） */
    springPerPx: number;
    /** 越界橡皮筋的位移上限（px） */
    rubberDim: number;
    /** deltaX 放大倍率（1 = 与手势 1:1） */
    gain: number;
}

export const DEFAULT_SWIPE_PARAMS: SwipeParams = {
    directionRatio: 0.8,
    flickSpeed: 0.45,
    projectMs: 160,
    settleMs: 70,
    slowSpeed: 0.22,
    settleSlowMs: 420,
    macFallbackMs: 4000,
    springMinMs: 100,
    springMaxMs: 200,
    springBaseMs: 60,
    springPerPx: 1800,
    rubberDim: 140,
    gain: 1,
};

export const SWIPE_PARAMS_KEY = 'workbench:swipe-params';

function sanitize(raw: unknown): SwipeParams {
    const next: SwipeParams = { ...DEFAULT_SWIPE_PARAMS };
    if (raw === null || typeof raw !== 'object') return next;
    const obj = raw as Record<string, unknown>;
    for (const key of Object.keys(DEFAULT_SWIPE_PARAMS) as Array<keyof SwipeParams>) {
        const value = obj[key];
        if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
    }
    return next;
}

function load(): SwipeParams {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_SWIPE_PARAMS };
    try {
        const raw = localStorage.getItem(SWIPE_PARAMS_KEY);
        return raw === null ? { ...DEFAULT_SWIPE_PARAMS } : sanitize(JSON.parse(raw));
    } catch {
        return { ...DEFAULT_SWIPE_PARAMS };
    }
}

let current: SwipeParams = load();
const listeners = new Set<() => void>();

function emit(next: SwipeParams): void {
    current = next;
    try {
        if (typeof localStorage !== 'undefined') {
            const patch: Record<string, number> = {};
            for (const key of Object.keys(DEFAULT_SWIPE_PARAMS) as Array<keyof SwipeParams>) {
                if (next[key] !== DEFAULT_SWIPE_PARAMS[key]) patch[key] = next[key];
            }
            if (Object.keys(patch).length === 0) localStorage.removeItem(SWIPE_PARAMS_KEY);
            else localStorage.setItem(SWIPE_PARAMS_KEY, JSON.stringify(patch));
        }
    } catch {
        /* 存储不可用：本次运行仍生效 */
    }
    for (const listener of listeners) listener();
}

/** 当前参数快照（手势代码直接读；改了立即生效） */
export function getSwipeParams(): SwipeParams {
    return current;
}

/** 改一个参数（非法值忽略） */
export function setSwipeParam<K extends keyof SwipeParams>(key: K, value: SwipeParams[K]): void {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    if (current[key] === value) return;
    emit({ ...current, [key]: value });
}

/** 恢复全部缺省值 */
export function resetSwipeParams(): void {
    emit({ ...DEFAULT_SWIPE_PARAMS });
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** 订阅参数（调试面板用） */
export function useSwipeParams(): SwipeParams {
    return React.useSyncExternalStore(subscribe, getSwipeParams, getSwipeParams);
}
