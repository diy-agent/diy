// a2ui 包对宿主（entity-chat）暴露的**通用形状** —— 与具体包无关，只描述「围栏代码块 + 一次 UI 操作」。
//
// 宿主的围栏渲染器注册表（entity-chat `extensions/fences.tsx`）用同样的形状，
// 两边只靠结构类型对齐 —— 所以 entity-chat 不需要 import @diy-agent/a2ui，
// apps/diy2 作为组合根把 A2uiJsonFence / A2uiExpressFence / MermaidFence 注册进去。

import type * as React from 'react';

/** UI 组件上的操作事件（按钮点击等）：宿主拿到后发回房间一条消息。 */
export interface FenceAction {
    /** 事件名（A2UI `action.event.name`） */
    name: string;
    /** 解析后的 context 键值（`@path` 绑定已解成值） */
    context: Record<string, unknown>;
}

/** 一个围栏代码块的渲染器 props（语言 / 正文 / 退回渲染 / 操作回调）。 */
export interface FenceProps {
    code: string;
    language: string;
    fallback?: React.ReactNode;
    onAction?: (action: FenceAction) => void;
}
