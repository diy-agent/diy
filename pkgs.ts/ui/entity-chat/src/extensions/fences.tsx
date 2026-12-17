// extensions/fences.tsx —— 围栏渲染器注册端口（兼容旧 import 路径）。
//
// 2026-12-17 去重：实现搬到 `@diy-agent/agent-ui` 的 fences.tsx，这里只 re-export ——
// entity-chat（diy2 聊天面）与 agent-ui（通用 AgentChat）共用**同一张注册表**：
// 组合根（apps/diy2 的 a2ui-extensions）注册一次，两边都生效（同一模块实例的 Map）。

export {
    clearFenceRenderers,
    getFenceRenderer,
    registerFenceRenderer,
    type FenceAction,
    type FenceRenderer,
    type FenceRendererProps,
} from '@diy-agent/agent-ui';
