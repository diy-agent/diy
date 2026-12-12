// index.ts —— entity-runtime 的公开出口（切片阶段，先小后大）

export { runAgent, type RunOptions } from './agent';

// 重试策略（判据 / 预算 / 人话的唯一出处，见该文件头）
export {
    BASE_BACKOFF_MS,
    MAX_BACKOFF_MS,
    MAX_RETRIES,
    backoffMsOf,
    canRetry,
    retryCauseOf,
    retryReasonText,
    stallRetryCauseOf,
    type RetryCause,
    type RetryDecision,
} from './retry-policy';

// 迁移体系（实现全在 @diy-agent/migration；这里转手是为了老调用方不用改 import）
export {
    migrations,
    migrationPlan,
    migrationVersion,
    appliedCount,
    type MigrationPlanItem,
    type MigrationVersion,
    type Migration,
    type MigrationRuntime,
} from '@diy-agent/migration';
export {
    DEFAULT_BUDGET,
    estimateChars,
    estimateTokens,
    retainTokensForTurns,
    simpleCompactor,
    type CompactEvent,
    type CompactionBudget,
    type CompactionInput,
    type CompactionResult,
    type Compactor,
    type TokenUsage,
    type TranscriptEntry,
} from './compaction';
export {
    ASK_DRAFT_PREFIX,
    JOURNAL_KINDS,
    MIGRATION_STEPS,
    PLACEHOLDER_MODEL_KEY,
    openStore,
    type MigrationReporter,
    type MigrationStepEvent,
    type OpenStoreOptions,
    type Draft,
    type EntityLink,
    type EntityRecord,
    type AskRecord,
    type JournalEntry,
    type JournalKind,
    type LinkSets,
    type OpenTurn,
    type ProjectInput,
    type ProjectRecord,
    type Store,
    type TaskInput,
    type TaskRecord,
    UNIT_STATUSES,
    type UnitInput,
    type UnitRecord,
    type UnitStatus,
} from './db';
export {
    SOURCE_QUOTE_MAX_CHARS,
    sourceQuoteOf,
    sourceQuotesOf,
    unitBoard,
    unitTreeLines,
    unitsContextValue,
    unitsContextText,
    withSourceQuotes,
    type SourceQuote,
    type UnitBoard,
    type UnitBoardRow,
    type UnitFacts,
    type UnitHead,
    type UnitsContextText,
    type UnitsContextValue,
} from './units';
export {
    CORE_TYPES,
    LINK_KINDS,
    isCoreType,
    isEntityId,
    isEntityType,
    isLinkKind,
    isPluginType,
    newEntityId,
    splitPluginType,
    type CoreType,
    type LinkKind,
    type PluginTypeParts,
} from './id';
export { adviceOf, endItems, endReasonOf, publishable, type EndFacts, type EndItemContext } from './end-reason';
export {
    botLastTurnOf,
    createCachedTurnLookup,
    createTurnLookup,
    needsHuman,
    outcomeOfFact,
    outcomeText,
    withTurnFact,
    type BotLastTurn,
    type TurnFactSource,
} from './bot-status';
export { Projector, nextId } from './projection';
// 心跳 / 判死（##46）：判据只此一份，看门狗 / 界面 / 单测共用
export {
    ACTIVITY_SOURCE_TEXT,
    ActivityTracker,
    activityOf,
    activitySourceOf,
    forgetActivity,
    judgeStall,
    stallReasonText,
    touchActivity,
    waitedText,
    type ActivitySource,
    type BotActivity,
    type StallInput,
    type StallVerdict,
} from './activity';
export { activeTraceId, withSpan, withTurnSpan, type TurnSpanAttrs } from './tracing';
export { BotActor, type BotActorDeps, type SessionInfo as RoomSessionInfo } from './bot-actor';
export * from './flow';
// 工作流定义落盘（2026-12-06 u164/u165）：一个 spec = 一个目录，一次发布 = 一个版本目录
export {
    latestVersion,
    listSpecDirs,
    listVersions,
    publishSpecVersion,
    readSpecVersion,
    readSpecVersionDetailed,
    renderSpecYaml,
    seedBuiltinSpecs,
    specDir,
    specsRoot,
    specVersionDir,
    writeSpecVersion,
} from './spec-store';
export type { SeedResult, SpecFile } from './spec-store';
export type { RoomStatus } from './types';
export { createRoomContext, dirsOfRoom } from './system-context';
export { buildRoomTools, type RoomJobs, type RoomToolsOptions, type RunCodeHost } from './tools/index';
export { createJobRegistry, jobOwnerOf, parseJobOwner, type JobOwner, type RoomJobsHost } from './jobs';
export { RoomLog, toMessage, type RoomEntry, type RoomEntryInput } from './room-log';
export { describeFindings, verifyDatabase, type VerifyFinding, type VerifyLevel } from './verify-migrations';
export {
    BotSession,
    DEFAULT_COMPACT,
    type CompactOptions,
    type SessionDeps,
    type SessionEvent,
    type SessionStats,
    type Turn,
    type TurnResult,
} from './session';
export {
    DEFAULT_MAX_OUTPUT_TOKENS,
    acceptsImagesOf,
    defaultModelKeyOf,
    effectiveVisionModelKeyOf,
    maxOutputTokensOf,
    modelConfigPath,
    modelHome,
    modelOf,
    modelProviders,
    parseModelKey,
    snapshotAvailable,
    snapshotPath,
    type ModelView,
    type ProviderView,
} from './providers';
export { factsOf, replay, STOP_SCENARIOS, type StopReplay, type StopScenario } from './stop-scenarios';
export type {
    AgentEvent,
    Author,
    Bot,
    BotOutcome,
    BotRow,
    BotState,
    Delivery,
    Room,
    RoomMember,
    RoomEvent,
    MessageKind,
    Item,
} from './types';
export { dayOf, renderTaskDoc, taskDirOf } from './task-dir';
export {
    createOutputStore,
    removeRoomOutputs,
    toolOutputRelPath,
    OUTPUT_OFFLOAD_BYTES,
    TOOL_RESULT_OFFLOAD_CHARS,
} from './output-store';
export type { ToolOutputRef } from '@diy-agent/protocol';
export { offloadExistingToolOutputs, toolOutputOffloadPlan, type OffloadStats } from './offload-existing';
export {
    createMemorySessionJournal,
    createSessionJournal,
    migrateLegacySessionState,
    parseJournal,
    sessionJournalPath,
    verifySessionStorage,
    type JournalRecord,
    type JournalSnapshot,
    type LegacySessionMigration,
    type SessionJournal,
} from './session-journal';
export {
    usageByTurn,
    usageSummary,
    type UsageTurnQuery,
    type UsageTurnRow,
    type UsageBucket,
    type UsageGroup,
    type UsageQuery,
    type UsageSummary,
} from './usage';
// 房间 → 轮次索引（`api.chat.turns` 的真源）：会话/房间域自己的 `turns` 表，不扫 trace
export { clampTurnLimit, DEFAULT_ROOM_TURNS, roomTurns, type RoomTurnRow } from './turns-index';

