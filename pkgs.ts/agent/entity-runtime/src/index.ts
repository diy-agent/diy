// index.ts —— entity-runtime 的公开出口：只导出本包自己实现的东西。
// 别的包的符号（@diy-agent/agent / work / migration / model-runtime / protocol）
// 调用方一律直接从那个包 import（2026-12-15）。
export { DEFAULT_SLOW_DB_MS, createSlowQueryObserver, type DbTracingOptions } from './db-tracing';
// 异步门面（u11）：调用方 await；装配点按配置选 inline / isolated（sync 的 Store 仍留作实现 / 测试）
export { openAsyncStore, type AsyncStore, type AsyncSessionLog, type OpenAsyncStoreOptions } from './async-store';
export {
    JOURNAL_KINDS,
    MIGRATION_STEPS,
    PLACEHOLDER_MODEL_KEY,
    createStore,
    openStore,
    type MigrationReporter,
    type MigrationStepEvent,
    type WorkItemTodo,
    type JournalEntry,
    type JournalKind,
    type ProjectInput,
    type WorkEventRecord,
    type WorkEventInput,
    type ExecutorRecord,
    type WorkerRecord,
    type WorkerAssignInput,
    type WorkerAssignResult,
    type WorkerListFilter,
    type WorkerWriteResult,
    type Store,
    type WorkInput,
    WORKITEM_STATUSES,
    type WorkItemRecord,
    type WorkItemStatus,
} from './db';
export type {
    ApplyNoticesInput,
    ApplyNoticesResult,
    CreateNoticeInput,
    NoticeAckKind,
    NoticeFilter,
    NoticeLevel,
    NoticePresent,
    NoticeRecord,
    NoticeSubjectKind,
    NoticeView,
} from './notices';
export { isCoreType, isEntityId, isEntityType, isPluginType, newEntityId, splitPluginType } from './id';
export {
    botLastTurnOf,
    createCachedTurnLookup,
    createTurnLookup,
    needsHuman,
    outcomeOfFact,
    outcomeText,
    withTurnFact,
} from './bot-status';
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
    type BotActivity,
    type StallVerdict,
} from './activity';
export {
    BotRuntime,
    type BotRuntimeDeps,
    type NextRequestEstimate,
    type NextRequestEstimateOptions,
} from './bot-runtime';

export { createChatContext, dirsOfChat, skillCatalogOf } from './system-context';
// 共享目录 watch 注册表（Work #280）：一个目录只挂一个 fs.watch，多订阅者共享事件源
export {
    clearWatchCache,
    clearWatchRegistry,
    dropWatchCache,
    watchedPaths,
    watchedValue,
    watchPaths,
    type WatchedValueOptions,
    type WatchHandle,
    type WatchPathsOptions,
} from './watch-cache';
export {
    addDocMount,
    DEFAULT_DOC_MOUNT,
    DOC_MOUNTS_FILE,
    docMountInfos,
    docMountsConfigPath,
    docMountsOf,
    docsMountsProvider,
    docsMountsValue,
    docTreeOf,
    readDocMountPaths,
    removeDocMount,
    resolveDocMountPath,
    writeDocMountPaths,
    type DocMeta,
    type DocMount,
    type DocMountInfo,
    type DocTree,
    type DocsMountsValue,
} from './docs-mounts';
export { AskGate } from './ask';
export { toolReminder, type RemindMode } from './workItems-remind';
export { skillLookupOf, type SkillLookup } from './skill-lookup';
export type {
    AdoptImage,
    ArtifactHost,
    BotBrief,
    BotsHost,
    BotPoster,
    ChatJobs,
    ChatToolsOptions,
    CompressHost,
    CompressOutcome,
    MountHost,
    ReadImageOptions,
    RunCodeHost,
    WorkItemHost,
    VisionReadInput,
    VisionReadResult,
} from './tool-host';

