// @diy-agent/agent-ui —— agent 轻量化组件的 React api 包（无皮肤）。
//
// 对外：`AgentProvider` + hooks（`useAgent` / `useAgentState` / `useAgentAction`）+ 无皮肤
// `AgentChat`（带槽位）。只依赖 `@diy-agent/agent-client`（传输接口）与 `@diy-agent/agent-protocol`
// （wire 类型）—— 不认识 diy2 域，也不 import node 内置模块 / sqlite / rpc server。
// 皮肤包 `@diy-agent/agent-ui-shadcn`（阶段 4）用槽位铺样式。

export {
    applyAgentEvent,
    applyLocalAskAnswer,
    emptyConversation,
    fromSnapshot,
    stepsOf,
    type ContextUsage,
    type ConversationState,
} from './reducer';
export type {
    AgentAttachmentRef,
    AgentContextState,
    AgentModelOption,
    AgentModelState,
    AgentSkillInfo,
    AgentSkillRef,
    AgentStepInfo,
} from '@diy-agent/agent-protocol';
export {
    AgentProvider,
    useAgentContext,
    type AgentAction,
    type AgentContextValue,
    type AgentProviderProps,
} from './provider';
export { useAgent, useAgentAction, useAgentState, type UseAgentResult } from './hooks';
export { AgentChat, displayItemsWithStreaming, type AgentChatProps, type AgentChatSlots } from './chat';
export {
    buildAgentTimeline,
    processSummaryOf,
    textOfEntry,
    type AgentProcessRun,
    type AgentTimelineBlock,
    type AgentTimelineEntry,
    type AgentTimelineRole,
} from './timeline';
export {
    AgentComposer,
    isSubmitKey,
    useComposer,
    type AgentComposerProps,
    type ComposerOptions,
    type ComposerState,
} from './composer';
export {
    completeMention,
    filterMentionCandidates,
    mentionNamesOf,
    mentionQuery,
    moveActive,
    type AgentMentionCandidate,
} from './mention';
export {
    isImeComposing,
    useEnterSubmit,
    type EnterSubmitHandlers,
    type EnterSubmitOptions,
    type EnterSubmitTarget,
} from './enter';
export {
    clearFenceRenderers,
    getFenceRenderer,
    normalizeFences,
    registerFenceRenderer,
    splitFences,
    type FenceAction,
    type FenceRenderer,
    type FenceRendererProps,
    type TextFenceBlock,
} from './fences';
export { usePageBridge, type PageBridgeOptions, type PageConfirmRequest } from './page-bridge';
export {
    createCapabilityRegistry,
    defineTool,
    type CapabilityAnnotations,
    type CapabilityCallOptions,
    type CapabilityCallResult,
    type CapabilityCallStatus,
    type CapabilityRegistry,
    type PageCapabilityDefinition,
    type PageCapabilitySummary,
} from './page-capabilities';
export {
    accessibleNameOf,
    isDisabled,
    isShown,
    obstructionOf,
    resolvePageTarget,
    roleOf,
    sameWords,
    spokenWords,
    type PageTarget,
    type PageTargetMatch,
    type PageTargetResolution,
    type PageTargetStatus,
    type ResolvePageTargetOptions,
} from './page-target';
export {
    PAGE_ASSISTANT_ROOT_SELECTOR,
    avoidPageAssistantForAction,
    blockedByPageAssistant,
    hidePageAssistantOverlay,
} from './page-assistant-avoid';
export {
    dismissPageGuide,
    findGuideTarget,
    guidePage,
    type PageGuideOptions,
    type PageGuideResult,
    type PageGuideStep,
    type PageGuideStepResult,
} from './page-guide';
export { QUOTE_MAX_CHARS, formatQuotedMessage, normalizeQuoteText } from './quote';
