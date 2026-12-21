// @diy-agent/a2ui —— 聊天里的 A2UI 渲染层（独立包，不依赖 entity-chat）。
//
// 对外：围栏渲染器（`A2uiJsonFence` / `A2uiExpressFence` / `MermaidFence`）：形状是通用的
// `FenceProps`（code / language / fallback / onAction），由组合根注册进 entity-chat。
// 渲染风格不再由表面选：Basic Catalog（官方渲染器）之外的组件 / 图表自动走富组件渲染器
// （`RichA2uiView`）。
//
// 依赖方向：entity-chat（宿主）不认识本包；本包不 import entity-chat；apps/diy2 装配。

export { A2uiBlock, parseA2uiMessages } from './A2uiBlock';
export { A2uiExpressBlock } from './A2uiExpressBlock';
export { compileA2uiExpress, type ExpressCompileResult } from './a2uiExpress';
export { A2uiJsonFence, A2uiExpressFence, MermaidFence } from './fences';
export { MermaidBlock } from './MermaidBlock';
export { normalizeMermaid } from './mermaidNormalize';
export {
    installStaleChunkGuard,
    isStaleChunkError,
    reloadForStaleChunk,
    STALE_CHUNK_COOLDOWN_MS,
    STALE_CHUNK_RELOAD_KEY,
    type ChunkReloadStorage,
    type StaleChunkGuardTarget,
    type StaleChunkReloadOptions,
} from './staleChunk';
export { RichA2uiView } from './A2uiRichView';
export type { FenceAction, FenceProps } from './types';
