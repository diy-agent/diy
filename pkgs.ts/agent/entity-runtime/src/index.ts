// index.ts —— entity-runtime 的公开出口（切片阶段，先小后大）

export { runAgent, type RunOptions } from './agent';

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
export { activeTraceId, withSpan, withTurnSpan, type TurnSpanAttrs } from './tracing';
export { RoomActor, type RoomActorDeps, type SessionInfo as RoomSessionInfo } from './room';
export * from './flow';
export type { RoomStatus } from './types';
export { createRoomContext, type WorktreeFact } from './system-context';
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
    defaultModelKeyOf,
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
    BotProfile,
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
export { diffRequests, digestRequest, type RequestRecord, type SegmentDiff } from './request-log';
export {
    usageSummary,
    type UsageBucket,
    type UsageGroup,
    type UsageQuery,
    type UsageSummary,
} from './usage';

// ── 工作流（定义 / 实例 / 步骤即 bot）──────────────────────────────────
// 2026-12-04 简化：拆合去掉，于是 `scopesOf` / `validateStructure` / `leavesOf` /
// `advanceRun` / `nextStepOf` / `previousStepOf` / `parseConclusion` 一并退役。
export {
    buildStepPrompt,
    BUILTIN_TEMPLATE,
    DEFAULT_MAX_ROUNDS,
    ensureStepBots,
    listRuns as listWorkflowRunsFromDb,
    listStepRuns,
    listTemplates as listWorkflowTemplatesFromDb,
    saveStepRun,
    stepRunOf,
    parseSteps,
    runOf as workflowRunOfFromDb,
    saveRun as saveWorkflowRunToDb,
    saveTemplate as saveWorkflowTemplateToDb,
    seedBuiltinTemplate,
    templateOf as workflowTemplateOfFromDb,
} from './workflow';
export type {
    GoalFacts,
    Requirement,
    WorkflowBrief,
    StepRun,
    StepRunStatus,
    WorkItem,
    WorkflowRun,
    WorkflowRunStatus,
    WorkflowStep,
    WorkflowTemplate,
} from './workflow';

// ── 工作流引擎（启动）──────────────────────────────────────────────
export { goalFactsOf, itemsOf, runPosition, startRun } from './workflow-engine';
export type { StartedRun } from './workflow-engine';
