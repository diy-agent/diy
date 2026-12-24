// assistantEval.ts —— 页面助手 page.eval 开关（localStorage；默认关）。
//
// 开关只管「这个浏览器页面要不要向服务端自报 eval 能力」：
//   · 开 → usePageBridge 在 poll 的 caps 里报 `eval`，服务端才发得了 page.eval 命令；
//   · 关 → 不报 eval；服务端调 page.eval 时会快速回「开关未开启」，不用等超时。
// 页面内确认弹窗、只给页面助手会话、结果预算与审计仍然保留（开关只是把 opt-in 从
// 实例启动参数挪到界面，随浏览器持久化）。
//
// 与 assistantPin 同款 useSyncExternalStore 订阅：标题栏菜单项 / 头像悬浮辅助图标 /
// usePageBridge 读同一个值。

import { useSyncExternalStore } from 'react';

const KEY = 'diy2:page-assistant.eval';

function load(): boolean {
    try {
        return localStorage.getItem(KEY) === '1';
    } catch {
        return false;
    }
}

let current: boolean = load();
const listeners = new Set<() => void>();

// 跨标签页同步（2026-12-24 生产 review）：localStorage 同源共享，但内存 `current` 只在本页改时
// 通知订阅者 —— 别的 tab 改了开关，这里不跟上就会：poll caps 还报旧值、按钮态还是旧的，
// 服务端看活跃页是谁就可能误判「开关未开启」（或反之还在报 eval）。
if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
        if (event.key !== null && event.key !== KEY) return;
        const next = load();
        if (next === current) return;
        current = next;
        for (const listener of listeners) listener();
    });
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setAssistantEval(next: boolean): void {
    if (next === current) return;
    current = next;
    try {
        localStorage.setItem(KEY, next ? '1' : '0');
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of listeners) listener();
}

export function useAssistantEval(): boolean {
    return useSyncExternalStore(subscribe, () => current, () => current);
}

/** 只给测试用：重置内存里的当前值（localStorage 清空后避免跨用例残留） */
export function _resetAssistantEvalForTest(): void {
    current = load();
    for (const listener of listeners) listener();
}
