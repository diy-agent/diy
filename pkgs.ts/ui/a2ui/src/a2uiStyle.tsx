// a2uiStyle —— 聊天的两个表面（surface）给 A2UI 块选渲染风格。
//
// `basic` = A2UI 官方 Basic Catalog（lit web components，18 个基础控件）；
// `rich`  = CopilotKit playground 风格的富组件渲染器（A2uiRichView，对比实验用）。
//
// 值来自哪个 surface（`surfaces/registry.tsx` 的第二个 tab `富组件`），
// 由 `A2uiBlock` 读取 —— 同一份会话内容在两面里用不同组件画法，方便并排对比。

import * as React from 'react';

export type A2uiRenderStyle = 'basic' | 'rich';

const Ctx = React.createContext<A2uiRenderStyle>('basic');

export function A2uiStyleProvider({ value, children }: { value: A2uiRenderStyle; children: React.ReactNode }) {
    return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useA2uiRenderStyle(): A2uiRenderStyle {
    return React.useContext(Ctx);
}
