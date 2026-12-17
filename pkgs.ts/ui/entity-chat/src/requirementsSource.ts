// requirementsSource.ts —— 「目标」视图「源码」开关的共享状态（2026-12-16 用户：源码按钮放到 view 标题栏）。
//
// 为什么单独一个模块 store：按钮在**区域标题栏**（workbench-shell 的 `AreaDef.bar`），
// 面板在**视图体内**（RequirementBoardView）—— 两处相距一层，又都不该各自存一份布尔值。
// 与 `surface.ts` 同一套写法（模块级 subscribe + useSyncExternalStore）。
import * as React from 'react';

let source = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function snapshot(): boolean {
    return source;
}

export function setRequirementsSource(next: boolean): void {
    source = next;
    for (const listener of listeners) listener();
}

export function useRequirementsSource(): [boolean, (next: boolean) => void] {
    const value = React.useSyncExternalStore(subscribe, snapshot, snapshot);
    return [value, setRequirementsSource];
}
