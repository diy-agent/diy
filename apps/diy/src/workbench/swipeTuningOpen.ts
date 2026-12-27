// swipeTuningOpen.ts —— 「打开滑动参数面板」的跨组件信号（批 32 u94）。
//
// 入口在助手标题栏「⋯」菜单（和故障注入同一处）；面板挂在工作台根部。两者不在同一 React
// 子树 —— 沿用 chaosOpen 的 openSignal 套路：自增信号 + useSyncExternalStore。

import { useSyncExternalStore } from 'react';

let signal = 0;
const listeners = new Set<() => void>();

export function requestSwipeTuningOpen(): void {
    signal += 1;
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function swipeTuningOpenSignalOf(): number {
    return signal;
}

export function useSwipeTuningOpenSignal(): number {
    return useSyncExternalStore(subscribe, swipeTuningOpenSignalOf, swipeTuningOpenSignalOf);
}
