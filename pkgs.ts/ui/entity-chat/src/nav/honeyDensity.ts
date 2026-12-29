// nav/honeyDensity.ts —— bot 导航蜂窝的密度（批 15 / lab 实验；u86 加第三档）。
//
// 三档：
//   · two-line（缺省；旧值 'two-line' 兼容）：「多行简单」—— bot 行 + 下一行的小格蜂窝
//   · one-line（旧值 'one-line' 兼容）        ：「单行」—— 蜂窝挤在 bot 行里
//   · rich                                     ：「多行丰富」—— 大头像式（worker 头像块 + 状态环/角标）
//
// 侧栏标题栏的按钮循环切（localStorage 记住）；订阅用 useSyncExternalStore。
// 旧的 one-line / two-line 值照旧认（升级不丢用户选择），认不出的值回落到缺省 two-line。

import * as React from 'react';

export type HoneyDensity = 'one-line' | 'two-line' | 'rich';

/** 三档的界面名称（标题栏按钮的 tooltip / 测试共用一份） */
export const HONEY_DENSITY_LABEL: Record<HoneyDensity, string> = {
    'one-line': '单行',
    'two-line': '多行简单',
    rich: '多行丰富',
};

/** 循环切换的顺序：单行 → 多行简单 → 多行丰富 → 单行 */
const ORDER: readonly HoneyDensity[] = ['one-line', 'two-line', 'rich'];

export function nextHoneyDensity(current: HoneyDensity): HoneyDensity {
    const index = ORDER.indexOf(current);
    return ORDER[(index + 1) % ORDER.length] ?? 'two-line';
}

const KEY = 'entity-chat:honey-density';

function parse(raw: string | null): HoneyDensity {
    // 旧值 one-line / two-line 都认；认不出的（脏数据 / 未来值）回落缺省 two-line
    if (raw === 'one-line' || raw === 'two-line' || raw === 'rich') return raw;
    return 'two-line';
}

function load(): HoneyDensity {
    try {
        return parse(localStorage.getItem(KEY));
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
    setHoneyDensity(nextHoneyDensity(current));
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