// 工具包已切到 @diy-agent/chat-tools（通用工具）+ @diy-agent/work-tools（域工具）（2026-12-20 审计 ①②）：
// 核心**不**依赖它们、也不再 re-export 实现 —— 装配方（apps/diy）从两个包拿 buildChatTools / buildWorkTools，
// 工具宿主契约（通用部分）在 @diy-agent/agent-tools-contracts；域端口与域扩展 ChatToolsOptions 在 ./tool-host。
export { createJobRegistry } from './jobs';
export { verifyDatabase } from './verify-migrations';
export { factsOf, replay, STOP_SCENARIOS, type StopReplay } from './stop-scenarios';
export {
    WORK_BRIEF_EXCERPT_CHARS,
    WORK_BRIEF_FILE,
    WORK_DIR_LISTING_MAX,
    WORK_FILES_DIR,
    WORK_FILE_PREVIEW_MAX_BYTES,
    WORK_NOTES_DIR,
    dayOf,
    readWorkDirFile,
    readWorkDirSnapshot,
    sweepTaskDocs,
    taskDirOf,
    workDirDigest,
    type WorkDirDigest,
    type WorkDirEntry,
    type WorkDirFilePreview,
    type WorkDirSnapshot,
} from './task-dir';
export { offloadExistingToolOutputs, toolOutputOffloadPlan, type OffloadStats } from './offload-existing';
export { usageSummary, type UsageBucket, type UsageGroup } from './usage';
export {
    pruneExecutionContent,
    pruneExecutionContentChunked,
    stripReasoningFromMessage,
    type ExecutionRetentionChunkOptions,
    type ExecutionRetentionChunkedResult,
    type ExecutionRetentionOptions,
    type ExecutionRetentionResult,
} from './execution-retention';
export { readTurnRequests, type TurnRequestRow, type TurnRequestsQuery } from './turn-requests';
export {
    CONTEXT_COMPACTION_COLUMNS,
    aggregateContextCompactions,
    aggregateRequestsByContext,
    COMPACTION_LOOP_THRESHOLD,
    COMPACTION_RECALL_WITHIN_TURNS,
    COMPACTION_LOOP_WINDOW_MS,
    detectCompactionLoop,
    diagnoseCompactions,
    parseContextCompactionRow,
    readCompactionRecallMetrics,
    readContextCompactions,
    segmentRequestsByContext,
    type CompactionDiagnosis,
    type CompactionLoopHit,
    type CompactionRecallQuery,
    type CompactionRecallReport,
    type CompactionRecallRow,
    type CompactionRecallSummary,
    type CompactionLoopOptions,
    type CompactionDiagnosisBot,
    type CompactionDiagnosisCount,
    type ContextCompactionAggregate,
    type ContextCompactionRow,
    type ContextCompactionSummaryUsage,
    type ContextCompactionsQuery,
    type ContextRequestRow,
    type ContextSegment,
    type ContextSegmentCompaction,
} from './context-compactions';
export {
    buildRef,
    describeRef,
    HISTORY_REF_PREFIX,
    HISTORY_SOURCE_ADAPTERS,
    historyGet,
    historyMessages,
    historyOverview,
    historyRawMessages,
    historyRelated,
    historySearch,
    historySessionHistory,
    historyTimeline,
    historyTimelineConfigOf,
    parseRef,
    HISTORY_TIMELINE_DEFAULT_OLDER_USER_TOKENS,
    HISTORY_TIMELINE_DEFAULT_TIMELINE_TOKENS,
    type HistoryAdapterQuery,
    type HistoryAdapterStatus,
    type HistoryBudget,
    type HistoryCoverage,
    type HistoryCursor,
    type HistoryGetInput,
    type HistoryGetResult,
    type HistoryMessageItem,
    type HistoryMessageKind,
    type HistoryMessagesInput,
    type HistoryMessagesResult,
    type HistoryRawMessageRow,
    type HistoryRawMessagesInput,
    type HistoryRawMessagesResult,
    type HistoryOverviewInput,
    type HistoryOverviewItem,
    type HistoryOverviewBudget,
    type HistoryOverviewResult,
    type HistoryRange,
    type HistoryRelatedInput,
    type HistoryRelatedItem,
    type HistoryRelatedResult,
    type HistoryRow,
    type HistoryScope,
    type HistorySearchInput,
    type HistorySearchResult,
    type HistorySourceAdapter,
    type HistorySessionHistoryInput,
    type HistorySessionHistoryItem,
    type HistoryTimelineInput,
    type HistoryTimelineItem,
    type HistoryTimelineKind,
    type HistoryTimelineOlder,
    type HistoryTimelineResult,
    type HistoryTimelineTier,
    type HistorySessionHistoryResult,
    type HistorySource,
    type ParsedRef,
} from './history';
export { extractItemText, extractSessionText, sessionMessageRole, toolOutputPreview } from './history-text';

// 新建 bot 的出厂值（颜色 / 人格）：出生模板删掉之后，这些常量就是唯一来源
export { defaultBotTraitsOf } from './bot-defaults';

// 房间上下文的装配契约（从 context 核心搬出来，见 #18）
export * from './globals-schema';
// 上下文 / 缓存链路的可注入故障（typed；测试与 dev 混沌面板共用）
export * from './context-faults';

// 通用 agent 协议适配（批 18 / u57）：BotRuntime → AgentAdapter
export {
    botAskToAgentAsk,
    botItemToAgentItem,
    createBotRuntimeAgentAdapter,
    createBotRuntimeAgentStore,
    type BotRuntimeAgentAdapterOptions,
} from './agent-adapter';
