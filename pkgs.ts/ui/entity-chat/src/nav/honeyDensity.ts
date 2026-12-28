// nav/honeyDensity.ts —— bot 导航蜂窝的密度（批 15 / lab 实验）。
//
// 两档：
//   · two-line（缺省）：bot 行 + 下一行的 6 格蜂窝（两行）
//   · one-line       ：蜂窝挤在 bot 行里（单行）
// 侧栏标题栏的按钮切（localStorage 记住）；订阅用 useSyncExternalStore。

import * as React from 'react';

export type HoneyDensity = 'one-line' | 'two-line';

const KEY = 'entity-chat:honey-density';

function load(): HoneyDensity {
    try {
        return localStorage.getItem(KEY) === 'one-line' ? 'one-line' : 'two-line';
    } catch {
        return 'two-line';
    }
}

let current: HoneyDensity = load();
const listeners = new Set<() => void>();

export function honeyDensity(): HoneyDensity {
    return current;
}

export function setHoneyDensity(next: HoneyDensity): void {
    if (next === current) return;
    current = next;
    try {
        localStorage.setItem(KEY, next);
    } catch {
        /* 存储不可用：本次运行仍然生效 */
    }
    for (const listener of listeners) listener();
}

export function toggleHoneyDensity(): void {
    setHoneyDensity(current === 'one-line' ? 'two-line' : 'one-line');
}

export function useHoneyDensity(): HoneyDensity {
    return React.useSyncExternalStore(
        (callback) => {
            listeners.add(callback);
            return () => listeners.delete(callback);
        },
        () => current,
        () => current,
    );
}
