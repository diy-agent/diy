// 围栏渲染器注册表 —— 宿主（entity-chat）定义的**通用扩展点**（依赖倒置的「端口」）。
//
// Markdown 渲染块级代码块时按语言查这里：有注册渲染器就交给它（A2UI / Mermaid 等都在外面注册），
// 没有就走默认代码块。宿主本身不 import 任何具体渲染实现（@diy-agent/a2ui 不认识这里？不——
// 它只认结构类型；真正的注册由组合根 apps/diy2 做）。
//
// 为什么不放 React context：注册发生在模块初始化（app 入口 import install 模块），
// 早于首帧渲染；用一个进程级 Map 即可，组件重渲染时直接查最新的表。

import type * as React from 'react';

/** UI 组件上的操作事件（按钮等）→ 宿主发回房间一条消息 */
export interface FenceAction {
    name: string;
    context: Record<string, unknown>;
}

/** 一个围栏代码块的渲染器入参 */
export interface FenceRendererProps {
    code: string;
    language: string;
    /** 默认渲染（普通代码块）—— 渲染器不认 / 解析失败时原样退回 */
    fallback: React.ReactNode;
    onAction?: (action: FenceAction) => void;
}

export type FenceRenderer = (props: FenceRendererProps) => React.ReactNode;

const renderers = new Map<string, FenceRenderer>();

/** 注册一个（或几个语言共用的）围栏渲染器；语言名大小写不敏感。 */
export function registerFenceRenderer(languages: string | readonly string[], renderer: FenceRenderer): void {
    const list = typeof languages === 'string' ? [languages] : languages;
    for (const language of list) renderers.set(language.toLowerCase(), renderer);
}

/** 查某个语言的围栏渲染器；没有注册返回 undefined（Markdown 走默认代码块）。 */
export function getFenceRenderer(language: string): FenceRenderer | undefined {
    return renderers.get(language.toLowerCase());
}

/** 测试用：清空注册表（生产路径不调）。 */
export function clearFenceRenderers(): void {
    renderers.clear();
}