// ── 工作流 ────────────────────────────────────────────────────────
// 2026-12-06（u158）：旧引擎（`workflow.ts` / `workflow-engine.ts`）已整体删除。
// 那套模型是「run = 定义 + 实例 + step_bots」，与现在的 flow 模型（spec 定义 + 快照 +
// 阶段执行）是两套东西；旧表早在迁移 051 就删了，代码留着只让后来人以为那些概念还在。
//
// 现在工作流的入口只有 flow：见下方 / `server/flow.ts`。

// 观测正文的捕获裁决（u7 / u12）：开关三级优先一处定义，装配层与测试都从这里取
export {
    capturePlanOf,
    contentCapturePlanOf,
    digestRequest as contentDigestOf,
    outputAttributesOf,
    requestAttributesOf,
    type ContentCapturePlan,
    type RequestComposition,
    type RequestDigest,
} from './llm-content';

// 上下文树（按位置分段的 token 估算）：回答「这一轮为什么这么大、是哪一块在涨」
export { contextTreeOf, turnUsageRowsOf, type ContextSegment, type ContextSegmentKind, type ContextTree, type TurnUsageRow } from './context-tree';

// 新建 bot 的出厂值（颜色 / 人格）：出生模板删掉之后，这些常量就是唯一来源
export { defaultBotTraitsOf, type BotTraits } from './bot-defaults';
