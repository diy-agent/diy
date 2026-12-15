// @diy-agent/a2ui —— 聊天里的 A2UI 渲染层（独立包，不依赖 entity-chat）。
//
// 包内只有两件对外的东西：
//   1. 围栏渲染器（`A2uiJsonFence` / `A2uiExpressFence` / `MermaidFence`）：形状是通用的
//      `FenceProps`（code / language / fallback / onAction），由组合根注册进 entity-chat；
//   2. 富组件风格上下文（`A2uiStyleProvider`）：组合根包在表面外，决定 Basic Catalog
//      还是 CopilotKit 风格富组件渲染（`rich`）。
//
// 依赖方向：entity-chat（宿主）不认识本包；本包不 import entity-chat；apps/diy2 装配。

export { A2uiBlock, parseA2uiMessages } from './A2uiBlock';
export { A2uiExpressBlock } from './A2uiExpressBlock';
export { compileA2uiExpress, type ExpressCompileResult } from './a2uiExpress';
export { A2uiStyleProvider, useA2uiRenderStyle, type A2uiRenderStyle } from './a2uiStyle';
export { A2uiJsonFence, A2uiExpressFence, MermaidFence } from './fences';
export { MermaidBlock } from './MermaidBlock';
export { RichA2uiView } from './A2uiRichView';
export type { FenceAction, FenceProps } from './types';
