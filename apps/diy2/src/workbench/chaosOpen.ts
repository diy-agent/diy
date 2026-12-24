// chaosOpen.ts —— 「打开故障注入面板」的跨组件信号（批 26 u68）。
//
// 故障注入不再有全局悬浮按钮：入口收进助手标题栏的「⋯」扩展菜单。
// 菜单在 PageAssistant（WorkbenchApp 外层），面板仍挂在页面壳（PageShell / Host）里，
// 两者不在同一 React 子树 —— 沿用 assistantPin 的 openSignal 套路：自增信号 + useSyncExternalStore。

import { useSyncExternalStore } from 'react';

let signal = 0;
const listeners = new Set<() => void>();

export function requestChaosOpen(): void {
    signal += 1;
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function chaosOpenSignalOf(): number {
    return signal;
}

export function useChaosOpenSignal(): number {
    return useSyncExternalStore(subscribe, chaosOpenSignalOf, chaosOpenSignalOf);
}
