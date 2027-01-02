// @diy-agent/chat-core —— UI 与后端之间的契约与无框架状态（禁止 React / node / UI kit）

export type {
    CacheWasteDay,
    CacheWasteSnapshot,
    ChatClient,
    CompactConfig,
    CompactConfigPatch,
    CompactEventInfo,
    CompactOutcome,
    CompactTriggerSnapshot,
    SessionCacheState,
    SessionInfo,
    SessionStats,
    TokenUsage,
} from './client';
export { botsOf, dirOf, memberIdsOf, answeringBotOf } from './entity';
export {
    completeMention,
    dismissMention,
    filterMentionCandidates,
    mentionCandidatesOf,
    mentionLabelOf,
    mentionLinkOf,
    mentionLinkTokensOf,
    mentionQuery,
    moveActive,
    refLabelOf,
    refQuery,
    refLinkOf,
    refTokensOf,
    isRefType,
    parseWorkItemRefId,
    workItemRefIdOf,
    stripMentionLinks,
    type MentionCandidate,
    type MentionKind,
    type MentionLinkToken,
    type RefToken,
    type RefType,
} from './mention';
export {
    editDistance,
    matchTriggerFields,
    mergeTriggerRanges,
    rankTriggerMatches,
    triggerQueryTokens,
    type TriggerFieldMatch,
    type TriggerFieldRole,
    type TriggerSearchField,
    type TriggerSearchMatch,
} from './trigger-search';
export { MockChatClient, type MockOptions, type MockStep } from './mock';
export { applyEvent, emptyState, fromSnapshot, type ConversationState, type TurnRetryState } from './reduce';
export { jobOf, jobViewOfNotice, stripAnsi, type JobRow, type JobState, type JobView } from './job';
export { factOf, fmtBytes, fmtDuration, parseBashHead, type BashHeadView } from './bash-head';
export {
    ansiPlainText,
    parseAnsi,
    type AnsiColor,
    type AnsiLine,
    type AnsiSpan,
    type AnsiStyle,
} from './ansi';
export { humanizeToolError, type ToolErrorView } from './tool-error';
export {
    awaitingText,
    DELIVERY_QUIET_MS,
    deliveryNoteOf,
    doingText,
    elapsedText,
    idleNowOf,
    progressLineOf,
    WAIT_QUIET_MS,
    waitTextOf,
    type BotProgress,
} from './progress';
export { ConversationStore, type ConversationModel } from './store';
export {
    endFooterOf,
    liveUsageFactsOf,
    moneyText,
    settleCompactFactsOf,
    settleFactsOf,
    tokenText,
    turnSettleOf,
    type EndFooter,
    type TurnSettle,
} from './end-footer';
export { sessionCostOf, type SessionCost } from './cost';
export {
    canManualRetry,
    CONTINUE_TEXT,
    isRetryingAt,
    shouldOfferRetry,
    retryCountdownText,
    retryLineOf,
    retryRemainMsOf,
    retryTextOf,
    retryWindowEndOf,
    RETRY_WINDOW_GRACE_MS,
} from './retry';
export {
    botDisplayName,
    buildTimeline,
    sourceLabelOf,
    type TimelineDelivery,
    type TimelineEntry,
    type TimelinePart,
    type TurnSettlement,
} from './timeline';
export {
    DEFAULT_CAPABILITIES,
    type AnsweredAsk,
    type AskAnswer,
    type AskField,
    type AskOption,
    type AskQuestion,
    type AskQuestionAnswer,
    type AskRequest,
    type AttachmentRef,
    type Author,
    type Bot,
    type Capabilities,
    type Command,
    type CompactCostForecast,
    type CompactEstimate,
    type CompactNotice,
    type Delivery,
    type DeliveryState,
    type ErrorFacts,
    type EventSource,
    type Chat,
    type Item,
    type JobNotice,
    type ProgressStage,
    type Snapshot,
    type StreamEvent,
    type TurnEndReason,
    type TurnRetries,
    type TurnRetry,
    type TurnUsage,
    type ToolOutputRef,
} from './types';
