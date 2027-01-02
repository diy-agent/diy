// server/app.ts —— diy 的 HTTP/SSE 适配层：**只产出 handler，不 listen**。
//
// 领域逻辑全在 `BotRuntime`（entity-runtime/src/chat.ts）：成员、路由、结论、
// 回合与顺序、会话池、压缩。这里只做四件事：
//   1. 解析请求 / 回 JSON
//   2. 房间订阅（同一房间多个请求共享一条 SSE）
//   3. 把 BotRuntime 的事件转成 SSE
//   4. 进程内的房间与 bot 装配（种子数据）
//
// 为什么不再是「import 即 listen」（##dev-app 构建对齐）：老写法把「监听哪个端口 / 读哪个
// 数据根 / 要不要静态服务」焊死在模块顶层，于是三个入口（bin/cli.mjs、tsx 直跑、vite）各写一份
// 装配逻辑，端口散在 5 处。现在端口 / 数据根 / 变体只从 `./config` 来（唯一真源），
// 监听由调用方做：`server/index.ts`（生产）、`server/dev.ts`（单端口 dev）、`bin/cli.mjs`（开发入口）。

import { type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { cpus, homedir, loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';

import {
    buildOverlapReport,
    buildWorkLedger,
    checkpointRepoWorktrees,
    collectWorkLedgerEvidence,
    collectWorktreeChanges,
    cwdInfoOfChat,
    latestWorktreeOf,
    type CwdInfo,
    type LedgerPr,
} from '@diy-agent/diy-runtime';
import type { DiyAppInfo } from '@diy-agent/diy-runtime';
import { customSkillDirsOf, expandHome, guardLocalRequest, isPathWithinRoots } from '@diy-agent/diy-runtime';
import { readBody, bundledSkillsDir, diyInstalledSkillsDir, installBundledSkills, skillRoots } from '@diy-agent/skills';
import { createRepoFileHandler, type RepoFileHandler } from '@diy-agent/diy-runtime';
import { githubRepoOf } from '@diy-agent/diy-runtime';
import { createStaticHandler, type StaticHandler } from '@diy-agent/diy-runtime';
import { botIdentitiesOf } from '@diy-agent/diy-runtime';
import {
    createPageA11yBridge,
    PAGE_COMMAND_TIMEOUT_MS,
    type PageA11yBridge,
    type PageActInput,
} from '@diy-agent/diy-runtime';
import { createPageTools } from '@diy-agent/diy-runtime';
import { writeCompactSettings } from '@diy-agent/diy-runtime';
import { acceptsImagesOf } from '@diy-agent/model-runtime';
import {
    buildChatTools,
    chatToolsStopWhen,
    DEFAULT_BASH_TIMEOUT_MS,
    DEFAULT_RUN_CODE_TIMEOUT_MS,
} from '@diy-agent/chat-tools';
import { buildWorkTools } from '@diy-agent/work-tools';
import type { RunCodeHost } from '@diy-agent/agent-tools-contracts';
import {
    readFlowCatalog,
    readFlowLoopConfig,
    readFlowSettings,
    readFlowSource,
    readLegacyFlows,
    archiveFlow,
    unarchiveFlow,
    removeWorkSpec,
    resetFlow,
    resetWorkSpec,
    saveFlow,
    saveFlowLoopConfig,
    saveFlowSettings,
    saveWorkSpec,
} from '@diy-agent/diy-runtime';
import { createRpcSocket, RPC_PATH, type RpcStreamInfo } from '@diy-agent/diy-runtime';
import { createChangeBus, createOpRegistry, type EventFilter, type OpOutcome } from './wait-bus';
import { openMcpHub, type McpHub } from './mcp';
import { cacheStateOf } from './cache-state';
import {
    CACHE_TTL_TARGET_FAIL_RATE,
    cacheBucketHitRateAt,
    cacheMissProbAt,
    cacheTtlFor,
    cacheTtlLowerOf,
    cacheTtlSourceOf,
    emptyCacheTtlEstimate,
    readCacheTtlEstimate,
    type CacheTtlEstimate,
} from './cache-ttl';
import {
    CACHE_WASTE_WINDOW_DAYS,
    cacheWasteCutoffOf,
    cacheWasteOf,
    type CacheWasteSnapshot,
} from './cache-waste';
import { workerActivityByWork } from './worker-activity';
import { mountWatchWiring, type WatchWiring } from './watch-wiring';
import { costAnomalyByChat, mountCostNoticeWatch, sumCostAnomaly, type CostNoticeWatch } from './cost-notices';
import { createActivityFeed } from '@diy-agent/activity-feed';
import { AlertLedger, alertForTurnFailure, pendingRestartAskInput } from '@diy-agent/attention';
import { backfillFlowWorkLevel, type FlowBackfillDb } from './flow-backfill';
import type { RecentSpanEntry } from '@diy-agent/diy-observability';
import {
    configureSlowLog,
    recordTimed,
    startLoopLag,
    timed,
    timedAsync,
    type LoopLagMonitor,
} from '@diy-agent/diy-observability';
import { startCpuProfileWatch, type CpuProfileWatch } from '@diy-agent/diy-observability';
import { httpRouteOf, recordHttpRequest, renderPrometheus } from '@diy-agent/diy-observability';
import { inspectTurn } from '@diy-agent/diy-observability';
import { nextRequestPreview } from '@diy-agent/diy-runtime';
import { openDirectoryOf, pickDirectoryOf } from '@diy-agent/diy-runtime';
import { seriesOf, stepOf, turnOf as readTurnOf, turnsOf } from '@diy-agent/diy-observability';
import { footprintOf, healthLine, healthOf, isContainerSpan, type SlowItem } from '@diy-agent/diy-observability';
import { restartStats } from '@diy-agent/diy-observability';
import {
    DEFAULT_FILES,
    DEFAULT_LIMIT,
    DEFAULT_MAX_BYTES as TRACE_DISK_MAX_BYTES,
    recentSpansFromDisk,
} from '@diy-agent/diy-observability';
import { readRawRequest } from '@diy-agent/diy-observability';
import { loadContentConfig, recordRequest as recordContentRequest } from '@diy-agent/diy-storage';
import { readCostAnalysis } from '@diy-agent/diy-observability';
import {
    buildCostOverview,
    buildCostRequestDetail,
    buildCostRequestsPage,
    parseCostViewParams,
    type CostSortSpec,
} from './cost-views';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';
import { DEBUG_LOG_KEEP_DAYS, pruneDebugLogs } from '@diy-agent/diy-runtime';
import {
    createMaintenanceScheduler,
    DEFAULT_BUSY_BUDGET_MS,
    DEFAULT_DEFER_LIMIT,
    DEFAULT_DEFER_MS,
    DEFAULT_KEEP_RUNS,
    type MaintenanceScheduler,
} from '@diy-agent/diy-maintenance';
// 调度器（./maintenance）的 lastRun/recentRuns → health / metrics 读的那张表（2026-12-18）
import { maintenanceStatsFromTasks } from '@diy-agent/diy-maintenance';
import { runContentStoreEvictInWorker, runRetentionSweepInWorker } from '@diy-agent/diy-maintenance';
import { dbHoldersOf, describeDbHolders, probeWriteLock } from '@diy-agent/diy-storage';
import type { Tracing } from '@diy-agent/diy-observability';
import { serveInlineText, serveToolOutput } from '@diy-agent/diy-runtime';
import { createDbQueryRunner } from '@diy-agent/diy-storage';
import { CHAOS_PRESETS, createDevChaos, type DevChaos } from '@diy-agent/diy-maintenance';
import {
    CONTEXT_CHAOS_PRESETS,
    createContextChaos,
    isContextFaultLine,
    type ContextChaos,
} from '@diy-agent/diy-maintenance';
import { recordCounter, recordDuration, wrapHandlers } from '@diy-agent/diy-observability';
import { APP_ID, type DiyConfig } from '@diy-agent/diy-runtime';
import { buildIdentityOf } from '@diy-agent/diy-runtime';
import { openLog } from '@diy-agent/diy-runtime';

import {
    BotRuntime,
    createJobRegistry,
    createCachedTurnLookup,
    JOURNAL_KINDS,
    DEFAULT_SLOW_DB_MS,
    newEntityId,
    openAsyncStore,
    skillCatalogOf,
    watchPaths,
    clearWatchCache,
    type WatchHandle,
    addDocMount,
    docMountInfos,
    removeDocMount,
    defaultBotTraitsOf,
    readWorkDirFile,
    readWorkDirSnapshot,
    taskDirOf,
    workDirDigest,
    type AsyncStore,
    diagnoseCompactions,
} from '@diy-agent/entity-runtime';
import { singleFlight } from './in-flight';
import {
    createTimerManager,
    describeFingerprintChanges,
    readTimersFile,
    roomFingerprintOf,
    writeTimersFile,
    type TimerDbLike,
    type TimerManager,
} from '@diy-agent/diy-runtime';
import {
    DEFAULT_BUDGET,
    DEFAULT_TOOL_HARD_TIMEOUT_MS,
    type ChatEvent,
    type CompactEvent,
} from '@diy-agent/agent';
import { TOOL_RESULT_OFFLOAD_CHARS } from '@diy-agent/agent/output-store';
import {
    defaultModelKeyOf,
    GoUsageMonitor,
    modelProviders,
    modelRatesOf,
    parseModelKey,
    snapshotAvailable,
} from '@diy-agent/model-runtime';
import {
    ARTIFACT_KINDS,
    ASSESS_STAGE,
    createWorkStepSupervisor,
    defaultFlowCatalog,
    resolveApprovalMode,
    flowGateError,
    flowInSpec,
    flowView,
    isStepBlockingWork,
    legacyTypeToFlowMap,
    specOfProject,
    requestIdOf,
    sourceQuotesOf,
    workItemBoard,
    worksContextText,
    withSourceQuotes,
} from '@diy-agent/work';
import type { BotRuntimeDeps, ChatToolsOptions } from '@diy-agent/entity-runtime';
import type { WorkRecord } from '@diy-agent/work/store';
import type { WorkStepRecord } from '@diy-agent/work';
import type { ToolSet } from 'ai';
import {
    ChannelClientBinding,
    ChannelServerBinding,
    _flattenRouter,
    createMemTransportPair,
    createTypedClient,
    type HandlersOf,
} from '@diy-agent/rpc';
import {
    createBlobStore,
    DEFAULT_HASH_LIMIT,
    DEFAULT_MAX_BYTES,
    parseAttachmentRef,
    parseAttachmentRefs,
} from '@diy-agent/attachment';
import { apiHelpOf, defaultCodeRuntime, type ApiHelpItem } from '@diy-agent/code-runtime';
import {
    API_DOMAIN_DESC,
    METHOD_DESC,
    diyApi,
    type DiyActor,
    type DiyCallContext,
    type MessageSource,
} from '@diy-agent/protocol';
import { createCompactUiRpc, normalizeCompactSettings, type CompactSettingsIssue } from '@diy-agent/compaction';
import { MAX_TAIL_BYTES } from '@diy-agent/jobs';
import { uiRpcMountOf, withUiRpcs } from '@diy-agent/rpc';
import type { UiRpcPiece } from '@diy-agent/rpc';
import { DEFAULT_INTERVAL_MS, runtimeSnapshotAge } from '@diy-agent/models-dev-snapshot';
import {
    botPhaseOf,
    mentionLinkTokensOf,
    needsAttentionOutcome,
    parseWorkItemRefId,
    refTokensOf,
    workItemRefIdOf,
    workMentionTokensOf,
} from '@diy-agent/protocol';
import type {
    ActivityFrame,
    ApprovalMode,
    BotOutcome,
    AskAnswer,
    AskRequest,
    Author,
    FlowCatalog,
    FlowEventRecord,
    FlowSettings,
    FlowView,
    Bot,
    BotRow,
    BotPhase,
    ChatMentionRef,
    ChatRef,
    ChatSkillRef,
    Item,
    JobRunRow,
    ModelConfigSnapshot,
    Chat,
} from '@diy-agent/protocol';
import {
    availableProviders,
    listSources,
    readSourceProvider,
    refreshSources,
    removeAccount as dropAccount,
    removeProvider as dropProvider,
    removeSource as dropSource,
    renameAccount as relabelAccount,
    saveAccount as writeAccount,
    saveDefaultModel as writeDefaultModel,
    readVisionModel,
    saveVisionModel as writeVisionModel,
    saveProvider as writeProvider,
    saveSource as writeSource,
    startSourcesRefresh,
} from '@diy-agent/model-catalog';
import { recoverAll, recoverTargets } from '@diy-agent/diy-maintenance';
import { createWorkReviewService, type WorkReviewService } from './work-review';
import { buildWorkerPrompt } from './worker-prompt';
import {
    createFlowLoopSupervisor,
    DEFAULT_FLOW_LOOP_SETTINGS,
    isOpenWorker,
    normalizeFlowLoopSettings,
    type FlowLoopSettings,
    type FlowLoopSupervisor,
} from '@diy-agent/flow-loop';
import {
    buildExecutorActivity,
    createFlowLoopAcceptAction,
    createFlowLoopCloseAction,
    createFlowLoopReader,
    type FlowLoopStorePort,
} from './flow-loop-adapter';

/** 装配层（index / dev）已经装好 provider；这里取句柄。未装时是 noop，不报错。 */
const log = openLog('app');

/**
 * `database is locked` 到底意味着什么（只给 SQLite 的写锁判断，别的一律不管）。
 *
 * 为什么值得单独解释：它的缺省 `busy_timeout` 是 0，所以「另一个进程刚提交」与
 * 「另一个进程一直占着」在客户端看起来一模一样 —— 都是这四个字。
 */
function dbLockHintOf(error: unknown): string | undefined {
    const message = error instanceof Error ? error.message : String(error);
    if (!/database is locked|SQLITE_BUSY/i.test(message)) return undefined;
    return (
        'SQLite 写锁被别的连接占着（另一个 diy 实例 / 命令 / 迁移脚本在写同一份库）；' +
        '若已经等过 5 秒仍失败，说明对方是长事务或卡住的进程 —— 先查 `lsof <home>/diy.db`'
    );
}

/**
 * 新房间 / 新 bot 落库时的模型值：`model.yaml` 的 `defaultModel`，**没配置就存空串**。
 *
 * 曾经这里存的是一个占位 key（`none@none/none`）—— 想靠它把「没配置」变成一次响亮失败。
 * 真跑起来才发现它是**会被写进 sqlite 的**：房间和 bot 的行比配置活得久，于是后补了
 * model.yaml 之后那些行仍然指着占位 key，发不出去、界面上还显示成真的模型名（实测：
 * 「none · none@none」，看着像配好了）。
 *
 * 现在的口径（2026-12-15 模型粘性）：**会话创建那一刻把当时的 defaultModel 抄进 bots 行**，
 * 之后改缺省模型不影响它（老会话的模型不跟着变）。新行时若还没配 defaultModel → 存空串，
 * 等首次配好后由启动时的补写（`backfillBotModels`）补上。
 */
function persistedDefaultModelKey(): string {
    return defaultModelKeyOf() ?? '';
}

/**
 * 老会话（`bots.model_key IS NULL`）一次性补写当前缺省模型（2026-12-15）。
 *
 * 为什么需要：以前空 model_key = 「发送时现算 defaultModel」—— 于是改缺省模型，
 * 全部没显式选过的老会话跟着变。现在改成粘性：会话自己的模型写在自己行上。
 * 升级前建的那些行没有快照，启动时把当时的缺省补进去；之后谁都不再动它们。
 *
 * 幂等：只扫 `model_key IS NULL` 的行——补过一次之后就不再有 NULL 行（除非 defaultModel 本身没配）。
 */
async function backfillBotModels(): Promise<number> {
    const fallback = defaultModelKeyOf() ?? '';
    if (fallback === '') return 0;
    let filled = 0;
    for (const bot of await store.listBots()) {
        if (bot.modelKey !== undefined && bot.modelKey !== '') continue;
        await store.setBotModel(bot.id, fallback);
        filled += 1;
    }
    return filled;
}
/**
 * 配置页的整页快照（`diy.models.config`，也是每个写方法的回包）。
 *
 * 与 `models.list` 分开的理由写在协议里（一个要「现在能选什么」、一个要「目录里还有什么」）。
 * 这里**永不含 key 值** —— 账号只有名字 / 填没填 / 字符数，那是 catalog 读侧的硬边界。
 */
function modelConfigView(): ModelConfigSnapshot {
    const defaultModelKey = defaultModelKeyOf();
    const visionModelKey = readVisionModel(config.modelDir) ?? undefined;
    return {
        home: config.home,
        modelConfigPath: config.modelConfigPath,
        snapshotMissing: !snapshotAvailable(config.modelDir), // sync-io-ok: 用户文件或包内快照，任一在就算有
        ...(defaultModelKey === undefined ? {} : { defaultModelKey }),
        ...(visionModelKey === undefined ? {} : { visionModelKey }),
        sources: listSources(config.modelDir).map((source) => ({
            id: source.id,
            builtin: source.builtin,
            enabled: source.enabled,
            ...(source.url === undefined ? {} : { url: source.url }),
            ...(source.file === undefined ? {} : { file: source.file }),
            state: source.state,
            ...(source.origin === undefined ? {} : { origin: source.origin }),
            providerCount: source.providerCount,
            issues: source.issues.map((issue) => ({
                ...(issue.providerId === undefined ? {} : { providerId: issue.providerId }),
                message: issue.message,
            })),
            providers: source.providers.map((provider) => ({
                providerId: provider.providerId,
                ...(provider.name === undefined ? {} : { name: provider.name }),
                modelCount: provider.modelCount,
                state: provider.state,
                ...(provider.issue === undefined ? {} : { issue: provider.issue }),
            })),
            ...(source.updatedAt === undefined ? {} : { updatedAt: source.updatedAt }),
        })),
        providers: availableProviders(config.modelDir).map((provider) => ({
            id: provider.providerId,
            name: provider.name,
            kind: provider.kind,
            configured: provider.configured,
            ...(provider.source === undefined ? {} : { source: provider.source }),
            ...(provider.api === undefined ? {} : { api: provider.api }),
            ...(provider.npm === undefined ? {} : { npm: provider.npm }),
            envKeys: [...provider.envKeys],
            ...(provider.doc === undefined ? {} : { doc: provider.doc }),
            accounts: provider.accounts.map((account) => ({
                name: account.name,
                configured: account.configured,
                env: account.env,
                ...(account.chars === undefined ? {} : { chars: account.chars }),
            })),
            models: provider.models.map((model) => ({
                id: model.id,
                name: model.name,
                ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
                ...(model.cost === undefined ? {} : { cost: model.cost }),
                ...(model.costSource === undefined ? {} : { costSource: model.costSource }),
                ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
                ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
                enabled: model.enabled,
            })),
        })),
    };
}

/** 写方法的入参口径：宽容取字段，类型不对就让下游（catalog）报错 —— 它才是 YAML 的主人 */
function argsOf(input: unknown): Record<string, unknown> {
    return typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
}

function textArg(args: Record<string, unknown>, field: string): string {
    const value = args[field];
    if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`);
    return value;
}

/** 提问卡草稿：提问早就有了结局（或从时间线上消失）这么久，就不再算"未提交输入" */
const _ASK_DRAFT_TTL = 30 * 60 * 1000;
/** 对话框草稿：synthetic owner 不随房间级联删，超过这么久没人再来就清掉 */
const DIALOG_DRAFT_TTL = 7 * 24 * 60 * 60 * 1000;
const HUMAN: Author = { id: 'human:我', name: '我', color: '#9ca3af', role: 'human' };

/**
 * 调用者身份取用的唯一口径（Work #274 u5）：RPC 请求的 wire 上下文（header）里带 actor，
 * 服务端从这里取真实操作者；没带 header 的（老客户端 / 裸脚本）一律当 `client`（不当人）。
 */
function actorOfCtx(ctx: DiyCallContext): DiyActor {
    return ctx.actor ?? { kind: 'client' };
}

/** 给操作记录 / 公告用的人话标签：人、bot <id>、系统、客户端。 */
function actorLabelOf(actor: DiyActor): string {
    const id = actor.id?.trim() ?? '';
    if (actor.kind === 'human') return id === '' ? '人' : `人「${id}」`;
    if (actor.kind === 'bot') return id === '' ? 'bot' : `bot ${id}`;
    if (actor.kind === 'system') return '系统';
    return id === '' ? '客户端' : `客户端「${id}」`;
}

/** 记录 / 鉴权用的稳定操作者串（bot id / human 名 / system / client）。 */
function actorKeyOf(actor: DiyActor): string {
    return actor.id?.trim() || actor.kind;
}

/** ctx.actor 是 bot 时的 bot id（caller / parent 推导用，Wire #336 u2）；否则 undefined。 */
function botIdOfActor(ctx: DiyCallContext): string | undefined {
    const actor = ctx.actor;
    if (actor?.kind !== 'bot') return undefined;
    const id = actor.id?.trim() ?? '';
    return id === '' ? undefined : id;
}

/**
 * bot 环境里的 `api`：**按 bot 身份封装**。
 *
 * · `page` 调用面（批 5）只给页面助手会话：`allowPage = false` 时 `api.page` 直接是 undefined
 *   （普通房间的 run_code 不该能读 / 操作用户当前页面）；apiHelp 同步过滤（见 botApiHelpOf）。
 *
 * 操作者身份（`actor`）与调用面（`via: 'api'`）不在这里注入 —— 它们在 `codeHostFor` 里作为
 * RPC wire context（header）预装在客户端上（Work #274 u5 / #336 u1）；模型看不到也改不了。
 * `chat.send` 的来源也由服务端从 ctx 派生，这里不再改写入参。
 */
export function botScopedApi(baseApi: unknown, allowPage = false): unknown {
    return new Proxy(baseApi as object, {
        get(target, prop, receiver) {
            if (prop === 'page' && !allowPage) return undefined;
            return Reflect.get(target, prop, receiver);
        },
    });
}

/**
 * bot 看到的 `apiHelp`：`chat.send` 只列 bot 实际能填的 `chatId` / `text`（`attachments` 只给 human 发可带）。
 *
 * 页面助手调用面（批 5）：`page.*` 只给页面助手会话；`page.eval` 的开关在页面助手标题栏 /
 * 头像辅助图标（页面自报 `eval` 能力）；开关关着时页面桥快速报「开关未开启」。
 * 这里仍按 `allowPage` / `allowEval` 过滤，不给非页面助手看一个调不到的域。
 */
export function botApiHelpOf(
    items: readonly ApiHelpItem[],
    opts: { allowPage?: boolean; allowEval?: boolean } = {},
): ApiHelpItem[] {
    const allowPage = opts.allowPage === true;
    const allowEval = opts.allowEval === true;
    return items
        .filter((item) => {
            if (item.path.startsWith('page.') && !allowPage) return false;
            if (allowEval === false && item.path === 'page.eval') return false;
            return true;
        })
        .map((item) => {
            if (item.path !== 'chat.send') return item;
            const params = (item.params ?? []).filter((p) => p.name !== 'attachments');
            const sig =
                params.length === 0
                    ? '{}'
                    : `{ ${params.map((p) => `${p.name}${p.required ? '' : '?'}: ${p.type}`).join(', ')} }`;
            return {
                ...item,
                desc: '发一条消息到 chatId 房间（以你自己这个 bot 的身份发：作者 / 来源由 RPC 上下文自动带上）',
                sig,
                params,
            };
        });
}

/**
 * 批量重试发的那句话。
 *
 * 跟 `endItems` 里给的 advice 同一措辞（「说「继续」接上」）—— 用户看到的建议和真的按下
 * 去发出去的是同一句话，否则「它说让我说继续，我点重试，结果发了别的东西」。
 */
const RETRY_TEXT = '继续';
const _COLORS = ['#7cc4ff', '#f7b267', '#a3e635', '#f472b6', '#c084fc', '#38bdf8'];

/**
 * 装配期状态：原本是模块顶层的 const（import 即装配 → import 即 listen）。
 * 现在由 `createDiyApp(config)` 一次写入 —— 一个进程只装一次（dev 改服务端代码靠重启进程，
 * 不靠热替换），所以模块级 let 足够；把 700 行闭包化只会淹掉真正的改动。
 */
let config: DiyConfig;
let store: AsyncStore;
/** PR 清单缓存（Work #274 u1 台账：gh pr list 按仓库缓存 60s；跨请求复用） */
const ledgerGhCache = new Map<string, { at: number; prs: readonly LedgerPr[] }>();
/**
 * Work 评审 / 回执服务（Work #281：没有 delegation —— 评审就是 Work 的状态）：
 * 组合根装配的进程级一份（createDiyApp 每次重写）。
 */
let workReviewService: WorkReviewService | undefined;
/**
 * flow-loop（上层监督 / 恢复，批 25 / P0-3）：组合根装配的进程级一份（createDiyApp 每次重写）。
 * 默认自动挡开启（非只读 + 自动挡开，bot 代驾）；readonly=true 是主动关闭（只检测记录、不通知不写账）。
 */
let flowLoopSupervisor: FlowLoopSupervisor | undefined;
/** flow-loop 配置（默认自动挡开启：readonly=false + autoAccept=true；落 `<home>/flow/flow-loop.json`） */
let flowLoopSettings: FlowLoopSettings = { ...DEFAULT_FLOW_LOOP_SETTINGS };
/** flow-loop 通知的作者（进房间时间线；监督通知唤醒 bot，自动挡动作结果 quiet 只留痕） */
const FLOW_LOOP_AUTHOR: Author = { id: 'flow-loop', name: 'flow-loop', color: '#a1a1aa', role: 'system' };
/** 系统通知作者（wake 对账等） */
const SYSTEM_AUTHOR: Author = { id: 'system', name: '系统', color: '#a1a1aa', role: 'system' };
/** Work 回执 / 父指令的作者（进房间时间线，quiet 不叫醒） */
const WORK_AUTHOR: Author = { id: 'work', name: 'Work 回执', color: '#a1a1aa', role: 'system' };
/** work_steps 扫描器：扫描间隔（Work #283 试验；不依赖 flow-loop，flow-loop 全局已关） */
/** 定时器唤醒消息的作者（进房间时间线） */
const TIMER_AUTHOR: Author = { id: 'timer', name: '定时器', color: '#a1a1aa', role: 'system' };
/**
 * 定时唤醒（Work #330 u5）：默认走规则探针（查 DB 指纹，无变化不唤醒）；持久化在 `<home>/timers.json`。
 * 进程级一份（createDiyApp 每次重写；close 时停掉全部挂着的定时器）。
 */
let timerManager: TimerManager | undefined;
const WORK_STEPS_SCAN_INTERVAL_MS = 60_000;
let workStepsTimer: ReturnType<typeof setInterval> | undefined;
/**
 * 「需要人注意」的提醒账本（Work #331）：轮次异常结束 / ask 超时升级 / 休眠醒来。
 * 挂在全局活动流（`ActivityFrame.alerts`）上推给每个页面 —— 服务端驱动，页面只是显示器。
 */
let alertLedger = new AlertLedger();
/** 观测巡检装配（Work #338 u5）：agent / work / wake 三个 Watcher + ask 超时升级扫描（见 `./watch-wiring`） */
let watchWiring: WatchWiring | undefined;
/** 花费异常 → 状态箱 channel=cost 扫描（Work #347 u5） */
let costNoticeWatch: CostNoticeWatch | undefined;

/** 记一条提醒并推一次活动帧（同 id 已存在则忽略） */
function pushAlert(input: Parameters<AlertLedger['add']>[0]): void {
    if (alertLedger.add(input) === undefined) return;
    broadcastActivity();
}
/** 动态缓存 TTL 估算（生存分析滚窗；10 分钟刷新一次；运行期同步读快照） */
const CACHE_TTL_REFRESH_INTERVAL_MS = 10 * 60_000;
let cacheTtlEstimate: CacheTtlEstimate = emptyCacheTtlEstimate();
let cacheTtlTimer: ReturnType<typeof setInterval> | undefined;
let cacheTtlRefreshing = false;
function refreshCacheTtlEstimate(): void {
    if (cacheTtlRefreshing) return;
    cacheTtlRefreshing = true;
    void readCacheTtlEstimate(store.db as unknown as Parameters<typeof readCacheTtlEstimate>[0], {
        fallbackMs: config.compact.cacheTtlFallbackMs,
    })
        .then((next) => {
            cacheTtlEstimate = next;
        })
        .catch((error: unknown) => {
            log.warn('[cache-ttl] 动态 TTL 估算失败（沿用上次结果 / 固定兜底）', {}, error);
        })
        .finally(() => {
            cacheTtlRefreshing = false;
        });
}
function startCacheTtlRefresh(): void {
    if (cacheTtlTimer !== undefined) clearInterval(cacheTtlTimer);
    refreshCacheTtlEstimate();
    cacheTtlTimer = setInterval(refreshCacheTtlEstimate, CACHE_TTL_REFRESH_INTERVAL_MS);
    cacheTtlTimer.unref?.();
}

/**
 * 缓存失效多花钱（Work #357 u2）：最近 30 天按天统计（chat 维度）→ 进 `triggers.cacheWaste`。
 * 面板每 4s 刷一次 `chat.sessions` —— 这里 60s 内存缓存（新请求最多晚 1 分钟反映）。
 * 读不到（老库缺列 / 查询失败）⇒ undefined（不影响接口本身）。
 */
const CACHE_WASTE_MEMO_MS = 60_000;
const cacheWasteMemo = new Map<string, { at: number; snap: CacheWasteSnapshot }>();
async function readCacheWasteOf(chatId: string, now = Date.now()): Promise<CacheWasteSnapshot | undefined> {
    const hit = cacheWasteMemo.get(chatId);
    if (hit !== undefined && now - hit.at < CACHE_WASTE_MEMO_MS) return hit.snap;
    try {
        const cutoff = cacheWasteCutoffOf(now, CACHE_WASTE_WINDOW_DAYS);
        const rows = (await store.db
            .prepare(
                'SELECT model_key, input_tokens, cache_read_tokens, cost, at FROM agent_turn_requests ' +
                    'WHERE chat_id = ? AND at >= ? ORDER BY at, id',
            )
            .all(chatId, cutoff)) as Array<Record<string, unknown>>;
        const snap = cacheWasteOf({
            rows: rows.map((row) => ({
                modelKey: typeof row['model_key'] === 'string' ? row['model_key'] : null,
                inputTokens: Number(row['input_tokens'] ?? 0),
                cacheReadTokens: Number(row['cache_read_tokens'] ?? 0),
                cost: Number(row['cost'] ?? 0),
                at: Number(row['at']),
            })),
            ratesOf: (modelKey) => modelRatesOf(modelKey),
            pricing: modelPricing,
            now,
        });
        cacheWasteMemo.set(chatId, { at: now, snap });
        return snap;
    } catch {
        return undefined;
    }
}

/** 把一个会话的 triggers 快照补上 cacheWaste（Work #357 u2；宿主的 30 天按天统计） */
function withCacheWasteOf<T extends { stats: { triggers?: object } }>(
    session: T,
    cacheWaste: CacheWasteSnapshot | undefined,
): T {
    const triggers = session.stats.triggers;
    if (cacheWaste === undefined || triggers === undefined) return session;
    return { ...session, stats: { ...session.stats, triggers: { ...triggers, cacheWaste } } } as T;
}

/**
 * Work 评审「状态类」通知（回执 / 回收留痕）落房间的 quiet 系统条目：
 * 推变化、不打断当前轮（下一轮才 ingress），不占模型轮次。
 *
 * 「指令类」（打回 / 授权合入）不走这里 —— 那些要唤醒 worker 起一轮按指令走
 * （普通 bot → worker 房间消息，见 notifyChild）；quiet 只留给状态通知与降级兜底。
 */
async function notifyWorkQuiet(input: { workId: string; text: string; tag: string }): Promise<void> {
    const roomId = (await workRoomIdOf(input.workId)) ?? input.workId;
    const actor = await chatOf(roomId);
    if (actor === undefined) return;
    await actor.say({
        text: input.text,
        author: WORK_AUTHOR,
        kind: 'system',
        quiet: true,
        quietReason: `Work${input.tag}（只留痕、不打断；下一轮才 ingress）`,
        notify: { kind: 'work', text: input.text },
    });
}
/** 建任务（建房 + 建 bot）的唯一实现由 `bindDiyApi` 里的 `createDomainBot` 注入（避免第二份建房代码） */
let createChildWorkImpl:
    | ((input: {
          type: 'task' | 'project';
          name: string;
          data?: Record<string, unknown>;
      }) => Promise<Omit<Chat, 'data'> & Record<string, unknown>>)
    | undefined;
/**
 * 模型请求最底层 fetch 的装饰器（故障注入；缺省由 devChaos.decorate 提供）。
 *
 * 为什么放模块级：`botOf()` 是模块级函数，房间是**惰性**装配的
 * （第一次跑 turn 才建 session），而这一个值在 `createDiyApp` 一开头就定了 —— 之后建的
 * 房间都能读到。关掉注入后新起的房间拿到的就是原样 fetch。
 */
let decorateFetch: ((next: typeof globalThis.fetch) => typeof globalThis.fetch) | undefined;
/**
 * 原始请求体的落盘目录（u49）。**本地专用，绝不外送** —— 它是「史料」，不是观测。
 * 缺省 undefined = 不记（测试装配不必碰磁盘）。
 */
let rawRequestDir: string | undefined;
/**
 * 故障注入器（模型请求 + 上下文/缓存；2026-12-21 用户：prod 也可用，不再按环境门控）。
 *
 * 与 `decorateFetch` 分开：装饰器进房间装配（稳态），注入器只挂在 RPC 上（运行时可变）。
 * `createDiyApp` 缺省就会建一份（入口传了就用入口那份）；只影响「真发请求」时的注入，
 * 没注入时它恒为「不注入」。见 `./dev-chaos` 文件头。
 */
let devChaos: DevChaos | undefined;
/** 上下文/缓存链路的混沌故障注入（缺省由 `createDiyApp` 建） */
let contextChaos: ContextChaos | undefined;

/**
 * 工作形式 + 工作流目录（`<home>/flow/`，批 24）：启动时读一次，RPC 写后就地换。
 * 上下文（vars.batches）/ 验收闸门 / RPC 回包读的是同一份内存配置，不各自读盘。
 */
let flowsConfig: FlowCatalog = defaultFlowCatalog();
/** 全局审批挡默认（`<home>/flow/settings.json`）：启动读一次，RPC 写后就地换 */
let flowSettings: FlowSettings = { approvalMode: 'auto' };

/**
 * 生效的审批挡（三层，Work #276）：Work 覆写 → project bot 覆写 → 全局 → 默认 auto。
 * 服务端所有验收 / 自动验收读口都用这一条，不各自算。
 */
async function approvalModeOfWork(
    work: { approvalMode?: ApprovalMode | null; projectId?: string } | undefined,
): Promise<ApprovalMode> {
    const projectBot =
        work?.projectId === undefined || work.projectId === ''
            ? null
            : await store.projectApprovalModeOf(work.projectId);
    return resolveApprovalMode({
        work: work?.approvalMode ?? null,
        projectBot,
        global: flowSettings.approvalMode,
    });
}
/**
 * 通用 MCP 客户端（`<home>/mcp.json`）：启动时读配置、后台连 server 拉工具；
 * 没配置时就是一个空 hub（不连任何东西）。工具在 `buildDiyTools` 里并入 ToolSet，
 * 生命周期结束时由 `close()` 统一关闭连接。
 */
let mcpHub: McpHub | undefined;

/** 取 dev 注入器；生产实例上它就是没绑（报一句人话，别让人对着 `undefined.xxx` 猜） */
function devChaosOrThrow(): DevChaos {
    if (devChaos === undefined) {
        throw new Error('故障注入器还没装配（app 尚未创建）');
    }
    return devChaos;
}
let serveStatic: StaticHandler | undefined;
/** 仓库文档（`/repo/docs/testing.md`）：产物里那些**仓库相对路径**要有个能点的 URL */
let serveRepoFile: RepoFileHandler | undefined;
/** `/api/info` 的回包工厂（由 `createDiyApp` 装配：端口要问调用方，模块层答不出） */
let info: () => DiyAppInfo;
/** 事件循环延迟监控（./loop-lag）：`/api/metrics` 读它，close 时停 */
let lagMonitor: LoopLagMonitor | undefined;
/** 卡顿期间的 CPU profile（./profile-watch）：只在有 lag 时落盘，close 时停 */
let cpuProfileWatch: CpuProfileWatch | undefined;
/** 系统维护任务调度器（./maintenance，#136）：/api/health 与 /metrics 读它的 lastRun/recentRuns */
let maintenanceScheduler: MaintenanceScheduler | undefined;
/** 跑在独立子进程里的维护任务（与 createDiyApp 的任务注册同步：两条都用 maintenance-worker） */
const WORKER_MAINTENANCE_JOB_IDS = ['retention-content-sweep', 'content-store-evict'] as const;
/** 目录快照定时刷新（./models-dev）：关服时停 */
let stopSnapshotRefresh: (() => void) | undefined;
// ─── 房间装配 ─────────────────────────────────────────────────────

/** chatId → 聚合根（房间的领域对象） */
let bots = new Map<string, BotRuntime>();
/**
 * 全局页面桥（批 12 / u22）：浏览器里的全局壳 usePageBridge 长轮询领命令、回结果。
 * app 级一份（/api/page/poll|reply）；「页面助手」会话的三个页面工具走它。
 */
let pageBridge: PageA11yBridge = createPageA11yBridge();
/** 内置「页面助手」会话（批 12 / u24）：全局悬浮助手的大脑——落库、有历史、不出现在会话侧栏 */
const PAGE_ASSISTANT_CHAT_ID = 'page-assistant';
const PAGE_ASSISTANT_TYPE = 'assistant';
/**
 * 本 app 的装配时刻：恢复清单（`diy.recovery.list`）与自动续跑（`resume()`）只认**早于它**的账
 * （`store.interruptedByChat`）。
 *
 * 为什么是模块级而不是 `createDiyApp` 的局部量：`resume()` 是模块级函数（要用 `chatOf`）；
 * 一个进程里可能起多个 app（测试），每次装配重写这个值。
 */
let appBootAt = Date.now();
/**
 * 当前运行的 app 构建版本与 commit（createDiyApp 时读一次，见 server/version.ts；
 * 构建版 version 每次构建不同 → 请求账 app_version + 花费分析告警收敛；commit → 显示 / 排障）
 */
let currentAppVersion = '';
let currentBuildCommit = '';
/**
 * 后台作业账本：**进程级一张表**（`bash(background)` 起的 run 与 `job` 工具查的是同一份）。
 * 收口通知按归属串 `<chatId>#<botId>` 回到对应房间 —— 房间不在（已删 / 别的进程起的）就静默。
 */
let jobs: ReturnType<typeof createJobRegistry>;
/**
 * `run_code` 的执行器 + 进程内 RPC client。
 *
 * **模块级**而不是 `createDiyApp` 里的局部量：`botOf` 是模块级函数（被 `bootstrapBots()` 提前调），
 * 房间的工具集是惰性装配的（第一次 turn 才 `toolsFor`），所以这里只要在首个 turn 之前
 * 赋值就够——赋值点在建完 handlers 之后（那时才拿得到 `bindDiyApi`）。
 */
let codeHostFor: ((botId: string, allowPage?: boolean) => RunCodeHost) | undefined;
/**
 * 话题上推的帧：房间领域事件 + 传输层的收尾帧 + 观测的 span。
 *
 * `done` 不属于房间（`ChatEvent` 里剔除它），它是「这条话题到头了」的传输层信号 ——
 * 以前「一条流一个房间」时靠关连接表达，现在连接是共用的，只能靠帧说。
 *
 * `trace` 也不进 `ChatEvent`：那是房间的**领域**事件（消息 / 投递 / 提问），而 span 是观测
 * （外部后端、CLI、内存环都在读）。它只是**借用**这条按房间分好的订阅通道
 * —— 用户 2026-12-09：「那个会话就观测哪个会话的 session 事件」。
 */
type ChatFrame = ChatEvent | { kind: 'done' } | { kind: 'trace'; span: RecentSpanEntry };

/**
 * 一条房间事件的去向。以前它就是「一个 ServerResponse = 一条连接」，于是
 * 「谁在看这个房间」和「谁占着一条连接」是同一件事 —— 多页工作台必然撑爆连接数。
 * 现在它只是个函数：多路复用的那条连接把它写成一帧带话题的 SSE（见 ./stream）。
 */
type Sink = (event: ChatFrame) => void;
let subscribers = new Map<string, Set<Sink>>();

/**
 * 通用等待核（批 4，2026-12-23）：变更总线（wait.watch / chat.wait 共用）与 opId 认领（wait.op）。
 *
 * 进程级一份（与 `subscribers` 同层，`close()` 里 reset）。发布点挂在原有广播上：
 * `broadcast()`（房间事件）/ `broadcastActivity()`（全局活动）/ 作业起停 / 压缩完成 —— 不另起推流。
 */
const changeBus = createChangeBus();
const ops = createOpRegistry();
/** 上一次见到的作业状态（比对出变化的 run → 发 job:<id> 变更） */
let lastJobStates = new Map<string, string>();

/** 作业账本的 onChange 钩子：逐条变状态的 run 发一笔 `job:<id>` 变更 */
function publishJobChanges(): void {
    const next = new Map<string, string>();
    for (const run of jobs.list()) next.set(run.id, run.state);
    for (const [id, state] of next) {
        if (lastJobStates.get(id) !== state) changeBus.publish(`job:${id}`, 'job.state');
    }
    lastJobStates = next;
}

/** 结算一条 op 并唤醒在等它的 wait.op（结果发布走 wait-bus，不用调用方各自记得发） */
function settleOp(opId: string, outcome: OpOutcome): boolean {
    const settled = ops.settle(opId, outcome);
    if (settled) changeBus.publish(`op:${opId}`, `op.${outcome.state}`);
    return settled;
}

/** 按 kind + scope 认领最早一条 pending 的 op（FEFO：事件里没有 opId 时用） */
function settleOpFirst(input: { kind: string; scope: string; outcome: OpOutcome }): string | undefined {
    const record = ops.settleFirst(input);
    if (record === undefined) return undefined;
    changeBus.publish(`op:${record.opId}`, `op.${record.state}`);
    return record.opId;
}

// ─── 通用等待（批 4）：watch / idle / op 的参数归一与判据 ──────────────

const WAIT_DEFAULT_TIMEOUT_MS = 10_000;
const WAIT_MAX_TIMEOUT_MS = 120_000;
const WAIT_DEFAULT_QUIET_MS = 200;

/** 长轮询超时：缺省 10s（明显小于 run_code 30s 预算）· 封顶 120s */
function waitTimeoutOf(value: number | undefined): number {
    return Math.min(Math.max(value ?? WAIT_DEFAULT_TIMEOUT_MS, 0), WAIT_MAX_TIMEOUT_MS);
}

/** `scopes` / `kinds` 过滤 → 变更事件的谓词（`chat:*` 前缀通配；省略 = 全收） */
function waitFilterOf(scopes: readonly string[] | undefined, kinds: readonly string[] | undefined): EventFilter {
    const patterns = (scopes ?? []).filter((scope) => scope !== '');
    const kindSet = kinds !== undefined && kinds.length > 0 ? new Set(kinds) : undefined;
    return (event) => {
        if (kindSet !== undefined && !kindSet.has(event.kind)) return false;
        if (patterns.length === 0) return true;
        return patterns.some((pattern) =>
            pattern === '*'
                ? true
                : pattern.endsWith(':*')
                  ? event.scope.startsWith(pattern.slice(0, -1))
                  : event.scope === pattern,
        );
    };
}

/** idle 的 scope 归一（缺省 global）；不认识的作用域名直接报错，不静默当成 global */
function normalizeWaitScope(scope: string | undefined): string {
    const normalized = scope === undefined || scope === '' ? 'global' : scope;
    if (
        normalized === 'global' ||
        normalized.startsWith('chat:') ||
        normalized.startsWith('work:') ||
        normalized.startsWith('job:')
    ) {
        return normalized;
    }
    throw new Error(`未知 scope：${normalized}（应为 global / chat:<id> / work:<id> / job:<runId>）`, {
        cause: { code: 'wait/unknown-scope' },
    });
}

/** 一个 scope 的变更谓词（chat ↔ work 同一 id 两边都要看：diy 里 Work id 就是房间 id） */
function scopeEventFilterOf(scope: string): EventFilter {
    if (scope === 'global') return (event) => event.scope === 'global';
    if (scope.startsWith('chat:')) {
        const id = scope.slice('chat:'.length);
        return (event) => event.scope === `chat:${id}` || event.scope === `work:${id}`;
    }
    if (scope.startsWith('work:')) {
        const id = scope.slice('work:'.length);
        return (event) => event.scope === `work:${id}` || event.scope === `chat:${id}`;
    }
    return (event) => event.scope === scope;
}

interface ScopeActivity {
    /** 在跑的轮数 */
    running: number;
    /** 排队中的投递数（还没轮到） */
    queued: number;
    /** 在跑的后台作业数 */
    jobs: number;
}

/** 此刻一个 scope 里还有多少活在跑（idle 判据 = 三项全 0） */
async function scopeActivityOf(scope: string): Promise<ScopeActivity> {
    if (scope === 'global') {
        let running = 0;
        for (const actor of bots.values()) running += (await actor.runningBots()).length;
        const queued = Object.values(await store.queuedByChat()).reduce((sum, count) => sum + count, 0);
        const activeJobs = jobs.list().filter((run) => run.state === 'running').length;
        return { running, queued, jobs: activeJobs };
    }
    if (scope.startsWith('job:')) {
        const runId = scope.slice('job:'.length);
        const run = jobs.list().find((item) => item.id === runId);
        return { running: 0, queued: 0, jobs: run?.state === 'running' ? 1 : 0 };
    }
    const chatId = scope.slice(scope.indexOf(':') + 1);
    const actor = bots.get(chatId);
    const running = actor === undefined ? 0 : (await actor.runningBots()).length;
    const queued = (await store.queuedByChat())[chatId] ?? 0;
    return { running, queued, jobs: 0 };
}

/** 该 scope 最近一轮的结算摘要（wait.idle 带结局：怎么结束的 / 用量 / 花费） */
async function lastSettlementOf(scope: string): Promise<Record<string, unknown> | undefined> {
    if (!scope.startsWith('chat:') && !scope.startsWith('work:')) return undefined;
    const chatId = scope.slice(scope.indexOf(':') + 1);
    const actor = bots.get(chatId);
    if (actor === undefined) return undefined;
    const rows = await actor.turnSettlements();
    const last = rows[rows.length - 1]; // turnSettlements 按 turn ASC：末条 = 最近一轮
    if (last === undefined) return undefined;
    return {
        botId: last.botId,
        turnId: last.turnId,
        turn: last.turn,
        endedAt: last.endedAt,
        ...(last.usage === undefined ? {} : { usage: last.usage }),
        ...(last.cost === undefined ? {} : { cost: last.cost }),
        ...(last.reason === undefined ? {} : { reason: last.reason }),
    };
}

/** 等作用域静默：等三项活动全 0 且持续 quietMs；给了 sinceCursor 就先等一笔变化（防竞态） */
async function waitIdleOf(
    input: {
        scope?: string | undefined;
        quietMs?: number | undefined;
        timeoutMs?: number | undefined;
        sinceCursor?: number | undefined;
    },
    signal: AbortSignal,
): Promise<Record<string, unknown>> {
    const scope = normalizeWaitScope(input.scope);
    const quietMs = Math.min(Math.max(input.quietMs ?? WAIT_DEFAULT_QUIET_MS, 0), 10_000);
    const timeoutMs = waitTimeoutOf(input.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const filter = scopeEventFilterOf(scope);

    // 锚点：给了 sinceCursor 就要求先看到该 scope 有变化才判闲（防「刚 send 就 waitIdle」判早了）
    const anchorCursor = input.sinceCursor;
    let anchored = anchorCursor === undefined;
    const anchorSeen = (): boolean => {
        if (anchored || anchorCursor === undefined) return true;
        const after = changeBus.backlog(anchorCursor, filter);
        if (after.cursorExpired || after.events.length > 0) {
            anchored = true;
            return true;
        }
        return false;
    };

    let idleSince: number | null = null;
    for (;;) {
        const counts = await scopeActivityOf(scope);
        const active = counts.running + counts.queued + counts.jobs > 0;
        const now = Date.now();
        if (active) idleSince = null;
        else if (idleSince === null) idleSince = now;
        const quietFor = idleSince === null ? 0 : now - idleSince;
        const anchorOk = anchorSeen();

        if (!active && anchorOk && quietFor >= quietMs) {
            const lastSettlement = await lastSettlementOf(scope);
            return {
                idle: true,
                timedOut: false,
                reason: 'idle',
                scope,
                cursor: changeBus.cursor,
                active: counts,
                ...(lastSettlement === undefined ? {} : { lastSettlement }),
            };
        }

        const remaining = deadline - now;
        if (remaining <= 0 || signal.aborted) {
            return {
                idle: !active && anchorOk,
                timedOut: true,
                reason: signal.aborted ? 'aborted' : 'timeout',
                scope,
                cursor: changeBus.cursor,
                active: counts,
            };
        }

        // 等下一笔 scope 变化（立即醒）；没变化就等到静默窗口到期 / 最迟 250ms 重查一次
        const waitMs = Math.min(remaining, idleSince === null || !anchorOk ? 250 : Math.max(1, quietMs - quietFor));
        await changeBus.watch({
            afterCursor: changeBus.cursor,
            filter,
            timeoutMs: waitMs,
            signal,
        });
    }
}

/** opId 查一次快照：先查内存 op 表，再往回退到作业账本（job 的 runId 直接当 opId） */
function lookupOp(opId: string): Record<string, unknown> | undefined {
    const record = ops.get(opId);
    if (record !== undefined) {
        return {
            opId: record.opId,
            kind: record.kind,
            state: record.state,
            createdAt: record.createdAt,
            ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
            ...(record.result === undefined ? {} : { result: record.result }),
            ...(record.error === undefined ? {} : { error: record.error }),
        };
    }
    const runId = opId.startsWith('job:') ? opId.slice('job:'.length) : opId;
    const run = jobs.list().find((item) => item.id === runId);
    if (run === undefined) return undefined;
    const state =
        run.state === 'running'
            ? 'pending'
            : run.state === 'exited'
              ? 'done'
              : run.state === 'killed'
                ? 'cancelled'
                : 'failed';
    return {
        opId,
        kind: 'job',
        state,
        createdAt: run.startedAt,
        ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
        ...(state === 'pending'
            ? {}
            : {
                  result: {
                      jobId: run.id,
                      jobState: run.state,
                      exitCode: run.exitCode ?? null,
                      ...(run.error === undefined ? {} : { error: run.error }),
                  },
              }),
    };
}

/** 等 op 完成：终态立即返回；pending 就挂到变更核上等（op:<id> / job:<id> 两类变更都叫醒） */
async function waitOpOf(opId: string, timeoutMs: number, signal: AbortSignal): Promise<Record<string, unknown>> {
    const snapshot = lookupOp(opId);
    if (snapshot === undefined) {
        throw new Error(`未知 opId：${opId}（重启前的受理操作已失效 → 直接读一次状态；job 的 runId 也能当 opId）`, {
            cause: { code: 'wait/unknown-op' },
        });
    }
    if (snapshot['state'] !== 'pending') return { ...snapshot, timedOut: false };

    const runId = opId.startsWith('job:') ? opId.slice('job:'.length) : opId;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || signal.aborted) return { ...snapshot, timedOut: true };
        // 先取 cursor 再查状态（顺序不能反）：若在「查状态」与「进入 watch」之间 settle 了，
        // 事件 cursor > 已取到的 cursor → backlog 立刻命中（不会白等到超时）
        const since = changeBus.cursor;
        const next = lookupOp(opId);
        if (next === undefined) return { opId, state: 'pending', timedOut: true };
        if (next['state'] !== 'pending') return { ...next, timedOut: false };
        await changeBus.watch({
            afterCursor: since,
            filter: (event) => event.scope === `op:${opId}` || event.scope === `job:${runId}`,
            timeoutMs: remaining,
            signal,
        });
        // 等了别的作业事件 / 其他 op 事件 / 超时 → 回到循环开头再查一次终态（时间尚有余额就继续等）
        snapshot['state'] = next['state'];
    }
}

/**
 * 维护任务没有完成回调（调度器只回快照）：起一个短轮询盯到它不 running，再结算 op。
 * 200ms 一轮、只盯一条任务 —— 比让调用方自己 sleep 轮询等待强（它能拿到最后的 lastRun 摘要）。
 */
function followMaintenanceOp(workId: string, opId: string): void {
    const startedAt = Date.now();
    const tick = (): void => {
        const row = maintenanceScheduler?.list().find((work) => work.id === workId);
        if (row === undefined || !row.running) {
            const last = row?.lastRun ?? null;
            if (last === null) {
                settleOp(opId, { state: 'done', result: { workId, note: '任务已不在运行（没有运行记录）' } });
                return;
            }
            const state = last.status === 'ok' ? 'done' : last.status === 'cancelled' ? 'cancelled' : 'failed';
            settleOp(opId, {
                state,
                ...(state === 'failed' ? { error: last.summary } : {}),
                result: {
                    workId,
                    status: last.status,
                    summary: last.summary,
                    durationMs: last.durationMs,
                    ...(last.stats === undefined ? {} : { stats: last.stats }),
                },
            });
            return;
        }
        if (Date.now() - startedAt > 30 * 60 * 1000) {
            settleOp(opId, { state: 'failed', error: '维护任务超过 30 分钟仍未结束（op 停止跟踪）' });
            return;
        }
        const timer = setTimeout(tick, 200);
        timer.unref?.();
    };
    const first = setTimeout(tick, 200);
    first.unref?.();
}

function attach(chatId: string, sink: Sink): () => void {
    let set = subscribers.get(chatId);
    if (set === undefined) {
        set = new Set();
        subscribers.set(chatId, set);
    }
    set.add(sink);
    /*
     * 首帧 = **当前进展**（2026-12-13）。
     *
     * `progress` 事件只在事实变化时发（换了一个 await / 心跳翻转 / 跨阈值档），
     * 所以刚打开的页面 / 重连的客户端**拿不到当前值** —— 实测那就会退化成
     * 「本轮跑了 ≥180s 就报疑似卡住」（13 分钟的活轮次一进页面就中招）。
     * 与 `attachActivity` 的「首帧就是当前快照」同一条道理。
     */
    for (const row of bots.get(chatId)?.progressFacts() ?? []) {
        sink({
            kind: 'progress',
            botId: row.botId,
            turnId: row.turnId,
            awaiting: row.fact.awaiting,
            step: row.fact.step,
            ...(row.fact.toolStartedAt === undefined ? {} : { toolStartedAt: row.fact.toolStartedAt }),
            idleMs: row.fact.idleMs,
            alive: row.fact.alive,
            stage: row.stage,
        });
    }
    return () => {
        set?.delete(sink);
        if (set !== undefined && set.size === 0) subscribers.delete(chatId);
    };
}

function broadcast(chatId: string, payload: ChatFrame): void {
    for (const sink of subscribers.get(chatId) ?? []) sink(payload);
    /*
     * 通用等待核也记一笔（除 trace：高频观测 span，会把变更环冲掉，没人拿 watch 等它）。
     * 账本变化同时挂 `work:<id>` 作用域（diy 里 Work id 就是房间 id）—— `wait.watch({scopes:['work:…']})` 等得到。
     */
    if (payload.kind !== 'trace') {
        changeBus.publish(`chat:${chatId}`, payload.kind);
        if (payload.kind === 'ledger.changed') changeBus.publish(`work:${chatId}`, payload.kind);
    }
}

/**
 * 流式 item 合流（2026-12-31，修「页面卡在 delta 事件接收中」）。
 *
 * 模型每吐一个 delta，Projector 就产出一条**整条 item**（data.text 是累计全文）→ broadcast →
 * 客户端每条都重算时间线 + 重渲整页。90 步 / 4.4 万输出 token 的回合 ≈ 上万条事件、
 * O(n²) 字节 + 上万次整页重渲：浏览器主线程被 delta 淹死（页面卡住、点不动），刷新才看到完成。
 *
 * 这里按 (chatId, itemId) 合并 streaming 更新：同一 item 最多每 STREAM_COALESCE_MS 发一次最新版
 * （每条都是整条快照，合并只省中间态、不丢信息）。非 streaming 事件（done/failed item、turn.end、
 * running…）先把缓冲冲干净再发，顺序不乱；终态 item 直接顶掉同 id 的旧 streaming 缓冲。
 */
const STREAM_COALESCE_MS = 100;
const streamPending = new Map<string, Map<string, Extract<ChatFrame, { kind: 'item' }>['item']>>();
const streamFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** 把某个房间攒着的 streaming item 按入队顺序冲出去 */
function flushStreamPending(chatId: string): void {
    const pending = streamPending.get(chatId);
    if (pending === undefined) return;
    streamPending.delete(chatId);
    for (const item of pending.values()) broadcast(chatId, { kind: 'item', item });
}

/** 发一条房间事件（流式 item 合并在这一层；见 STREAM_COALESCE_MS 注释） */
function emitRoomEvent(chatId: string, event: ChatFrame): void {
    if (event.kind === 'item' && event.item.status === 'streaming') {
        let pending = streamPending.get(chatId);
        if (pending === undefined) {
            pending = new Map();
            streamPending.set(chatId, pending);
        }
        pending.set(event.item.id, event.item);
        if (!streamFlushTimers.has(chatId)) {
            const timer = setTimeout(() => {
                streamFlushTimers.delete(chatId);
                flushStreamPending(chatId);
            }, STREAM_COALESCE_MS);
            (timer as { unref?: () => void }).unref?.();
            streamFlushTimers.set(chatId, timer);
        }
        return;
    }
    if (event.kind === 'item') streamPending.get(chatId)?.delete(event.item.id);
    flushStreamPending(chatId);
    broadcast(chatId, event);
}

/**
 * 账本 / 批次变化 → 房间事件 `ledger.changed`（2026-12-20，u39）。
 *
 * 挂在 store 写钩子上（工具 / RPC 都经过它），30ms 合并同一 tick 的多次写 ——
 * 验收一批会写 N 条WorkItem + 1 条批，不合并就是 N 条事件、界面重拉 N 遍。
 */
const ledgerChangedPending = new Set<string>();
let ledgerChangedTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleLedgerChange(workId: string): void {
    if (workId === '') return;
    // flow-loop 事件触发（账本 / 审批变化不产生执行事件）：去抖合并；只读模式下不动作
    flowLoopSupervisor?.trigger({ kind: 'ledger', workId });
    ledgerChangedPending.add(workId);
    if (ledgerChangedTimer !== undefined) return;
    ledgerChangedTimer = setTimeout(() => {
        ledgerChangedTimer = undefined;
        const ids = [...ledgerChangedPending];
        ledgerChangedPending.clear();
        for (const id of ids) broadcast(id, { kind: 'ledger.changed' });
        /*
         * store 写钩子只报 workId（它不知道房间拓扑），而项目页左栏 / 导航蜂窝订阅的是**项目房**。
         * 这里把 Work / 账本变化同步广播到所属项目房 —— 不补这一步，项目页要等 30s 轮询才更新
         * （validator: 写入后 project room 收到 ledger.changed）。
         */
        void (async () => {
            if ((store as AsyncStore | undefined) === undefined) return;
            const projectIds = new Set<string>();
            for (const id of ids) {
                const work = await store.workOf(id).catch(() => undefined);
                if (work !== undefined) projectIds.add(work.projectId);
            }
            for (const projectId of projectIds) {
                if (ids.includes(projectId)) continue;
                broadcast(projectId, { kind: 'ledger.changed' });
            }
        })().catch((error: unknown) => {
            log.warn('广播 ledger.changed 到项目房失败', { ids }, error);
        });
    }, 30);
    (ledgerChangedTimer as { unref?: () => void }).unref?.();
}

/**
 * 执行者（worker）变化 → 项目房事件 `worker.changed`（Work #281，原 lease.changed）。
 *
 * 挂在 worker store 的变更钩子上（assign / release / revoke / 过期懒判 / write —— 心跳不触发），
 * 30ms 合并同一 tick 的多次变；侧栏蜂窝收到即重拉 `works.worker.list`（不再只靠 5s 轮询）。
 * 广播到**项目房**（蜂窝挂在项目行上），不是 Work 房。
 */
const workerChangedPending = new Set<string>();
let workerChangedTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleWorkerChange(workId: string): void {
    if (workId === '') return;
    workerChangedPending.add(workId);
    if (workerChangedTimer !== undefined) return;
    workerChangedTimer = setTimeout(() => {
        workerChangedTimer = undefined;
        const ids = [...workerChangedPending];
        workerChangedPending.clear();
        void (async () => {
            const projectIds = new Set<string>();
            for (const id of ids) {
                const work = await store.workOf(id);
                if (work !== undefined) projectIds.add(work.projectId);
            }
            for (const projectId of projectIds) broadcast(projectId, { kind: 'worker.changed' });
        })().catch((error: unknown) => {
            log.warn('广播 worker.changed 失败', { ids }, error);
        });
    }, 30);
    (workerChangedTimer as { unref?: () => void }).unref?.();
}

// ─── 全局活动（实例级，不属于任何房间）───────────────────────────

/**
 * 这一刻的活动快照：有成员在跑的房间 + 在跑的作业数。
 *
 * 两个真源都是**已经算好的**（`actor.runningBots()` / `jobs.list()`），这里不另算一套 ——
 * 房间流与作业账本各说自己那半，这个函数只负责把它们汇成一条给标题栏的帧。
 */
async function activityFrame(): Promise<ActivityFrame> {
    /*
     * **只报「已经激活」的房间**（2026-12-08 懒建之后）。
     *
     * `chats` 从「全集」退化成「已激活的缓存」：没激活的房间连 actor 都没有，
     * 也就**不可能有 bot 在跑**（在跑的前提是先被激活去跑）。所以这里遍历 `bots.values()`
     * 是正确且廉价的 —— 不要去 `store.listChats()` 再逐个懒建，那等于把懒建又变回全量构造。
     */
    const chats: Array<{ id: string; botIds: string[] }> = [];
    for (const actor of bots.values()) {
        const botIds = await actor.runningBots();
        if (botIds.length > 0) chats.push({ id: actor.spec.id, botIds });
    }
    const alerts = alertLedger.list();
    return {
        kind: 'activity',
        chats,
        jobs: jobs.list().filter((run) => run.state === 'running').length,
        ...(alerts.length === 0 ? {} : { alerts }),
    };
}

/**
 * 全局活动（谁在跑 / 几个作业在跑）的实例级订阅流。
 *
 * 事件广播与新订阅首帧都走同一条串行泵（见 activity-feed）：快照计算是异步的，
 * 不串行会乱序 resolve —— 旧的 running 帧后到盖掉 idle 帧，前端「运行中」就永久卡住（u174）。
 */
const activityFeed = createActivityFeed<ActivityFrame>({
    computeFrame: activityFrame,
    // 全局活动变了（谁在跑 / 作业数）→ 等 global 的 watch / idle 该醒
    onFrame: () => {
        changeBus.publish('global', 'activity');
    },
});

/** 推一次全局活动（内容变了才发；与旧快照的先后由串行泵保证） */
function broadcastActivity(): void {
    activityFeed.broadcast();
}

function attachActivity(sink: (frame: ActivityFrame) => void): () => void {
    // 首帧 = 当前快照：已经有一轮在跑时新开的页面不该等到下一次变化才亮
    return activityFeed.attach(sink);
}

const SKILLS_ROOT = join(homedir(), '.agents');
/**
 * 某个 cwd 的 custom 技能目录（rank 300）：app 自带 `<appRoot>/skills`（存在才有）+
 * 项目 `diy.yaml` 的 `skills.customDirs`。
 *
 * 宿主 skills.list / watch、catalog、上下文 skills 节、`skill` 工具、挂载层全走这一份。
 */
function customSkillDirsForCwd(cwd: string): string[] {
    // 单测直接调 parseSkillCommand 等纯函数时 app 还没创建（config 为 undefined）：只用 diy.yaml 配置
    const appSkillsDir = config === undefined ? undefined : join(config.appRoot, 'skills');
    const dirs = customSkillDirsOf(cwd, appSkillsDir);
    // Work #325 u2：内置 skill 自动安装到 `<diyhome>/.agents/skills/`，它自动作为 custom 技能目录被扫到
    // （排最后：diy.yaml 里用户自己配的 customDirs 先胜；同目录已存在时 catalog 会去重）
    if (config !== undefined) {
        const installed = diyInstalledSkillsDir(config.home);
        if (!dirs.includes(installed)) dirs.push(installed);
    }
    return dirs;
}

/**
 * 技能目录 watch（u79）：新建 / 改名 / 删 / 改 SKILL.md → 失效共享 catalog +
 * 往用这份清单的房间广播 `skills.changed`（UI 收到重拉 `skills.list`，无需刷新页面）。
 *
 * 为什么挂在宿主：@diy-agent/skills 的 catalog 只做纯 IO + 缓存（catalog.ts 注释：
 * watch 依赖宿主生命周期）；bundled 随包发布只读，不 watch。
 *
 * Work #280：订阅走 entity-runtime 的共享 watch 注册表（`watchPaths`）——
 * 与上下文树的 `skills` provider 监听同一批目录时只挂一个 `fs.watch`，不再各建一套。
 * 目录不存在时跳过：项目层 `.agents/skills` 可能晚建，catalog 的 30s 兜底会补上。
 */
const skillWatchChats = new Map<string, Map<string, string>>();
const skillWatchHandles = new Map<string, WatchHandle>();
const skillsChangedPending = new Set<string>();
let skillsChangedTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleSkillsChanged(chatId: string, cwd: string): void {
    skillCatalogOf(cwd, SKILLS_ROOT, customSkillDirsForCwd(cwd)).invalidate();
    skillsChangedPending.add(chatId);
    if (skillsChangedTimer !== undefined) return;
    skillsChangedTimer = setTimeout(() => {
        skillsChangedTimer = undefined;
        const ids = [...skillsChangedPending];
        skillsChangedPending.clear();
        for (const id of ids) broadcast(id, { kind: 'skills.changed' });
    }, 50);
    skillsChangedTimer.unref?.();
}

function watchSkillsForChat(chatId: string, cwd: string): void {
    const customDirs = customSkillDirsForCwd(cwd);
    for (const root of skillRoots({
        cwd,
        globalRoot: SKILLS_ROOT,
        ...(customDirs.length === 0 ? {} : { customDirs }),
    })) {
        if (root.source === 'bundled') continue;
        const dir = root.dir;
        let chats = skillWatchChats.get(dir);
        if (chats === undefined) {
            const nextChats = new Map<string, string>();
            const handle = watchPaths(
                [dir],
                () => {
                    for (const [id, chatCwd] of nextChats) scheduleSkillsChanged(id, chatCwd);
                },
                { recursive: true },
            );
            if (!handle.watching) continue;
            skillWatchChats.set(dir, nextChats);
            skillWatchHandles.set(dir, handle);
            chats = nextChats;
        }
        chats.set(chatId, cwd);
    }
}

/** 关 app 时退订全部技能目录 watch + 清掉 provider 的 watch 缓存（同进程测试会重开 app） */
function closeSkillWatchers(): void {
    if (skillsChangedTimer !== undefined) {
        clearTimeout(skillsChangedTimer);
        skillsChangedTimer = undefined;
    }
    skillsChangedPending.clear();
    for (const handle of skillWatchHandles.values()) handle.close();
    skillWatchHandles.clear();
    skillWatchChats.clear();
    clearWatchCache();
}

/**
 * 技能清单（2026-12-12）：按 cwd 持有一个 catalog。
 *
 * 为什么要缓存：输入框每开一次 `+` 菜单 / 打一下 `/skill` 就会问一次，而技能目录可能
 * 挂在网络盘或大仓库上 —— 每次重扫等于把扫盘压到交互延迟上。新鲜度靠 catalog 的 30s
 * 定时兜底（装完新技能最迟半分钟出现在补全里，人反正在看）。
 */
function skillsOfCwd(
    cwd: string,
    opts: { all?: boolean } = {},
): {
    rows: Array<{ name: string; desc: string; source: string; path: string; userInvocable: boolean }>;
} {
    // 与上下文 `vars.skills`、`skill` 工具**共用一份 catalog**（#25）：两套缓存会出现
    // 「菜单里有、模型索引里没有」的窗口 —— 装完技能一边刷新、另一边还是旧的。
    const items = skillCatalogOf(cwd, SKILLS_ROOT, customSkillDirsForCwd(cwd)).list();
    // 用户入口（`+` 菜单 / `/skill:` 补全）只列 `user-invocable` 的（#26）；
    // 展开时要能区分「没有」与「有但不可调」，所以留 all 开关
    const picked = opts.all === true ? items : items.filter((item) => item.invocation.userInvocable);
    return {
        rows: picked.map(({ name, desc, source, path, invocation }) => ({
            name,
            desc,
            source,
            path,
            userInvocable: invocation.userInvocable,
        })),
    };
}

/** `/skill:<名> [args]` 的结构化结果（u16） */
export interface ParsedSkillCommand {
    /** 用户消息**原文**（含 `/skill:<名>` 命令，不过滤；不匹配技能命令时也是原文） */
    readonly text: string;
    /** 结构化技能引用（正文同时由挂载层 `skill:<名>` 随 vars 投递；这里带 path/content 给 UI 展开看） */
    readonly skills: readonly ChatSkillRef[];
}

/**
 * `/skill:<名> [args]` 解析（2026-12-12 内联展开 → 2026-12-17 u16 改走挂载）。
 *
 * 与旧口径的差别：不再把 `<skill name location>` 正文块拼进用户消息（那是 pi 的最旧做法）
 * —— 用户消息保留**原文**（含 `/skill:<名>` 命令，不过滤）+ 结构化 `skills` 字段
 * （name/desc/path/content，UI 用附属折叠组件展示）；正文由调用方挂到 context 的
 * `mounts['skill:名']`（纯 YAML 结构化值 `{ path, dir, content }`；增量投递 / 可卸载 / 跨轮持久）。
 *
 * 未知名字**原样发**：别把人写的字吃掉（认不出的命令就是普通文本，模型自己会看）。
 * `user-invocable: false` 给一句解释（#26）：静默返回原文会让人以为命令没生效。
 */
export async function parseSkillCommand(cwd: string, text: string): Promise<ParsedSkillCommand> {
    // `/skill:` 与 `/skills:` 都收；一条消息里可嵌多个（前后可以有正文），按出现顺序收集。
    // 边界与输入框 `slashTriggerOf` 一致：前面不能紧贴 `[A-Za-z0-9_/:.-]`（防 URL / 路径误判）。
    const matches = [...text.matchAll(/(?:^|[^A-Za-z0-9_/:.-])\/skills?:([A-Za-z0-9_.-]+)/g)];
    if (matches.length === 0) return { text, skills: [] };
    // 用 all：要区分「没有这个技能」与「有但 user-invocable: false」（#26）
    const catalog = skillsOfCwd(cwd, { all: true }).rows;
    const skills: ChatSkillRef[] = [];
    const denied: string[] = [];
    const seen = new Set<string>();
    for (const matched of matches) {
        const name = matched[1] ?? '';
        if (seen.has(name)) continue;
        seen.add(name);
        const skill = catalog.find((row) => row.name === name);
        if (skill === undefined) continue;
        if (!skill.userInvocable) {
            denied.push(name);
            continue;
        }
        // 原文 / 正文都给 UI（信息模式看 content、编辑器模式看 source 实际文件内容）；读不了就只给 path
        let source: string | undefined;
        try {
            source = await readFile(skill.path, 'utf8');
        } catch {
            /* 读不了：UI 只能看 path，模型那侧挂载的 read() 会给出原因 */
        }
        const content = source === undefined ? undefined : readBody(source);
        skills.push({
            name: skill.name,
            desc: skill.desc,
            path: skill.path,
            ...(content === undefined ? {} : { content }),
            ...(source === undefined ? {} : { source }),
        });
    }
    if (denied.length > 0) {
        return {
            text: `（技能 ${denied.join('、')} 标记了 user-invocable: false，不能由用户这样调用）\n\n${text}`.trim(),
            skills,
        };
    }
    return { text, skills };
}

/** 解析提及时可用的实体快照（库里认得的） */
export interface MentionTargets {
    readonly works: readonly { id: string; number: number; title: string; status: string }[];
    readonly projects: readonly { id: string; name: string }[];
}

/**
 * 正文里的提及记号 → 结构化的实体引用（u35 → u41 泛化）。
 *
 * 两种写法都认（按出现顺序，同一实体去重一次）：
 *   · 富文本记号 `[显示](mention:<type>:<id>)`（u41）—— 按 type+id 查；
 *   · 旧 `@<n>`（u35，保留兼容）—— 按任务号查。
 *
 * 只收**库里认得的**实体（不存在的 id / 号码一律不进 mentions —— 正文照旧，
 * 模型当普通文本看）。
 */
export function parseMentions(text: string, targets: MentionTargets): readonly ChatMentionRef[] {
    const workById = new Map(targets.works.map((work) => [work.id, work] as const));
    const workByNumber = new Map(targets.works.map((work) => [work.number, work] as const));
    const projectById = new Map(targets.projects.map((project) => [project.id, project] as const));
    const occurrences: Array<{
        readonly index: number;
        readonly resolve: () => ChatMentionRef | undefined;
    }> = [];
    const linkTokens = mentionLinkTokensOf(text);
    const linkSpans = linkTokens.map((token) => [token.index, token.index + token.text.length] as const);
    for (const token of linkTokens) {
        occurrences.push({
            index: token.index,
            resolve: () => {
                if (token.kind === 'task') {
                    const work = workById.get(token.id);
                    return work === undefined
                        ? undefined
                        : { kind: 'task', id: work.id, number: work.number, title: work.title, status: work.status };
                }
                const project = projectById.get(token.id);
                return project === undefined ? undefined : { kind: 'project', id: project.id, title: project.name };
            },
        });
    }
    for (const token of workMentionTokensOf(text)) {
        // 记号 `[]` 里的显示文本也可能是 `@1`（如项目名就叫 `1`）：它在已认出的提及记号里，
        // 不能再按旧 `@n` 当另一个提及（否则会额外匹配同号任务 —— 2026-12-21 复审发现）
        if (linkSpans.some(([from, to]) => token.index >= from && token.index < to)) continue;
        occurrences.push({
            index: token.index,
            resolve: () => {
                const work = workByNumber.get(token.number);
                return work === undefined
                    ? undefined
                    : { kind: 'task', id: work.id, number: token.number, title: work.title, status: work.status };
            },
        });
    }
    occurrences.sort((left, right) => left.index - right.index);
    const out: ChatMentionRef[] = [];
    const seen = new Set<string>();
    for (const occurrence of occurrences) {
        const resolved = occurrence.resolve();
        if (resolved === undefined) continue;
        const key = `${resolved.kind}:${resolved.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(resolved);
    }
    return out;
}

/** 从 store 取当前实体快照（parseMentions 的输入） */
async function mentionTargetsOf(): Promise<MentionTargets> {
    const [works, projects] = await Promise.all([store.listWorks(), store.listProjects()]);
    return { works, projects };
}

/** 统一引用（u93）解析可用的实体快照 */
export interface RefTargets {
    readonly works: readonly { id: string; number: number; title: string; status: string }[];
    readonly projects: readonly { id: string; name: string }[];
    readonly globals: readonly { id: string; name: string }[];
    readonly workItems: readonly { id: string; number: number; workitem: string; status: string; workId?: string }[];
    readonly skills: readonly ChatSkillRef[];
}

/**
 * 正文里的全部引用记号（u93：`refTokensOf`）→ 统一的结构化引用 `ChatRef[]`。
 * 认不出的实体（库里没有的 id / 号）不进结果——原文照旧，模型当普通文本看。
 */
export function parseChatRefs(text: string, targets: RefTargets): readonly ChatRef[] {
    const out: ChatRef[] = [];
    const seen = new Set<string>();
    const push = (ref: ChatRef): void => {
        const key = `${ref.type}:${ref.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push(ref);
    };
    for (const token of refTokensOf(text)) {
        if (token.type === 'task') {
            const work =
                token.id !== undefined
                    ? targets.works.find((item) => item.id === token.id)
                    : targets.works.find((item) => item.number === token.number);
            if (work === undefined) continue;
            push({
                type: 'task',
                id: work.id,
                label: token.label,
                number: work.number,
                title: work.title,
                status: work.status,
            });
            continue;
        }
        if (token.type === 'project') {
            const project = token.id === undefined ? undefined : targets.projects.find((item) => item.id === token.id);
            if (project === undefined) continue;
            push({ type: 'project', id: project.id, label: token.label, title: project.name });
            continue;
        }
        if (token.type === 'global') {
            const global = token.id === undefined ? undefined : targets.globals.find((item) => item.id === token.id);
            if (global === undefined) continue;
            push({ type: 'global', id: global.id, label: token.label, title: global.name });
            continue;
        }
        if (token.type === 'workitem') {
            // #312 u4：跨 Work 引用是组合 id（`<workId>::<itemId>`）；裸 id 老行为不变
            const composite = token.id === undefined ? undefined : parseWorkItemRefId(token.id);
            const workitem =
                composite !== undefined
                    ? targets.workItems.find(
                          (item) => item.workId === composite.workId && item.id === composite.workItemId,
                      )
                    : token.id !== undefined
                      ? targets.workItems.find((item) => item.id === token.id)
                      : targets.workItems.find((item) => item.number === token.number);
            if (workitem === undefined) continue;
            push({
                type: 'workitem',
                // 快照 id 与 token 对齐：组合引用回组合 id（UI 才能按 token.id 命中快照）
                id: composite === undefined ? workitem.id : workItemRefIdOf(composite.workId, workitem.id),
                label: token.label,
                number: workitem.number,
                workitem: workitem.workitem,
                status: workitem.status,
            });
            continue;
        }
        if (token.type === 'skill') {
            const skill = token.id === undefined ? undefined : targets.skills.find((item) => item.name === token.id);
            if (skill === undefined) continue;
            push({
                type: 'skill',
                id: skill.name,
                label: token.label,
                ...(skill.desc === undefined ? {} : { desc: skill.desc }),
                ...(skill.path === undefined ? {} : { path: skill.path }),
                ...(skill.content === undefined ? {} : { content: skill.content }),
                ...(skill.source === undefined ? {} : { source: skill.source }),
            });
            continue;
        }
        if (token.type === 'gh') {
            if (token.id === undefined) continue;
            push({ type: 'gh', id: token.id, label: token.label });
            continue;
        }
        if (token.id === undefined) continue;
        push({ type: 'path', id: token.id, label: token.label, path: token.id });
    }
    return out;
}

/** 统一引用解析的目标快照（tasks / projects / globals / 本房账本 / 本次调用技能的 catalog） */
async function refTargetsOf(
    chatId: string,
    skills: readonly ChatSkillRef[],
    text = '',
): Promise<RefTargets> {
    // #312 u4：正文里的跨 Work 组合引用 `workitem:<workId>::<itemId>` 要按 workId 把对应账本也捞来
    const extraWorkIds = [
        ...new Set(
            refTokensOf(text).flatMap((token) => {
                if (token.type !== 'workitem' || token.id === undefined) return [];
                const parsed = parseWorkItemRefId(token.id);
                return parsed === undefined || parsed.workId === chatId ? [] : [parsed.workId];
            }),
        ),
    ];
    const [works, projects, bots, currentItems, extraItems] = await Promise.all([
        store.listWorks(),
        store.listProjects(),
        store.listBots(),
        store.listWorkItems(chatId),
        Promise.all(extraWorkIds.map(async (workId) => (await store.listWorkItems(workId)).map((item) => ({ ...item, workId })))),
    ]);
    const workItems = [
        ...currentItems.map((item) => ({ ...item, workId: chatId })),
        ...extraItems.flat(),
    ];
    return { works, projects, globals: globalsTargetOf(bots), workItems, skills };
}

/**
 * `bots` 行 → 全局引用目标（u109）：全局助手的 `domain_id` 为 NULL，不在 `listChats()` 里，
 * 所以不能从 chats 拼；它是 `type === 'global'` 的 bot 行，名字用该类型的出厂简称。
 */
export function globalsTargetOf(bots: readonly { id: string; domainType: string }[]): { id: string; name: string }[] {
    const name = defaultBotTraitsOf('global').label;
    return bots.filter((row) => row.domainType === 'global').map((row) => ({ id: row.id, name }));
}

/**
 * 房间的现行工作目录 + 变化解析（2026-12-31，Work #304 u2）。
 *
 * Worker 会话 / Work 的目录不再靠手写绝对路径：
 *   ① 目录指向的 worktree 没了（改名 / 删除）→ 跟到项目下 `<Work 号>-*` 的最新 worktree；
 *   ② 目录确实不存在 → 上下文 `cwd` 标「目录不存在」（见 system-context 的 cwd provider）。
 * `info` 是个函数：BotRuntime 每步现取，worktree 建/删后上下文能跟上（走 updates）。
 */
async function cwdResolverOf(spec: Chat): Promise<{ cwd?: string; info: () => CwdInfo | undefined }> {
    const projectId = typeof spec.data['projectId'] === 'string' ? spec.data['projectId'] : '';
    // 查库而不是查 `chats`：父项目 / owner 可能没被激活（2026-12-08 懒建后必须）
    const project = projectId === '' ? undefined : await store.projectOf(projectId);
    const workId =
        typeof spec.data['workId'] === 'string' && spec.data['workId'] !== ''
            ? spec.data['workId']
            : spec.type === 'task'
              ? spec.id
              : '';
    const work = workId === '' ? undefined : await store.workOf(workId);
    const workNumber = work?.number;
    const info = (): CwdInfo | undefined =>
        cwdInfoOfChat(spec, {
            launchDir: config.workDir,
            botData: () => undefined,
            // `dir` 是 `string | null`，而 CwdDeps 只说「没有」= undefined（null 归一掉）
            projectDir: () => project?.dir ?? undefined,
            taskDir: () => undefined,
            ...(workNumber === undefined
                ? {}
                : { worktreeOf: (repoDir: string) => latestWorktreeOf(expandHome(repoDir), workNumber) }),
        });
    return { cwd: info()?.path, info };
}

/** 房间的工具默认目录（回退链在 `cwd.ts`，那里是纯函数、有单测） */
async function cwdOf(spec: Chat): Promise<string | undefined> {
    return (await cwdResolverOf(spec)).cwd;
}

/**
 * 目录 → GitHub 仓库（`owner/repo`）。缓存的是「这个目录属于哪个仓」—— 项目目录不变，
 * 命中率接近 100%；读一次 `.git/config`（异步，不碰同步 IO 的硬约束）。
 *
 * 为什么不在前端解析：浏览器拿不到 `.git`。为什么不在启动时一次性读完：新项目 / 新任务
 * 的房间是创建时才出现的，所以投影时「没学过就学一次」。
 */
const repoByDir = new Map<string, string | undefined>();

/** 学一个目录的仓库归属；学完把结果回填到所有同目录的房间（下次投影就带上 `data.repo`） */
function learnRepoOf(dir: string): void {
    if (repoByDir.has(dir)) return;
    repoByDir.set(dir, undefined); // 占位：并发投影只读一次
    void githubRepoOf(dir)
        .then(async (repo) => {
            repoByDir.set(dir, repo);
            if (repo === undefined) return;
            for (const chat of await store.listChats()) {
                if (chat.data['dir'] === dir) chat.data['repo'] = repo;
            }
        })
        .catch(() => {
            /* 背景学习：库已关（测试 / 关服）就算了，不回填也不报错 */
        });
}

/**
 * 补 `data.repo`（目录 → GitHub 仓库）。正文里的 `PR #n` 引用要靠它生链接：
 * 不同项目在不同仓库，硬编码一个仓库名 = 别的项目里点开就是错的（用户 2026-12-10 报）。
 *
 * 两个调用点：`adoptDerived`（建 actor 时）与 `chat.list`（懒建后列表直接从库投影，
 * 不经过 actor —— 只走前者的话侧栏里的房间永远没有 repo）。
 */
async function adoptRepo(spec: Chat): Promise<void> {
    // 任务自己的 dir 优先；没填（新建任务的窗口 / 工作区为空）就用**所属项目**的目录 ——
    // 任务和项目在同一个仓时，PR 引用本来就该指那个仓。
    let repoDir = typeof spec.data['dir'] === 'string' && spec.data['dir'] !== '' ? spec.data['dir'] : undefined;
    if (repoDir === undefined && spec.type === 'task') {
        const projectId = spec.data['projectId'];
        if (typeof projectId === 'string') repoDir = (await store.projectOf(projectId))?.dir ?? undefined;
    }
    if (repoDir === undefined) return;
    if (!repoByDir.has(repoDir)) learnRepoOf(repoDir);
    const repo = repoByDir.get(repoDir);
    if (repo !== undefined && spec.data['repo'] !== repo) spec.data['repo'] = repo;
}

/**
 * 把**库侧派生**的只读字段抄回内存 spec（`Chat.data.number` / `data.taskDir`）。
 *
 * 这两个值都不是调用方给的，而只能由 store 算出来：
 * · `number` —— `counters` 在**落库那一刻**才发号（永不回收）；
 * · `taskDir` —— 由创建日派生（`<数据根>/tasks/<日期>/<id>`，不落库）。
 * 而内存那份 `Chat` 是 server 手写的投影（`create` / `bootstrapBots`），手写的地方不可能知道它们。
 * 不抄回来的话，`chat.list` 给出的任务就一直缺这两个键 —— 侧栏没有 `#号`（UI 读
 * `data.number`，见 entity-chat 的 `taskNumberOf`）、详情面板的「任务目录」显示「—」；
 * 重启时 `bootstrapBots()` 从库里重读才补上。用户报的「新任务没有 number」就是这个窗口
 * （库一直是对的，所以只有界面上看得见）。
 */
async function adoptDerived(spec: Chat): Promise<void> {
    await adoptRepo(spec);
    if (spec.type !== 'task') return;
    const work = await store.workOf(spec.id);
    if (work === undefined) return;
    if (spec.data['number'] !== work.number) spec.data['number'] = work.number;
    const dir = await store.taskDirOf(spec.id);
    if (dir !== undefined && spec.data['taskDir'] !== dir) spec.data['taskDir'] = dir;
}

/**
 * 房间工具集 = 通用工具（`@diy-agent/chat-tools`）+ 域工具（`@diy-agent/work-tools`）。
 *
 * 通用包不依赖域包（2026-12-20 审计 ①②）：域端口（onJournal / workItems / artifacts）
 * 拆给 work-tools，并把域枚举（`JOURNAL_KINDS` / `ARTIFACT_KINDS`）在这里注入。
 *
 * 两半加起来与搬出前的 `buildChatTools` 一样：diy 房间的工具表不变。
 */
function buildDiyTools(options: ChatToolsOptions): ToolSet {
    const { onJournal, workItems, artifacts, workers, ...generic } = options;
    return {
        ...buildChatTools(generic),
        ...buildWorkTools({
            ...(onJournal === undefined ? {} : { onJournal }),
            journalKinds: JOURNAL_KINDS,
            ...(workItems === undefined ? {} : { workItems }),
            ...(artifacts === undefined ? {} : { artifacts }),
            ...(workers === undefined ? {} : { workers }),
            artifactKinds: ARTIFACT_KINDS,
        }),
        // MCP 工具（`mcp__<server>__<tool>`）：快照每轮现取，后台连接成功后下一轮即可见
        ...mcpHub?.tools(),
    };
}

/**
 * 装配 / 重启 flow-loop 监督器（组合根唯一装配点；saveSettings 改了定时器间隔也调它重启）。
 *
 * 口径（批 25 / P0-3）：
 *   · 判定规则纯函数在 @diy-agent/flow-loop；读端口 / 动作端口由 ./flow-loop-adapter 接账本；
 *   · 监督通知走房间时间线并**激活 bot 一轮**（2026-12-30 用户拍板方案 C：通知进房间即叫醒 bot 自动响应）；
 *     自动挡动作结果（自动验收 / 归档公告）仍走 quiet 系统条目（只留痕不叫醒）；
 *   · 默认自动挡开启（readonly=false + autoAccept=true）；readonly=true 是主动关闭（只检测记录，不通知不写账）；
 *   · 触发：事件（subagent 生命周期 / ledger.changed / loop-end）+ 定时扫描兜底（缺省 60s）。
 */
/** work_steps：nudge / escalate 的真实通知（Work #283；与已关闭的 flow-loop 无关） */
async function notifyWorkStepNudge(step: WorkStepRecord): Promise<void> {
    const data = step.data as { to?: unknown; retry?: { attempts?: number } };
    const to = typeof data.to === 'string' ? data.to : '';
    const attempts = data.retry?.attempts ?? 0;
    const text = `【work-steps】步骤「${step.title}」(${step.id}) 已等待回执超时（已通知 ${String(attempts)} 次，requestId=${requestIdOf(step)}）——请「${to === '' ? '对方' : to}」回传。`;
    // 优先投目标 bot 房（名字/id 能对上时），否则落回 Work 的房间（叫醒负责人）
    const chats = await store.listChats();
    const targetChat = to === '' ? undefined : chats.find((chat) => chat.id === to || chatTitleOf(chat) === to);
    const roomId = targetChat?.id ?? (await workRoomIdOf(step.workId)) ?? step.workId;
    const actor = await chatOf(roomId);
    if (actor === undefined) return;
    const bot = await actor.bot();
    if (bot === undefined) return;
    // 激活类通知 → 走合批（Work #331 u3）：多条通知同一窗口 → 一轮一条结构化消息
    actor.enqueueActivation(bot, {
        text,
        itemText: text,
        notify: { kind: 'work-steps', text },
        at: Date.now(),
        source: { kind: 'system', id: 'work-steps', label: 'work-steps' },
        data: { kind: 'work-steps' },
    });
}

async function notifyWorkStepEscalate(step: WorkStepRecord): Promise<void> {
    const data = step.data as { to?: unknown; retry?: { attempts?: number } };
    const to = typeof data.to === 'string' ? data.to : '';
    const attempts = data.retry?.attempts ?? 0;
    const roomId = (await workRoomIdOf(step.workId)) ?? step.workId;
    const actor = await chatOf(roomId);
    if (actor === undefined) return;
    const owner = await senderBotIdOf(step.workId);
    // open 超时（dueAt 过期还没开始 / 没发出）与 wait 催办超限是两种语义，问法分开
    const overdueOpen = step.status === 'open';
    const questionText = overdueOpen
        ? `步骤「${step.title}」(${step.id}) 已过截止时间仍停在 open（${step.type === 'do' ? '该做的本地动作' : '该发出的等待'}）。怎么处理？`
        : `步骤「${step.title}」等待「${to === '' ? '对方' : to}」回执超时（已通知 ${String(attempts)} 次）。怎么处理？`;
    const ask = actor.requestAsk(
        {
            questions: [
                {
                    question: questionText,
                    kind: 'choice',
                    options: [
                        { value: 'retry', label: '再试一次' },
                        { value: 'skip', label: '跳过这一步' },
                        { value: 'takeover', label: '我来接管' },
                        { value: 'cancel', label: '取消该步骤' },
                    ],
                },
            ],
            note: `${workStepAskTag(step)} Work ${step.workId} / step ${step.id}（requestId=${requestIdOf(step)}）`,
        },
        owner,
    );
    if (ask === undefined) {
        log.warn('work-steps escalate 提问创建失败', { workId: step.workId, stepId: step.id });
    }
}

/** escalate ask 的机器可读标记（note 里）：回答时据此回写对应 step（跨重启也不丢） */
const WORK_STEP_ASK_TAG = /\[work-step:([^\s\]]+):([^\s\]:@]+)@r(\d+)\]/;

export function workStepAskTag(step: Pick<WorkStepRecord, 'workId' | 'id' | 'rev'>): string {
    return `[work-step:${step.workId}:${step.id}@r${String(step.rev)}]`;
}

function workStepOfAskNote(note: string | undefined): { workId: string; stepId: string; rev: number } | undefined {
    if (note === undefined) return undefined;
    const match = WORK_STEP_ASK_TAG.exec(note);
    if (match === null) return undefined;
    return { workId: match[1]!, stepId: match[2]!, rev: Number(match[3]) };
}

/**
 * escalate ask 的回答 → 自动回写 step（不用等 owner bot 自己调 works.steps.*）：
 *   retry    → 重置重试计数并立即重排催办（attempts=0，下一轮扫描重新 nudge）；
 *              open 的 do 没有 retry/nextAt → 把 dueAt 重排到 5 分钟后（重新给一个窗口，到期再升级）
 *   skip     → 标 done（视为放行；force 跳过 after 前置检查 —— 人明确说跳过）
 *   cancel   → 软取消该步骤
 *   takeover → 不改状态（人接手，停止自动催办）+ 记一条 journal 留痕
 * 只认当前 rev / 仍在等（waiting/open）的 step；过期 / 已终态的一律不动（只回执给 owner 的消息仍在）。
 */
export async function applyWorkStepAskAnswer(request: AskRequest, answer: AskAnswer): Promise<void> {
    const ref = workStepOfAskNote(request.note);
    if (ref === undefined) return;
    const entry = answer.answers[0];
    const value = entry?.values?.[0] ?? entry?.text?.trim() ?? '';
    if (value === '') return;
    try {
        const step = await store.workStepOf(ref.workId, ref.stepId);
        if (step === undefined) return;
        if (step.rev !== ref.rev) return; // 定义已改版：这张卡对应的是旧定义，不回写
        if (step.status !== 'waiting' && step.status !== 'open') return; // 已 done / cancelled
        if (value === 'retry') {
            if (step.status === 'open' && step.type === 'do') {
                // 重新给一个截止窗口（rev++ 会把这次的 escalate 事件推到 updated_at 之前，扫描重新生效）
                await store.updateWorkStep({
                    workId: ref.workId,
                    id: ref.stepId,
                    dueAt: Date.now() + 5 * 60_000,
                });
            } else {
                await store.notifyWorkStep({
                    workId: ref.workId,
                    id: ref.stepId,
                    reason: 'nudge',
                    actor: HUMAN.id,
                    nextAt: Date.now(),
                    resetAttempts: true,
                    note: 'escalate ask 回答：再试一次',
                });
            }
        } else if (value === 'skip') {
            await store.completeWorkStep({
                workId: ref.workId,
                id: ref.stepId,
                actor: HUMAN.id,
                evidence: 'escalate ask 回答：跳过这一步',
                force: true,
            });
        } else if (value === 'cancel') {
            await store.cancelWorkStep({
                workId: ref.workId,
                id: ref.stepId,
                actor: HUMAN.id,
                reason: 'escalate ask 回答：取消该步骤',
            });
        } else if (value === 'takeover') {
            await store.appendJournal(ref.workId, {
                kind: 'decision',
                text: `人工接管步骤「${step.title}」(${step.id})（escalate ask 回答）：不再自动催办`,
                writer: 'human',
            });
        }
    } catch (error) {
        log.warn('work-steps ask 回答回写失败', { workId: ref.workId, stepId: ref.stepId, value }, error);
    }
}

/** 装配 work_steps 扫描器：定时每 60s 扫一次未结 wait（nudge/escalate）；不依赖 flow-loop。 */
function mountWorkStepsLoop(): void {
    if (workStepsTimer !== undefined) {
        clearInterval(workStepsTimer);
        workStepsTimer = undefined;
    }
    const supervisor = createWorkStepSupervisor({
        store: {
            scanWorkSteps: (now) => store.scanWorkSteps(now),
            notifyWorkStep: (input) => store.notifyWorkStep(input),
        },
        notifier: {
            nudge: async ({ step }) => {
                await notifyWorkStepNudge(step);
            },
            escalate: async ({ step }) => {
                await notifyWorkStepEscalate(step);
            },
        },
        log: ({ level, text, data }) => {
            if (level === 'warn') log.warn(text, data ?? {});
            else log.info(text, data ?? {});
        },
    });
    let running = false;
    const run = (): void => {
        if (running) return; // 上一轮还没扫完（>60s）→ 跳过本轮，避免并发重复通知 / 重复 ask
        running = true;
        void supervisor
            .scan()
            .catch((error: unknown) => {
                log.warn('work-steps 扫描失败', {}, error);
            })
            .finally(() => {
                running = false;
            });
    };
    run();
    workStepsTimer = setInterval(run, WORK_STEPS_SCAN_INTERVAL_MS);
    workStepsTimer.unref?.();
}

/**
 * 睡 / 冻结醒来后的主动对账（Work #331 u1）：服务端知情（`wake-watch` 心跳检测），
 * 醒来后遍历已激活的房间，报告「还有哪些待答 / 在跑」并在有事的房间落一条系统条目。
 *
 * 只报告、不改变运行态：正在跑的轮有 StallWatchdog 兑底（醒来后定时器到点会给结论）；
 * 待答提问会立刻重播给已连接的页面，并由升级扫描按当前时长升级提醒。
 */
async function reconcileAfterWake(gapMs: number, at: number): Promise<void> {
    const minutes = Math.max(1, Math.round(gapMs / 60_000));
    log.warn('[wake] 检测到时间跳变（睡眠 / 冻结后恢复）', { gapMs, minutes });
    pushAlert({
        id: `wake:${String(at)}`,
        kind: 'wake',
        level: 'info',
        title: `本机休眠 / 冻结约 ${String(minutes)} 分钟后恢复`,
        body: '已对账待答提问与运行中的轮次',
        at,
    });
    for (const actor of bots.values()) {
        const pending = actor.pendingAskRequests();
        const running = await actor.runningBots();
        if (pending.length === 0 && running.length === 0) continue;
        const parts: string[] = [];
        if (pending.length > 0) parts.push(`${String(pending.length)} 条提问待回答`);
        if (running.length > 0) parts.push(`${String(running.length)} 个成员仍在运行`);
        const text = `本机休眠 / 冻结约 ${String(minutes)} 分钟后恢复：${parts.join('、')}。`;
        try {
            await actor.say({
                text: `[wake] ${text}`,
                author: SYSTEM_AUTHOR,
                kind: 'system',
                quiet: true,
                quietReason: 'wake 对账：只留痕，不叫醒',
                notify: { kind: 'wake', text },
            });
        } catch (error) {
            log.warn('[wake] 写房间对账条目失败', { chatId: actor.spec.id }, error);
        }
        for (const request of pending) broadcast(actor.spec.id, { kind: 'ask', request });
    }
    await watchWiring?.scanAsks();
    broadcastActivity();
}

function mountFlowLoopSupervisor(
    turnOf: (chatId: string, botId: string) => Promise<{ outcome?: BotOutcome } | undefined>,
): void {
    flowLoopSupervisor?.stop();
    const flowLoopStorePort: FlowLoopStorePort = {
        listWorks: () => store.listWorks(),
        sessionOfBot: (botId) => store.sessionOfBot(botId),
        workOf: (workId) => store.workOf(workId),
        listWorkItems: (workId) => store.listWorkItems(workId),
        lastItemAtByChat: (chatIds) => store.lastItemAtByChat(chatIds),
        pendingAsksByChat: () => store.pendingAsksByChat(),
        queuedByChat: () => store.queuedByChat(),
        acceptDoneWorkItems: async (workId) => store.acceptDoneWorkItems(workId),
        closeWork: async (workId) => {
            const work = await store.workOf(workId);
            if (work === undefined || work.status === 'closed' || work.closedAt !== null) return false;
            // 归档 blocker（Work #283）：还有没 done/cancelled 的 step 不归档
            if ((await store.listWorkSteps(workId)).some((step) => isStepBlockingWork(step))) return false;
            const { updatedAt: _omit, ...rest } = work;
            await store.saveWork({ ...rest, status: 'closed', closedAt: Date.now() });
            try {
                await store.resetExecutorToOwner({ workId, reason: 'Work 归档（flow-loop）' });
            } catch (error) {
                log.warn('归档换执行者（回 owner）失败', { workId }, error);
            }
            // 归档时落一条 journal + 房间公告（flow-loop 自动挡验收通过）
            // 口径（2026-12-30 用户定 C）：自动挡动作结果只是留痕、不需要 bot 再响应 → 保持 quiet 不叫醒
            const text = `flow-loop 自动挡验收通过 Work「${work.title}」#${work.number} 并归档（WorkItem 已全部验收、流程走完）`;
            try {
                await store.appendJournal(workId, { kind: 'decision', text, writer: 'system' });
            } catch {
                /* 归档已落库；journal 是旁路，失败不回滚 */
            }
            try {
                const actor = await chatOf(work.projectId);
                if (actor !== undefined) {
                    await actor.say({
                        text: `【flow-loop】${text}`,
                        author: FLOW_LOOP_AUTHOR,
                        kind: 'system',
                        quiet: true,
                        quietReason: 'flow-loop 自动归档（只留痕，不叫醒）',
                        notify: { kind: 'flow-loop', text },
                    });
                }
            } catch {
                /* 公告是旁路：房间不在 / 写失败不影响归档结果 */
            }
            // 归档 → 所属 dir bot 房广播，界面重拉 Works
            broadcast(work.projectId, { kind: 'ledger.changed' });
            return true;
        },
    };
    const flowLoopContext = () => ({ catalog: flowsConfig, approvalMode: flowSettings.approvalMode });
    const flowLoopReader = createFlowLoopReader({
        store: flowLoopStorePort,
        context: flowLoopContext,
        // 监督范围：开放 Work 里「有 WorkItem」或「绑了 flow」的（含全部 WorkItem 已 closed、等归档的）
        activeWorkIds: async () => {
            const rows = (await store.db
                .prepare(
                    "SELECT id AS work_id FROM work_works WHERE status != 'closed' " +
                        'AND (flow_id IS NOT NULL OR EXISTS (SELECT 1 FROM work_items i WHERE i.work_id = work_works.id))',
                )
                .all()) as Array<Record<string, unknown>>;
            return rows.map((row) => String(row['work_id'] ?? '')).filter((id) => id !== '');
        },
        // 内存侧粗判（不懒建房间，只看已激活 actor 有没有在跑的进度事实）
        runningOf: (workId) => (bots.get(workId)?.progressFacts().length ?? 0) > 0,
        // 执行者会话 activity（v3 派生「在办」/ 异常判据用）：与 worker-activity 同口径 ——
        // running 看内存 actor、queued 看库存、broken 看上一轮结局（needsAttentionOutcome，缓存 lookup）
        executorActivityOf: async ({ sessionId, botId }) => {
            const hot = bots.get(sessionId);
            const running = hot !== undefined && (await hot.runningBots()).includes(botId);
            const queued = (await store.queuedByChat())[sessionId] ?? 0;
            const outcome = (await turnOf(sessionId, botId))?.outcome;
            return buildExecutorActivity({ running, queued, outcome });
        },
    });
    const supervisor = createFlowLoopSupervisor({
        reader: flowLoopReader,
        settings: () => flowLoopSettings,
        notifier: {
            notify: async ({ finding, text }) => {
                // 批 11 / u43：Work 没有自己的房间 → 落到所属项目的 dir bot 房（非 task 房则落它自己）
                const roomId = (await workRoomIdOf(finding.workId)) ?? finding.workId;
                const actor = await chatOf(roomId);
                if (actor === undefined) return;
                // 口径（2026-12-30 用户定 C）：监督通知要「激活 bot 一轮」—— 不传 quiet（普通 say 会投递并叫醒房间的 bot，
                // 让它看到 stalled / 待验收等 finding 后自动响应）。
                // awaitRecipients:false：受理即返，不等 bot 这一轮跑完 —— 否则 supervisor 的串行扫描链会被一轮模型耗时堵死。
                // 注：flow-loop 已暂停使用，暂不接合批（保留现有 say 形态）；恢复时改走 enqueueActivation。
                await actor.say({
                    text,
                    author: FLOW_LOOP_AUTHOR,
                    kind: 'system',
                    awaitRecipients: false,
                    notify: { kind: 'flow-loop', text },
                });
            },
        },
        authorization: {
            // 授权检查（重读，不信任发现时的状态）：任务未关 + 审批挡仍是 auto + 开关仍开
            allowAccept: async ({ finding }) => {
                const work = await store.workOf(finding.workId);
                if (work === undefined) return false;
                if (work.status === 'closed' || work.closedAt !== null) return false;
                if ((await approvalModeOfWork(work)) !== 'auto') return false;
                return !flowLoopSettings.readonly && flowLoopSettings.autoAccept;
            },
            // Work 级归档授权：同 accept（auto 挡 + 非只读 + 自动挡开关开）
            allowClose: async ({ finding }) => {
                const work = await store.workOf(finding.workId);
                if (work === undefined) return false;
                if (work.status === 'closed' || work.closedAt !== null) return false;
                if ((await approvalModeOfWork(work)) !== 'auto') return false;
                return !flowLoopSettings.readonly && flowLoopSettings.autoAccept;
            },
        },
        actions: {
            ...createFlowLoopAcceptAction({
                store: flowLoopStorePort,
                reader: flowLoopReader,
                context: flowLoopContext,
            }),
            close: createFlowLoopCloseAction({
                store: flowLoopStorePort,
                reader: flowLoopReader,
                context: flowLoopContext,
            }),
        },
        log: ({ level, text, data }) => (level === 'warn' ? log.warn(text, data ?? {}) : log.info(text, data ?? {})),
    });
    flowLoopSupervisor = supervisor;
    supervisor.start();
}

/** 组合根实例：算价器 + provider 策略表（进程级一份，沿构造函数往下注入） */
const modelPricing = builtinModelPricing();
const providerStrategies = builtinProviderStrategies();

/**
 * 真正造一个房间 actor（懒建时的单次重活：`BotRuntime.create` + 落库 + 派生值回填）。
 * 并发调用由 `botOf` 的在飞去重（`createBotOnce`）合流，见下。
 */
async function createBot(spec: Chat): Promise<BotRuntime> {
    let actor = bots.get(spec.id);
    if (actor === undefined) {
        const cwdResolution = await cwdResolverOf(spec);
        const cwd = cwdResolution.cwd;
        const deps: BotRuntimeDeps = {
            spec,
            pricing: modelPricing,
            providerStrategies,
            store,
            // 同一个对象：核心逻辑走 `store`（CoreStore 视图），工具装配走 `domainStore`
            domainStore: store,
            // 工具是**装配出来的**（核心不 import tools 的实现，见 BotRuntimeDeps.buildTools）：
            // 通用工具（chat-tools）+ 域工具（work-tools）在下面拼成一个 ToolSet；
            // 页面助手会话再加三个页面工具（read_page / guide_page / act_page，只给它）
            buildTools: (options) => ({
                ...buildDiyTools(options),
                ...(spec.id === PAGE_ASSISTANT_CHAT_ID ? createPageTools(pageBridge, { evalEnabled: true }) : {}),
            }),
            // MCP 工具后台连接：会话第一次对齐工具前等它就绪 —— 不然每次重启都会
            // 先记下「缺 MCP」的指纹、连接完再报 tools-changed 并全清上下文。
            waitForToolsReady: () => mcpHub?.ready() ?? Promise.resolve(),
            // 工具循环的停止条件与工具本身同装配在这里：核心引擎不认识具体工具（依赖倒置）
            stopWhen: chatToolsStopWhen,
            // 工作规范 + 工作流目录：上下文 vars.batches 与 batch 工具读它
            catalog: () => flowsConfig,
            // 全局审批挡默认（任务可覆写）：上下文 / batch 工具读它
            flowSettings: () => flowSettings,
            // dev 的故障注入（缺省不传 = 产品路径不变）：从宿主一路透传到 `modelOf` 的 fetch
            ...(decorateFetch === undefined ? {} : { decorateFetch }),
            // 原始请求体（u49）：旁路落盘，写失败只记 stderr，不影响模型调用
            ...(rawRequestDir === undefined
                ? {}
                : {
                      onRawRequest: (capture) => {
                          // 正文仓（##75）：内容寻址 + 每请求 manifest。旧格式不再写，
                          // 旧目录按同一份 5GB 预算滚动淘汰（见 sweepContent）。
                          recordContentRequest(config.home, capture);
                      },
                  }),
            // 身份表 = 出生模板（老库 / 还没跑 028 时成员仍用 profile id）+ 领域实例
            // （`bot-<领域>`，2026-11-29 起房间成员的默认口径）。两个 id 空间并存：
            // 实例只覆盖 identity，名字 / 颜色 / 人格 / 模型仍从它的 profile 继承。
            bots: () => botIdentitiesOf(store),
            emit: (event) => {
                // 流式 item 合流后再广播（逐 delta 的整条 item 更新不再一条一帧；见 emitRoomEvent）
                emitRoomEvent(spec.id, event);
                // turn 起停 = 全实例「谁在跑」的开销点：标题栏那颗图标与侧栏每一行都靠这个
                if (event.kind === 'running') broadcastActivity();
                if (event.kind === 'turn.end') {
                    // 失败率指标（Work #331 u1）：每轮结局一条计数（`/metrics` 可算非 completed 占比）
                    recordCounter('diy_turn_outcome_total', [event.reason.type]);
                    // 异常结束 → 实例级提醒（用户不在这个房间也能被 OS 通知叫到）
                    const alert = alertForTurnFailure({
                        chatId: spec.id,
                        chatTitle: chatTitleOf(spec),
                        botId: event.botId,
                        turnId: event.turnId,
                        reason: event.reason,
                        at: event.endedAt ?? Date.now(),
                    });
                    if (alert !== undefined) pushAlert(alert);
                }
            },
            budget: config.compact,
            // 系统设置里的压缩配置（比例一对 + 折叠/截断配置）：thunk ⇒ 改完立刻生效，不必重建房间
            compactSettings: () => config.compact,
            // 缓存过期触发：按历史数据动态估算的 TTL（生存分析滚窗；与底栏「缓存剩余」同一份估算；
            // 冷启动 / 某 provider 样本不足时兜底回固定表）
            cacheTtlMsOf: (modelKey) => {
                const fallbackMs = config.compact.cacheTtlFallbackMs;
                try {
                    return cacheTtlFor(cacheTtlEstimate, parseModelKey(modelKey).provider, fallbackMs);
                } catch {
                    return cacheTtlFor(cacheTtlEstimate, undefined, fallbackMs);
                }
            },
            // 缓存 TTL 估计事实（#321 u3）：来源 / 历史 f(gap) / 桶命中率 → cache-hit-drop 触发与压缩卡数据
            cacheTtlFactsOf: (modelKey) => {
                const fallbackMs = config.compact.cacheTtlFallbackMs;
                let provider = '';
                try {
                    provider = parseModelKey(modelKey).provider ?? '';
                } catch {
                    provider = '';
                }
                const providerKey = provider === '' ? undefined : provider;
                const stat = cacheTtlEstimate.details[provider];
                return {
                    ttlMs: cacheTtlFor(cacheTtlEstimate, providerKey, fallbackMs),
                    source: cacheTtlSourceOf(cacheTtlEstimate, providerKey),
                    provider,
                    estimated: stat?.estimated === true,
                    observations: stat?.observations ?? 0,
                    incidents: stat?.incidents ?? 0,
                    fallbackMs: stat?.fallbackMs ?? fallbackMs,
                    lowerMs: stat?.lowerMs ?? cacheTtlLowerOf(provider),
                    missProbAt: (gapMs) => cacheMissProbAt(cacheTtlEstimate, providerKey, gapMs),
                    bucketHitRateAt: (gapMs) => cacheBucketHitRateAt(cacheTtlEstimate, providerKey, gapMs),
                    targetFailRate: CACHE_TTL_TARGET_FAIL_RATE,
                };
            },
            onCompact: (bot, event) => {
                logCompact(spec.id, bot, event);
                // 房间变化（wait.watch 盯 compact）→ 顺便认领最早的 chat.compact op（FEFO）
                changeBus.publish(`chat:${spec.id}`, 'compact');
                settleOpFirst({
                    kind: 'chat.compact',
                    scope: `chat:${spec.id}`,
                    outcome: {
                        state: 'done',
                        result: {
                            dropped: event.dropped,
                            before: event.before,
                            after: event.after,
                            summarized: event.summarized,
                            ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
                            durationMs: event.durationMs,
                            strategy: event.strategy,
                            turnId: event.turnId,
                        },
                    },
                });
            },
            ...(contextChaos === undefined ? {} : { contextFaults: contextChaos }),
            // app 版本（请求账 app_version；花费分析按版本收敛 bug 提示，2026-12-19 用户）
            ...(currentAppVersion === '' ? {} : { appVersion: currentAppVersion }),
            ...(cwd === undefined ? {} : { cwd, cwdInfo: cwdResolution.info }),
            ...(cwd === undefined ? {} : { customDirs: customSkillDirsForCwd(cwd) }),
            home: config.home,
            // 传 thunk 不传值：`bootstrapBots()` 建 actor 时 `codeHostFor` 还没赋值（见 `BotRuntimeDeps.code`）
            code: (botId) => codeHostFor?.(botId, spec.id === PAGE_ASSISTANT_CHAT_ID),
            shell: config.tools !== 'files',
            jobs: { registry: jobs },
            // 跨 bot 发消息（`post_message` 工具）：一个 bot 只知道自己的会话，世界地图在这里
            postMessage: {
                /*
                 * 可发送目标 = **库里的全部 bot**（2026-12-08 懒建后必须的）。
                 *
                 * 以前遍历 `bots.values()`：那是「已激活」的那批。启动不再预建 actor 之后，
                 * 这个清单会少掉大部分 bot —— 想给别的 bot 发消息，会看不到那些目标。
                 */
                list: async (excludeBotId) =>
                    (await store.listChats())
                        .filter((chat) => chat.id !== excludeBotId)
                        .map((chat) => ({ id: chat.id, name: chatTitleOf(chat) })),
                post: async ({ fromBotId, toBotId, text, replyTo, kind, artifactVersion }) => {
                    const fromChatId = (await store.listBots()).find((item) => item.id === fromBotId)?.domainId;
                    let target = toBotId;
                    // 父别名（parent）：worker 会话（执行者）的 parent = 该 Work 所属项目的 dir bot 房
                    const workerOfFrom =
                        fromChatId === undefined ? undefined : await store.workerBySession(fromChatId);
                    if (toBotId === 'parent' || toBotId === 'child') {
                        if (toBotId === 'child') {
                            return { ok: false, error: '没有 child：Work 与执行者 1:1，worker 不再下派' };
                        }
                        const parentRoom = workerOfFrom === undefined ? undefined : await workRoomIdOf(workerOfFrom.workId);
                        if (parentRoom === undefined) {
                            return { ok: false, error: '找不到 parent（当前会话不是某张 Work 的执行者）' };
                        }
                        target = parentRoom;
                    }
                    // 与 `chat.send` 的 bot 分支同一实现（`sendAsBot`）。
                    // （`toBotId` 其实是对方对话的 id —— post-message 工具从 `chat.list` 拿的，老名字是成员时代的遗留。）
                    const sent = await sendAsBot({ chatId: target, text, sourceBotId: fromBotId });
                    if (sent.ok && workerOfFrom !== undefined) {
                        const parentRoom = await workRoomIdOf(workerOfFrom.workId);
                        if (parentRoom === target) {
                            const workId = workerOfFrom.workId;
                            if (kind === undefined || kind === 'review-request') {
                                await workReviewService
                                    ?.recordReviewRequest({
                                        workId,
                                        messageId: sent.messageId,
                                        ...(replyTo === undefined ? {} : { replyTo }),
                                        ...(artifactVersion === undefined ? {} : { artifactVersion }),
                                    })
                                    .catch((error: unknown) =>
                                        log.warn('post_message 回执落库失败（消息已送达）', { workId, kind }, error),
                                    );
                            } else {
                                await workReviewService
                                    ?.report({
                                        workId,
                                        kind,
                                        eventId: `msg:${sent.messageId}`,
                                        notifyParent: false,
                                        ...(replyTo === undefined ? {} : { replyTo }),
                                        ...(artifactVersion === undefined ? {} : { artifactVersion }),
                                        data: { messageId: sent.messageId },
                                    })
                                    .catch((error: unknown) =>
                                        log.warn('post_message 回执落库失败（消息已送达）', { workId, kind }, error),
                                    );
                            }
                        }
                    }
                    return sent;
                },
            },
            ...(config.maxSteps === undefined ? {} : { maxSteps: config.maxSteps }),
            bashTimeoutMs: config.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS,
            // 所有工具的统一硬超时（Work #330 u1）：`--tool-timeout-ms` 覆盖，缺省内核 600s
            toolHardTimeoutMs: config.toolTimeoutMs ?? DEFAULT_TOOL_HARD_TIMEOUT_MS,
        };
        actor = await BotRuntime.create(deps);
        bots.set(spec.id, actor);
        // 运行时新建的容器也要落库：不落的话重启后侧栏里就没了（消息还在，只是没入口）
        // 内置页面助手会话 / worker Session 没有域表（存在性由 bot 行 + entries / 租约构成），不写 saveChat
        if (spec.id !== PAGE_ASSISTANT_CHAT_ID && spec.type !== 'worker') await store.saveChat(spec);
        // 落库之后派生值才存在（见上）：内存 spec 是这次 list 的来源，必须当场补齐
        await adoptDerived(spec);
    }
    return actor;
}

/**
 * 同名 actor 建的**在飞去重**（Work #288）：多标签页 / 多个 RPC 同时要同一个房间时
 * （chat.history / chat.sessions / chat.send …），`bots` 在 create 完成前还是空的 ——
 * 不去重就各起一份 BotRuntime.create（含全房 `chat_entries`、`maxOrderTurnOf` 全房
 * json_extract 扫描、会话快照加载）。几份重活同时压进单线程 store-worker，后面的
 * 点查（turnLookup / lastItemAtByChat 等）就只能排队等（实测 715~2200ms）。
 * 只去重还在飞的那一次，落定后不缓存（下一次照常新建）。
 */
const createBotOnce = singleFlight(
    (spec: Chat) => spec.id,
    (spec: Chat) => createBot(spec),
);

async function botOf(spec: Chat): Promise<BotRuntime> {
    const hot = bots.get(spec.id);
    if (hot !== undefined) return hot;
    return createBotOnce(spec);
}

/**
 * 账本里的一条 → 界面画的那一条（`diy.jobs.list` 的项）。
 *
 * 时间基准取**现在**：运行中的那条每次拉都该长一点（界面那个秒表靠它跳），
 * 而终态的时长就定在 `endedAt` 上 —— 两者不是一个公式，不能图省事都传 startedAt。
 */
function jobRowOf(info: ReturnType<ReturnType<typeof createJobRegistry>['list']>[number]): JobRunRow {
    const now = Date.now();
    const end = info.endedAt ?? now;
    return {
        id: info.id,
        state: info.state,
        startedAt: info.startedAt,
        ...(info.endedAt === undefined ? {} : { endedAt: info.endedAt }),
        durationMs: Math.max(0, end - info.startedAt),
        command: info.command,
        ...(info.title === undefined ? {} : { title: info.title }),
        cwd: info.cwd,
        logPath: info.logPath,
        ...(info.pid === undefined ? {} : { pid: info.pid }),
        ...(info.exitCode === undefined ? {} : { exitCode: info.exitCode }),
        ...(info.signal === undefined ? {} : { signal: info.signal }),
        ...(info.error === undefined ? {} : { error: info.error }),
        // 只报「确实没人接」：true / undefined 都不写，界面只在能报警时才多一个标记
        ...(info.delivered === false ? { delivered: false } : {}),
        ...(info.origin === undefined
            ? {}
            : {
                  origin: {
                      taskUri: info.origin.taskUri,
                      ...(info.origin.turnId === undefined ? {} : { turnId: info.origin.turnId }),
                  },
              }),
    };
}

/**
 * 压缩是一等事件：改预算前先看这行。
 *
 * 2026-11-29：**摘要成没成**必须能查。此前 `summary` / `summaryError` 只挂在内存的
 * `CompactEvent` 上（最多 10 条、重启即丢），日志里也没有这两个字段 —— 于是一个房间压缩了
 * 87 次之后，「哪几次摘要失败了」在落盘层完全查不到，只能从会话里那段文本反推。
 *
 * 落盘位置是**会话日志**（`sessions/<chat>__<bot>.jsonl` 的 `type:'compact'` 行），
 * 不是房间的 events 表：压缩只跟某个 bot 的这段会话相关，房间可能有多个 bot、各压各的。
 * 这里只负责把这行**也**打进日志（运维看 tail 时不必翻会话文件）。
 */
function logCompact(chatId: string, bot: Bot, event: CompactEvent): void {
    const before = `${event.before.entries}msgs/${event.before.chars}c`;
    const after = `${event.after.entries}msgs/${event.after.chars}c`;
    const usage = event.usage === undefined ? '' : ` usage=${event.usage.inputTokens}/${event.usage.outputTokens}`;
    const summaryChars = event.summary?.length ?? 0;
    const fields = {
        turn: event.turn,
        strategy: event.strategy,
        before,
        after,
        dropped: event.dropped,
        durationMs: event.durationMs,
        // 「这次有没有生成新摘要」与「失败原因」—— 压缩的有效性只看这两个字段
        summarized: event.summarized === true,
        ...(summaryChars > 0 ? { summaryChars } : {}),
        ...(event.summaryError === undefined ? {} : { summaryError: event.summaryError }),
        ...(event.usage === undefined ? {} : { usage }),
    };
    // 压缩账**不落这里**：它是会话级的（每个 bot 一份 `sessions/<chat>__<bot>.jsonl`），
    // 由 `TurnEngine` 自己写 `type:'compact'` 记录（见 entity-runtime/turn-engine.ts）。
    // 房间的 events 表只放「房间里发生的事」（workitem / artifact / journal），
    // 把每次压缩塞进去会让它变成运维流水，且丢掉「是哪个 bot 的会话」。
    log.info(`压缩 ${bot.name} @${chatId}`, fields);
}

/**
 * 取房间 actor：**没有就现造**（2026-12-08 懒建）。
 *
 * 为什么变了：启动时逐个房间 `new BotRuntime` 的代价是「房间数 × 每房一次会话重放」——
 * 真库 CPU profile 里 `bootstrapBots` 占启动的 **92.3%**、其中 `BotRuntime` 构造占 **90.8%**
 * （`sessionOf` 55% + `primeResumeSpend` 33.5%，两者都在重放 `.jsonl`）。
 * 而用户要的只是「把库里的列表显示出来」——列表数据全在 `store` 里，不需要 actor。
 *
 * 现在 actor 是**第一次真的要用它**（发消息 / 跑工具 / 续跑）才建。没人打开的房间
 * 一辈子不构造，会话文件一次都不读。
 *
 * 为什么允许 `chats` 比库里的房间少：`chats` 从「全部房间的真源」退化成
 * 「**已激活房间的缓存**」。真源是 `store.listChats()`。任何遍历「所有房间」的地方
 * （侧栏 / 活动帧 / 角色刷新）都不能再拿 `bots.values()` 当全集 —— 详见各调用点的注释。
 */
async function chatOf(id: string): Promise<BotRuntime | undefined> {
    const hot = bots.get(id);
    if (hot !== undefined) return hot;
    let spec = (await store.listChats()).find((chat) => chat.id === id);
    // 内置页面助手会话懒建：不靠启动期种房间，第一次真用到才落 bot 行（见 ensurePageAssistantBot）
    if (spec === undefined && id === PAGE_ASSISTANT_CHAT_ID) {
        const botId = await ensurePageAssistantBot();
        spec = { id, type: PAGE_ASSISTANT_TYPE, data: {}, botId };
    }
    // worker Session（批 11 / u42 PR-B）：不进 listChats（不进侧栏），只从租约投影出来（不落 tasks 行）
    if (spec === undefined) spec = await store.workerChatOf(id);
    /*
     * 成员得现派生（2026-12-10，`room_members` 已删）：`listChats()` 只给任务 / 项目房派生成员，
     * 工作流房的名单得由宿主按 `flow_runs` 拼 —— 直接拿库里那份当 spec，工作流房会是零成员。
     */
    return spec === undefined ? undefined : botOf(spec);
}

/** RPC 版取房间：不存在就抛（HTTP 路由那边是 json 404，这里是异常） */
async function requireBot(id: string): Promise<BotRuntime> {
    const actor = await chatOf(id);
    if (actor === undefined) throw new Error(`bot 不存在：${id}`);
    return actor;
}

/** 房间的显示名：任务标题 / 项目名（Chat 自己没有 name，见 protocol 里那段注释） */
function chatTitleOf(chat: Chat): string {
    const title = chat.data['title'];
    if (typeof title === 'string' && title !== '') return title;
    const name = chat.data['name'];
    if (typeof name === 'string' && name !== '') return name;
    // 内置页面助手没有域表（data 空）：名字取出厂简称（「页面助手」），不回退裸 id
    if (chat.type === 'assistant') return defaultBotTraitsOf(chat.type).label;
    return chat.id;
}

/** `chat.send` 的 human 来源 → `Author`（身份 / 颜色与 `HUMAN` 对齐；label 缺省用 id） */
function humanAuthorOf(source: { id: string; label?: string | undefined }): Author {
    return {
        id: source.id,
        name: source.label ?? (source.id === HUMAN.id ? HUMAN.name : source.id),
        color: HUMAN.color,
        role: 'human',
    };
}

/**
 * `chat.send` 的 MessageSource（2027-01-01，Work #336 u1）：从 RPC 上下文派生，不再由入参手传。
 * · human actor → `{ kind:'human', id:'human:<名>', label:<名>, via }`（作者 id 保持 `human:我` 口径）；
 * · bot actor → `{ kind:'bot', botId, label: bot 名字（现查 bot 身份投影） }`；
 * · 其余（client / system / 没带 header）→ 拒（不悄悄变成「人说的」）。
 */
async function messageSourceOfCtx(ctx: DiyCallContext): Promise<MessageSource> {
    const actor = actorOfCtx(ctx);
    if (actor.kind === 'human') {
        const raw = actor.id?.trim() ?? '';
        const id = raw === '' ? HUMAN.id : raw.startsWith('human:') ? raw : `human:${raw}`;
        const label = raw === '' ? HUMAN.name : raw.replace(/^human:/, '');
        return { kind: 'human', id, label, ...(ctx.via === undefined ? {} : { via: ctx.via }) };
    }
    if (actor.kind === 'bot') {
        const botId = actor.id?.trim() ?? '';
        if (botId === '') {
            throw new Error('chat.send 的 bot 身份缺少 bot id（RPC header actor.id）', {
                cause: { code: 'chat/send-actor-missing-id' },
            });
        }
        const bot = (await botIdentitiesOf(store)).find((item) => item.id === botId);
        return { kind: 'bot', botId, ...(bot === undefined ? {} : { label: bot.name }) };
    }
    throw new Error(`chat.send 需要 human / bot 身份（当前 actor=${actor.kind}）`, {
        cause: { code: 'chat/send-actor-invalid' },
    });
}

/**
 * 以某个 bot 的身份往房间发一条（`chat.send` 的 bot 分支 + `post_message` 工具的唯一实现）。
 *
 * 来源用 `EventOrigin` 落字段（`chatId` + `botId` + `name`），不写正文前缀；作者落库成来源 bot
 * （不冒充人）；`kind:'bot'` 不许 steer 进对方当前轮；`awaitRecipients:false` 不等对方跑完
 * （等到的只是「跑完了」，对方的结论并不在这里）。
 */
async function sendAsBot(input: {
    chatId: string;
    text: string;
    sourceBotId: string;
}): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
    // 目标 **按需激活**：发消息本身就要 actor 去投递，所以 chatOf 会懒建
    const target = await chatOf(input.chatId);
    if (target === undefined) return { ok: false, error: `对话 ${input.chatId} 不存在` };
    if (input.text.trim() === '') return { ok: false, error: 'bot 发的消息正文不能为空' };
    // sourceBotId 是 bot 的独立 id（≠ 对话 id）——先反查它在哪个对话、身份是什么
    const fromChatId = (await store.listBots()).find((item) => item.id === input.sourceBotId)?.domainId;
    const source = fromChatId === undefined ? undefined : await chatOf(fromChatId);
    const bot = await source?.bot();
    if (fromChatId === undefined || source === undefined || bot === undefined || bot.id !== input.sourceBotId) {
        return { ok: false, error: '这条消息的来源 bot 已不在' };
    }
    const mentions = parseMentions(input.text, await mentionTargetsOf());
    const refs = parseChatRefs(input.text, await refTargetsOf(input.chatId, [], input.text));
    const item = await target.say({
        text: input.text,
        author: { id: bot.id, name: bot.name, color: bot.color, role: 'bot' },
        ...(mentions.length === 0 ? {} : { mentions }),
        ...(refs.length === 0 ? {} : { refs }),
        // kind:'bot' —— 不许 steer 进对方的当前轮，也让人/模型看得出是另一个参与者
        kind: 'bot',
        origin: { chatId: fromChatId, botId: bot.id, name: chatTitleOf(source.spec) },
        awaitRecipients: false,
    });
    return { ok: true, messageId: item.id };
}

// ─── 启动装配：角色兜底 + 把库里的房间实例化 ────────────────────

/**
 * 启动装配。**它不种任何东西**（所以也不叫 `seed` 了，2026-11-29）。
 *
 * 改名原因：原名 `seed` 与它现在干的事不符 —— 用户看到日志里一排 `seed.chat[...]` 会以为
 * 进程还在种示例数据（实测问过「还有 seed？」）。现在打点前缀是 `bootstrap.`，装配汇总那行
 * 也从 `seed=…` 变成 `bootstrap=…`。
 *
 * **不种任何示例容器**：以前这里写死 `proj:diy` / `proj:notes` / `task:t-001` 三个常量，
 * 注释说「只在全新数据根里建」，实现却无条件把三个房间 `saveChat` 回去 —— 用户删掉的
 * 示例房间重启就复活。示例数据属于开发材料，住 `./sha.sh seed`（`scripts/seed-diy-sample.mts`），
 * 启动路径只认库。
 *
 * 角色仍然是类型级的：这里保留「全新库给三类默认人格」与「某类角色被删光就补一个」两项。
 * 后者是兜底而不是示例：类型级角色为空 ⇒ 那类房间零成员 ⇒ 派生不出人、发消息没人应答。
 * 不建「每容器一个 bot」—— 老库的 35 个 bot 已由 db.ts 的 migrateBots 折成角色。
 */
async function bootstrapBots(): Promise<void> {
    // `listChats` 只取一次：原先为「修孤儿类型」和「实例化」各读了一遍（同一份数据，两次全表）。
    const chats = await timedAsync('bootstrap.listChats', () => store.listChats(), 20);

    // 先修一遍孤儿类型：某个类型的角色被删光（手改库 / 老库迁进来的自定义类型）时，
    // 那类房间会零成员 —— 派生不出人，发消息没人应答。补一个默认角色把它救回来。

    for (const chat of chats) {
        // 成员是派生的，库里的 `room_members` 只是历史（实体级覆盖留到以后）
        const spec: Chat = chat;
        // 分段打点（账本 lag-boot）：真库实测这里是启动卡顿的全部来源，必须能按房间看耗时。
        // 房间数有限（十几个），label 带 id 不会造成高基数。
        timed(
            `bootstrap.chat[${spec.id}]`,
            () => {
                /*
                 * `saveChat` 与成员表都不在这里写了（2026-12-10，u235 步 D）：
                 * 对话的 bot 是 `chatBotIdOf` 派生的（`bots.domain_id`），没有成员表。
                 * 这一段保留只为打点（真库实测这里是启动卡顿的全部来源，得能按房间看耗时）。
                 */
            },
            20,
        );
        // ── 这里**不再构造 actor**（2026-12-08，启动慢的根因）──────────────
        //
        // 以前每个房间都会 `botOf(spec)`：`new BotRuntime` 要建 TimelineLog、恢复提问、
        // **给每个成员建 session 并重放他的 `.jsonl`**、再 `primeResumeSpend()` 重放一遍。
        // 真库 CPU profile（cpu-2026-12-08T18-47-59）：
        //   bootstrapBots 92.3% → BotRuntime 构造 90.8%（sessionOf 55% + primeResumeSpend 33.5%）
        // 一份 101MB 的会话文件被 7 个房间各读一遍，于是单房 2~5 秒、整段装配 12 秒、
        // 期间事件循环卡 3~5 秒（`[diy:lag]` 那一排）。
        //
        // 而启动期**根本不需要 actor**：侧栏要的数据全在 `store` 里，续跑也只针对
        // 少数「上次没跑完」的房间。现在 actor 由 `chatOf()` 按需懒建 ——
        // 没人打开的房间，会话文件一次都不读。
        //
        // 续跑也不在这里点火（2026-11-29 起就是）：入口在 listen 之后调 `app.resume()`。
        // 每个房间之间让出一次事件循环（2026-11-28，账本 lag-boot）：即便将来这段再长出重活，
        // 也不该一次占满事件循环。
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

/**
 * 续跑所有房间的未投递消息（`BotRuntime.recover()`）。
 *
 * 拆出来是因为**时机**：以前它在 `bootstrapBots()` 末尾、`listen()` 之前跟着跑，于是「端口还没人
 * 能连」时三个房间的续跑已经各自 await compact() → 主请求，UI 一打开看到的就是一屏
 * 429 / 压缩日志。现在由入口在 listen 成功后调（生产 `index.ts`、dev `dev.ts`）。
 *
 * **串行**（2026-11-25）：房间一个一个续，前一个跑到收尾（`recover()` 的 Promise 在
 * 那一轮结束时 resolve）再放下一个。以前一口气全排出去，房间一多就是同一秒里十几个
 * 请求撞网关（turn 180 实测：三次启动压缩 5.8s / 6.5s / 17.3s，前两次压完仍超预算）。
 * 串行的代价是「最后一个房间要等前面都跑完」—— 但这是背景活，界面在 listen 之后
 * 就已经可用，不存在“等它才看到 UI”。
 *
 * 单个房间抛错不阻断后面：`recover()` 内部已经逐条兜住，这里再兜一层房间级的。
 */
/** 已完结投递的保留期：正文留 7 天，整行留 30 天（`pruneDeliveries`） */
const DELIVERY_TEXT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERY_ROW_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 「这条未投递还算不算**上次遗留**」的窗口（2026-12-08）。
 *
 * 判据：房间最近一次产出（`entity_items` 最后一条的时刻）距今超过这个窗口，才把它算成
 * 「上次没跑完」。窗口内还有产出 ⇒ 它**此刻正在跑**，那条 `working` 是正常的在途状态，
 * 不该拿它去打扰人。
 *
 * 为什么是 2 分钟：正常一轮里工具执行、模型流式输出都可能安静一阵（长命令跑 60~90 秒很常见），
 * 而「进程死了」的特征是**再也不会有产出**。2 分钟既不会把「正在跑一条慢命令」误判成孤儿，
 * 又能在真孤儿出现后很快提示人。宁可晚 2 分钟提示，也别在正常干活时一直弹。
 */
const _RECOVERY_STALE_MS = 2 * 60 * 1000;

async function resume(): Promise<void> {
    // 先收拾已完结的投递（2026-11-28）：deliveries 现在自带正文，不清就是每句都按成员数
    // 永久留一份。只动终态（delivered / failed / cancelled），pending / working 一条不动。
    // 放在续跑之前：续跑时表已经瘦一圈。
    try {
        const { cleared, dropped } = await store.pruneDeliveries({
            clearTextBefore: Date.now() - DELIVERY_TEXT_KEEP_MS,
            dropBefore: Date.now() - DELIVERY_ROW_KEEP_MS,
        });
        if (cleared > 0 || dropped > 0) log.info('清理已完结投递', { cleared, dropped });
    } catch (error) {
        log.warn('清理投递失败（不影响启动）', { error: (error as Error).message });
    }
    /*
     * 调试产物保留期（u243）与正文仓滚动淘汰（##75）已经搬进「维护任务」（#136）：
     * 不再在续跑路径里顺手做，而是由调度器按周期在后台做（配置页看得见 / 能停 / 有记录）。
     */

    /*
     * 各房间**并发**续跑，而不是串行等。
     *
     * 为什么改（2026-12-06 实测）：`recover()` 的 Promise 要到**整轮对话跑完**才 resolve
     * （它 `await post()`，而 post 等 bot 把这一轮干完）。串行意味着：
     * 第一个房间有个待投递 → 真跑一轮几分钟 → 后面 12 个房间全在排队等。
     * 实测 `fl-01a2457a-chat` 重投时卡住，`fl-01a246dc-chat` 那条 working 投递
     * 从头到尾没被碰过 —— 队列被前面堵死，永远轮不到。
     *
     * 并发之后每房间各自推进，谁也堵不住谁。原本的「串行是为了避免同时向网关发请求
     * 导致 429」这条理由仍然成立 —— 所以并发度交给 provider 侧的限流去管，
     * 而不是用「一个房间卡住全部」这种土办法（那是拿正确性换限流）。
     *
     * 单个房间失败/超时不影响其余：recover 内部已逐条兜住，这里再兜一层房间级。
     *
     * **按 `interruptedByChat(appBootAt)` 认领房间**（#119，2026-12-16）：
     *   · 不能遍历 `bots`：actor 2026-12-08 起懒建，启动这一刻 `bots` 是空的（一个也没有）；
     *   · 也不能用 `pendingByChat()`：它把历史脏行也数进来（几天前就停掉、投递行还挂
     *     `working` 的，实测一次重启把 9 个早停会话全叫起来跑）；「上次重启断掉的」
     *     只有 `interruptedByChat(bootAt)` 分得清（与恢复清单同一份判据）。
     * 默认 `resume` 是 off（见 config.ts::resolveResume），这里只在显式 `--resume auto` 时走。
     */
    await recoverAll(await recoverTargets(await store.interruptedByChat(appBootAt), chatOf), (chatId, error) => {
        log.warn('续跑房间失败', { chatId, error: (error as Error).message });
    });
}

// 装配动作（bootstrap + 草稿清理）在 `createDiyApp` 里做：顶层语句等于「import 即启动」，
// 而 import 的时机不再由本模块决定（生产入口 / dev 入口 / bin 都可能先 import）。

// ─── 工具 ─────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
}

/**
 * 大 JSON 响应（花费分析：76k 请求 ≈ 59MB）：gzip 后 ~5MB（12×）。
 * 同一个 body 对象（readCostAnalysis 的缓存引用）的序列化 / gzip 结果用 WeakMap 复用，
 * 后续请求只发字节、不重复 stringify/gzip。accept-encoding 无 gzip 就发明文。
 */
const bigJsonCache = new WeakMap<object, { raw: string; gz: Buffer }>();
function sendBigJson(req: IncomingMessage, res: ServerResponse, status: number, body: object): void {
    let cached = bigJsonCache.get(body);
    if (cached === undefined) {
        const raw = JSON.stringify(body);
        cached = { raw, gz: raw.length > 200_000 ? gzipSync(raw, { level: 4 }) : Buffer.alloc(0) };
        bigJsonCache.set(body, cached);
    }
    if (cached.gz.length > 0 && String(req.headers['accept-encoding'] ?? '').includes('gzip')) {
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-encoding': 'gzip',
            vary: 'Accept-Encoding',
        });
        res.end(cached.gz);
        return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(cached.raw);
}

/** 读一个小 JSON 请求体（超过 64KB 直接抛；页面桥回包这类小请求用） */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
        size += buffer.length;
        if (size > 64 * 1024) throw new Error('请求体过大', { cause: { code: 'rpc/body-too-large' } });
        chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (text === '') return {};
    try {
        const parsed = JSON.parse(text) as unknown;
        return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/** 单条草稿上限：超了宁可拒（413）也不静默截断用户打的字 */
function tooLargeDraft(value: unknown): boolean {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > 256 * 1024;
}

/**
 * 新建一个角色。`primary` 缺省 = 「该类型还没有 primary」—— 第一个角色自动当默认应答，
 * 之后新建的都是候补（用户可以在角色页改）。
 */

/**
 * 行的形状：**房间骨架 + 域字段摊平**，没有 `data` 这一层（2026-12-11，u248「消除 chat」）。
 *
 * `chat.data` 是房间替域对象抄的一份快照 —— 名字 / 状态 / 编号 / 归属 / 目录的真源分别在
 * task / project / `flow_runs` 上，`listChats()` 时从域现拼出来（`flowChatData` 等），再塞进
 * `data` 这一层。UI 因此得写 `chat.data['status']` —— 读的人看不出这东西是谁说的，
 * 还容易以为房间自己存了状态。
 *
 * 现在直接摊在行上：`chat.status` / `chat.title` / `chat.projectId` ……
 * 骨架（`id` / `type` / `members`）**优先**：域字段不许覆盖它们。
 */
function domainRowOf(chat: Chat): Omit<Chat, 'data'> & Record<string, unknown> {
    const { data, ...skeleton } = chat;
    return { ...data, ...skeleton };
}

/**
 * 项目的 dir bot（批 11 / u43）：`type = 'project'` 且 `domain_id = projectId` 的活 bot。
 * Work.owner_bot_id 与 dir bot 房（= project 房，id 就是 projectId）都由它回答。
 */
async function dirBotOfProject(projectId: string): Promise<{ id: string } | undefined> {
    const rows = (await store.db
        .prepare(
            "SELECT id FROM agent_bots WHERE domain_id = ? AND deleted_at IS NULL AND type = 'project' " +
                'ORDER BY rowid ASC LIMIT 1',
        )
        .all(projectId)) as Array<Record<string, unknown>>;
    const id = rows[0]?.['id'];
    return typeof id === 'string' && id !== '' ? { id } : undefined;
}

/** Work（task）的对话房间 id：所属项目的 dir bot 房（批 11 / u43：Work 没有自己的房） */
async function workRoomIdOf(workId: string): Promise<string | undefined> {
    return (await store.workOf(workId))?.projectId;
}

/**
 * 发消息/派活的来源 bot（批 11 / u43）：Work（task）→ 它的 owner dir bot（或项目的 dir bot）；
 * 其它房间（worker Session 等）→ domain_id 指向它的那个 bot。
 */
async function senderBotIdOf(workId: string): Promise<string | undefined> {
    const work = await store.workOf(workId);
    if (work !== undefined) {
        return work.ownerBotId ?? (await dirBotOfProject(work.projectId))?.id;
    }
    return (await store.listBots()).find((item) => item.domainId === workId)?.id;
}

/**
 * 数据根（库文件所在目录）：与 entity-runtime 里的 `dataRoot` 同口径（`:memory:` 没有数据根）。
 * 用来本地派生任务目录 —— 不为它逐条问 store（见 `workRowOf`）。
 */
function dataRootOf(dbPath: string): string | undefined {
    return dbPath === ':memory:' ? undefined : dirname(resolve(dbPath));
}

/**
 * Work 行（`works.*` 回包 / `works.list` 的行形状；与旧的 `domainRowOf(taskChat)` 同形）：
 * 域字段摊平 + owner dir bot + Work 级覆盖列。
 */
async function workRowOf(
    work: {
        id: string;
        number: number;
        title: string;
        status: string;
        projectId: string;
        dir: string | null;
        closedAt: number | null;
        createdAt: number;
        updatedAt: number;
        typeId?: string | null;
        flowId?: string | null;
        flowCurrent?: string | null;
        approvalMode?: string | null;
        ownerBotId?: string | null;
        intent?: string | null;
        workerBotId?: string | null;
        fencingToken?: number;
        reviewState?: string;
        reviewRequestId?: string | null;
        reviewRevision?: number;
    },
    /**
     * works.list 批量算好的活动时间：
     *   · `undefined` = 调用方没算 → 点查一次兜底；
     *   · `null` = 批量算过、这个 Work 没有活动 → **不再逐条补查**（那是 225 次串行 store IPC）。
     */
    lastActivityAt?: number | null,
    /**
     * works.list 批量算好的 Work 级优先级投影：
     *   · `undefined` = 调用方没算 → 点查一次兜底；
     *   · `null` = 批量算过、这个 Work 没有优先级（**绝大多数 Work 都是这种**）。
     */
    priorityArg?: string | null,
): Promise<Record<string, unknown>> {
    // 任务目录是纯路径派生（dataRoot + createdAt），用不着为它逐条问 store（store 的
    // `taskDirOf` 每次还要点查整行 Work）—— 225 个 Work 串行来回一趟就是几秒的 store 队列。
    const dataRoot = dataRootOf(config.dbPath);
    const taskDir = dataRoot === undefined ? undefined : taskDirOf(dataRoot, work);
    const activityAt =
        lastActivityAt === undefined ? await store.workActivityAt(work.id) : (lastActivityAt ?? undefined);
    const priority =
        priorityArg === undefined ? (await store.priorityByWork([work.id]))[work.id] : (priorityArg ?? undefined);
    return {
        id: work.id,
        type: 'task',
        title: work.title,
        number: work.number,
        status: work.status,
        projectId: work.projectId,
        ...(work.dir === null ? {} : { dir: work.dir }),
        ...(work.closedAt === null ? {} : { closedAt: work.closedAt }),
        ...(work.typeId === undefined || work.typeId === null ? {} : { typeId: work.typeId }),
        ...(work.flowId === undefined || work.flowId === null ? {} : { flowId: work.flowId }),
        ...(work.flowCurrent === undefined || work.flowCurrent === null ? {} : { flowCurrent: work.flowCurrent }),
        ...(work.approvalMode === undefined || work.approvalMode === null ? {} : { approvalMode: work.approvalMode }),
        intent: work.intent === 'parked' ? 'parked' : 'active',
        ownerBotId: work.ownerBotId ?? null,
        createdAt: work.createdAt,
        updatedAt: work.updatedAt,
        ...(activityAt === undefined ? {} : { lastActivityAt: activityAt }),
        // Work 级优先级 = 它全部 WorkItems 的最大优先级投影（2026-12-30 Work #278；不落列）
        ...(priority === undefined ? {} : { priority }),
        ...(taskDir === undefined ? {} : { taskDir }),
        // 执行者 / 评审态（2026-12-30 执行者建模 v3：executor = worker_bot_id ?? owner_bot_id；
        // 2026-12-31 合并 worker_session_id：不再输出 workerSessionId，session 由 bot 反查
        //（works.worker.list 的执行者行带 sessionId）；不再输出 worker_status / heartbeat / expires 等生命周期字段）
        ...(work.workerBotId == null ? {} : { workerBotId: work.workerBotId }),
        ...(work.fencingToken === undefined ? {} : { fencingToken: work.fencingToken }),
        ...(work.ownerBotId == null ? {} : { ownerBotId: work.ownerBotId }),
        ...((work.workerBotId ?? work.ownerBotId) == null
            ? {}
            : {
                  executorBotId: work.workerBotId ?? work.ownerBotId,
                  executorKind: work.workerBotId != null ? 'worker' : 'owner',
              }),
        reviewState: work.reviewState ?? 'not_requested',
        ...(work.reviewRequestId == null ? {} : { reviewRequestId: work.reviewRequestId }),
        ...(work.reviewRevision === undefined ? {} : { reviewRevision: work.reviewRevision }),
    };
}

/**
 * 写一个 Work 行（`works.update` / `works.accept` / `updateDomainBot` 共用）：
 * 批 11 / u43 后 Work 没有聊天房，直接走 `store.saveWork`（不再 requireBot）。
 * `data` 只认下面这些域键（与旧 updateDomainBot 的 Chat.data 口径一致）。
 */
async function updateWorkDomain(input: {
    id: string;
    name?: string;
    data?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
    const current = await store.workOf(input.id);
    if (current === undefined) {
        throw new Error(`任务不存在：${input.id}`, { cause: { code: 'work/not-found' } });
    }
    const data = input.data ?? {};
    type WorkInput = Parameters<typeof store.saveWork>[0];
    // 别把旧 updatedAt 带进 saveWork：writeWork 里 `task.updatedAt ?? Date.now()` 会取到旧值，
    // 于是改了内容 updatedAt 也不推进（writeWork 的 sameWorkContent 只决定「是不是真变了」，
    // 时间戳本身必须由 writeWork 现盖）。
    const base: WorkInput = { ...current };
    delete base.updatedAt;
    const next: WorkInput = {
        ...base,
        ...(input.name === undefined ? {} : { title: input.name }),
        ...(typeof data['title'] === 'string' ? { title: data['title'] } : {}),
        ...(data['status'] === 'open' || data['status'] === 'closed' ? { status: data['status'] } : {}),
        ...('closedAt' in data ? { closedAt: data['closedAt'] === null ? null : Number(data['closedAt']) } : {}),
        ...('dir' in data ? { dir: data['dir'] === null || data['dir'] === '' ? null : String(data['dir']) } : {}),
        ...(typeof data['flowId'] === 'string' || data['flowId'] === null
            ? { flowId: data['flowId'] as string | null }
            : {}),
        ...(typeof data['flowCurrent'] === 'string' || data['flowCurrent'] === null
            ? { flowCurrent: data['flowCurrent'] as string | null }
            : {}),
        ...(data['approvalMode'] === 'auto' || data['approvalMode'] === 'human' || data['approvalMode'] === null
            ? { approvalMode: data['approvalMode'] as 'auto' | 'human' | null }
            : {}),
        ...(data['intent'] === 'active' || data['intent'] === 'parked'
            ? { intent: data['intent'] as 'active' | 'parked' }
            : {}),
    };
    return await workRowOf(await store.saveWork(next));
}

/** 这个对话的 bot id（`bots.domain_id = chatId` 的那行）；没有就先建一个（`ensureBot`） */
async function chatBotIdOf(chatId: string, type: string): Promise<string> {
    const own = (await store.listBots()).find((bot) => bot.domainId === chatId);
    if (own !== undefined) return own.id;
    return store.ensureBot(type, chatId);
}

/**
 * 内置「页面助手」会话的 bot（批 12 / u24）：**懒建** —— 第一次真的用到它（聊天 / 订阅校验）才落 bot 行。
 *
 * 不在启动期建：空数据根必须保持零房间零 bot（seed-boot 回归网）。
 * 它按 type=assistant 的 bot 行进入 `listChats()`（没有域表），对话进 chat_entries 落库有历史；
 * 不进会话侧栏（`chat.list` 仍投影它，客户端按 type=assistant 过滤），页面工具只注入它。
 */
async function ensurePageAssistantBot(): Promise<string> {
    const existing = (await store.listBots()).some(
        (bot) => bot.domainType === PAGE_ASSISTANT_TYPE && bot.domainId === PAGE_ASSISTANT_CHAT_ID,
    );
    const botId = await store.ensureBot(PAGE_ASSISTANT_TYPE, PAGE_ASSISTANT_CHAT_ID);
    if (!existing) {
        const initialModel = persistedDefaultModelKey();
        if (initialModel !== '') await store.setBotModel(botId, initialModel);
    }
    return botId;
}

/**
 * 角色变了 ⇒ 该类型所有房间的成员跟着换。
 *
 * 不这么做的话，新建的角色要等进程重启才出现在房间里（成员是启动时派生的），
 * 而用户刚在角色页上点了「保存」。
 */
function _refreshChatsOf(type: string): void {
    /*
     * 不落库了（2026-12-10，u235 步 D）：对话的 bot 是 `chatBotIdOf` **现派生**的，`room_members` 已退役 ——
     * 没激活的房间下次打开时自己会算，不需要提前「盖一遍库」。
     * 剩下要推的只有内存侧的 actor（名字 / 人格 / 模型改在成员**身上**）。
     */
    // 已激活的房间推内存侧（改的是**成员身上**的名字 / 人格 / 模型，不只是名单）
    for (const actor of bots.values()) {
        if (actor.spec.type !== type) continue;
        // 逐房算：每个房间的 bot 是**自己的那一个**，不能拿一个名单套所有房间
        // 2026-12-14（#73）：容器那个 bot 不随角色改名而换（botId 已定）
        // 名单没变也要推：改名 / 改人格 / 换模型都发生在成员**身上**，不是名单里
        void actor.refreshIdentities();
    }
}

function _sameMembers(left: string, right: string): boolean {
    return left === right;
}

// ─── 回包瘦身 ────────────────────────────────────────────

/**
 * `chat.history` 回包里 **tool 条目的 result 上限（字符）**。
 *
 * 2026-11-26 实测（CDP tracing + WebSocket 字节统计）：一个 6183 条的房间回包是
 * **28 MB**，其中 tool 条目占 **27.4 MB**（最长一条 9.5 MB）—— 前端 JSON.parse +
 * 渲染要 **2.9~3.3 秒**，每次切房间都重来；tracing 里就是一个匿名函数连跑 2.9s，
 * 用户点输入框得给它让路（“点输入框几秒钟”）。
 *
 * 工具输出是**过程**：时间线上看的是“跑了什么、成不成、大概什么结果”，
 * 不需要把 9.5MB 的 stdout 发到浏览器。完整原文仍在库里（`toolout/` + items），
 * 要全文从服务端取 —— 截断处会写明原文多少字，不假装这就是全部。
 *
 * **体积是「条数 × 阈值 × 编码开销」**（同日三改，每改一次都实测）：
 *   2000 字 × 5404 条 ≈ 10.7MB  → longtask 仍 2.7s
 *    400 字 × 5404 条 ≈  6.8MB  → longtask 1.9s（中文 UTF-8 是 3 字节/字，400「字符」
 *                                 在 JSON 里约 1.2KB，乘 5404 条就是 6.5MB）
 *    120 字 × 5404 条 ≈  2.0MB  → 目标
 * 一路降到 120：这里要的是「这条命令干了什么、结果开头什么样」，不是输出全文。
 * 原文一直在库里，点开看全文那件事该由一条**单独取**的接口承担，不该塞进历史回包
 *（`GET /api/tool-output?call=<itemId>` —— 外置的读文件，库内的读 `data.result`）。
 *
 * 只裁 **history 这一条路**（侧栏 / `bots.rows` 不碰它）。
 *
 * 120 与外置阈值是**同一个数字**（`TOOL_RESULT_OFFLOAD_CHARS`，2026-11-30 同源）：
 * 两边各写一份时，120 字 ~ 64KB 的输出既没落盘、又被裁掉，全文谁都取不回来
 * （账本 `tool-fulltext`）。现在「被裁的一定有 ref」。
 */
const HISTORY_TOOL_RESULT_CHARS = TOOL_RESULT_OFFLOAD_CHARS;

/**
 * 一段预览文本裁到阈值（裁了才返回，没裁返回 undefined —— 别造新对象）。
 */
function cutPreview(text: string): string | undefined {
    if (text.length <= HISTORY_TOOL_RESULT_CHARS) return undefined;
    return `${text.slice(0, HISTORY_TOOL_RESULT_CHARS)}\n…（历史里只带前 ${HISTORY_TOOL_RESULT_CHARS} 字）`;
}

/**
 * 把历史里的超大 tool 结果裁到 `HISTORY_TOOL_RESULT_CHARS`（不改变其他条目）。
 * 导出只为了能被单测钉住（它是回包体积的唯一闸门）。
 *
 * 两条路都要裁，**漏一条等于白裁**：
 *   · `data.result` —— 正文在库内（老数据 / 结构化结果）；
 *   · `data.output.preview` —— 正文在库外（2026-11-30 起 `> 120 字` 就外置，条目里
 *     **没有 result**，只剩头尾各最多 40 行 / 8000 字的预览）。只裁 result 时，这些条目
 *     每条最多驮 16KB 回包 —— 实测一个库 43086 条工具里 38625 条 >120 字，回包体积
 *     直接回到 2026-11-26 瘦身前。全文本来就能按 `output.ref` 单独取（`/api/tool-output`），
 *     预览回到 120 字是与 result 一致的行为。
 */
export function trimToolResults(items: Item[]): Item[] {
    return items.map((item) => {
        if (item.type !== 'tool') return item;
        const data = item.data;
        let next = data;
        const result = data.result;
        if (typeof result === 'string' && result.length > HISTORY_TOOL_RESULT_CHARS) {
            next = {
                ...next,
                result: `${result.slice(0, HISTORY_TOOL_RESULT_CHARS)}\n\n…（历史里只带前 ${HISTORY_TOOL_RESULT_CHARS} 字，原文 ${result.length} 字）`,
            };
        }
        const output = data.output;
        if (output !== undefined) {
            const head = cutPreview(output.preview.head);
            const tail = cutPreview(output.preview.tail);
            if (head !== undefined || tail !== undefined) {
                next = {
                    ...next,
                    output: {
                        ...output,
                        preview: { head: head ?? output.preview.head, tail: tail ?? output.preview.tail },
                    },
                };
            }
        }
        return next === data ? item : { ...item, data: next };
    });
}

// ─── 路由 ─────────────────────────────────────────────────────────

/**
 * 聊天历史**默认只发最近的这么多条**（2026-11-26）。
 *
 * 数字来源：实测每条约 1 KB（裁过 tool 结果后），6000 条的房间里 5.7 MB 的回包会让
 * 主线程一次性 parse + 渲染 2~5 秒。400 条 ≈ 400 KB，能盖住“打开就看到最近发生了什么”。
 */
const HISTORY_LIMIT = 400;

/**
 * `/api/open-directory` 允许打开的根（批 13 / u48）：
 * 数据根（含设备根）、启动工作目录、应用 / 仓库目录、静态技能目录、
 * 以及所有项目 / 任务自己的目录。
 *
 * 为什么要有这道范围闸：路径来自页面请求，不限制范围就是「任意目录打开」的入口
 * （用户 2026-12-28 拍板：只许打开数据根 / 项目目录内的路径）。
 * 技能卡「打开所在目录」的路径可能是 `~/.agents/skills/...`（全局技能）或包内内置技能，
 * 所以把它们也算作允许根。
 */
async function openDirectoryRoots(): Promise<string[]> {
    const roots: string[] = [
        config.home,
        config.deviceHome,
        config.workDir,
        config.appRoot,
        SKILLS_ROOT,
        bundledSkillsDir(),
    ];
    roots.push(...customSkillDirsForCwd(config.workDir));
    if (config.repoRoot !== null) roots.push(config.repoRoot);
    try {
        const [projects, works] = await Promise.all([store.listProjects(), store.listWorks()]);
        // dir 可能是 `~/x` 形态（项目 / 任务目录都按原样存）：先展开再当根，否则家目录下的项目全被误拒
        for (const project of projects) {
            if (project.dir === null || project.dir === '') continue;
            const dir = expandHome(project.dir);
            roots.push(dir, ...customSkillDirsForCwd(dir));
        }
        for (const work of works) {
            if (work.dir === null || work.dir === '') continue;
            const dir = expandHome(work.dir);
            roots.push(dir, ...customSkillDirsForCwd(dir));
        }
    } catch {
        // 库还没打开（极早的启动期）：只用静态根
    }
    return roots;
}

const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 批 13 / u48：本机服务的 Host / Origin 白名单 + 安全响应头（见 diy-runtime/src/local-guard.ts）。
    // 不合规直接 403，所有路由（含静态资源与 /api）一视同仁。
    if (!guardLocalRequest(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://localhost');
    // 请求耗时只按白名单路由记（httpRouteOf），原始 path 带 chatId / botId，绝不进指标。
    // 用 finish 而不是 try/finally：SSE 是长连接，只有 finish 才是「真的答完了」。
    const started = performance.now();
    res.once('finish', () =>
        recordHttpRequest(httpRouteOf(url.pathname), res.statusCode, (performance.now() - started) / 1000),
    );

    try {
        // GET /api/info —— 实例自报身份（探活判据：`app` + `home`）。端口/pid 都是缓存，
        // 「谁在监听这个端口、用哪个数据根」只有监听者自己答得准（仓库 ##328 同一现场）。
        if (req.method === 'GET' && url.pathname === '/api/info') {
            json(res, 200, info());
            return;
        }

        // 迁移闸门的探针：真 app 直接答「不用迁了」。
        // 回 404 会让浏览器控制台多两条红字 —— UI 里「console 零错误」是硬规矩，
        // 而且探针本来是正常流程的一环，不是「找不到」。
        if (req.method === 'GET' && url.pathname === '/api/migrate/state') {
            json(res, 200, { mode: 'ready' });
            return;
        }

        // ── 全局页面桥（服务端 ↔ 浏览器全局壳）：长轮询领命令 / 回传结果（批 12 / u22）──
        // 与迁移态的 /api/migrate/page/* 同一个 bridge 协议：页面侧 usePageBridge 循环 poll，
        // 服务端工具 read_page / guide_page / act_page 下发命令；多标签只给前台可见页发。
        if (req.method === 'GET' && url.pathname === '/api/page/poll') {
            const asked = Number(url.searchParams.get('timeoutMs') ?? 10_000);
            const timeoutMs = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), 20_000) : 10_000;
            const caps = (url.searchParams.get('caps') ?? '')
                .split(',')
                .map((item) => item.trim())
                .filter((item) => item !== '');
            const tabId = url.searchParams.get('tabId') ?? undefined;
            const visibleParam = url.searchParams.get('visible');
            const focusedParam = url.searchParams.get('focused');
            const activeAgoRaw = url.searchParams.get('activeAgoMs');
            const activeAgoMs = activeAgoRaw === null ? undefined : Number(activeAgoRaw);
            // 页面断开（刷新 / 关页 / StrictMode 重跑 effect abort 旧 fetch）→ 立刻把 waiter 摘掉，
            // 否则下一条命令会发给这个死连接、白等超时
            const pollAbort = new AbortController();
            res.on('close', () => {
                if (!res.writableEnded) pollAbort.abort();
            });
            const command = await pageBridge.poll(timeoutMs, caps, {
                ...(tabId === undefined ? {} : { tabId }),
                ...(visibleParam === null ? {} : { visible: visibleParam === '1' }),
                ...(focusedParam === null ? {} : { focused: focusedParam === '1' }),
                ...(activeAgoMs === undefined || !Number.isFinite(activeAgoMs) ? {} : { activeAgoMs }),
                signal: pollAbort.signal,
            });
            if (command === null) {
                res.writeHead(204, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            json(res, 200, { requestId: command.id, method: command.method, params: command.params });
            return;
        }
        // GET /api/page/status —— 页面桥诊断（哪个标签页在线 / 可见 / 有焦点 / 报了什么能力、排队与在途命令）
        if (req.method === 'GET' && url.pathname === '/api/page/status') {
            json(res, 200, pageBridge.status());
            return;
        }
        if (req.method === 'POST' && url.pathname === '/api/page/reply') {
            const body = await readJsonBody(req);
            const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : '';
            if (requestId === '') {
                json(res, 400, { error: '缺 requestId' });
                return;
            }
            const error = typeof body['error'] === 'string' ? body['error'] : undefined;
            const accepted = pageBridge.reply({
                requestId,
                ...(body['result'] === undefined ? {} : { result: body['result'] }),
                ...(error === undefined ? {} : { error }),
            });
            json(res, accepted ? 200 : 404, { ok: accepted });
            return;
        }

        // POST /api/open-directory —— 技能卡「打开目录」：平台差异只在 open-dir.ts（宿主层）
        if (req.method === 'POST' && url.pathname === '/api/open-directory') {
            let size = 0;
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
                const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
                size += buf.length;
                if (size > 8 * 1024) {
                    json(res, 413, { ok: false, reason: '请求体过大' });
                    return;
                }
                chunks.push(buf);
            }
            let body: { path?: unknown } = {};
            try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { path?: unknown };
            } catch {
                json(res, 400, { ok: false, reason: '请求体不是合法 JSON' });
                return;
            }
            if (typeof body.path !== 'string') {
                json(res, 400, { ok: false, reason: 'path 必须是字符串' });
                return;
            }
            // 批 13 / u48：只许打开数据根 / 项目目录（含技能目录）内的路径 ——
            // 路径来自页面请求，不限制范围就是「任意目录打开」的入口。
            if (!(await isPathWithinRoots(body.path, await openDirectoryRoots()))) {
                json(res, 403, { ok: false, reason: '只允许打开数据根或项目目录内的路径' });
                return;
            }
            const result = await openDirectoryOf(body.path);
            json(res, result.ok ? 200 : 400, result);
            return;
        }

        // GET /api/metrics —— 事件循环延迟快照（2026-11-26：页面慢时先看这里）。
        // 为什么单独一个端点而不是塞进 /api/info：探活每几秒打一次 info，
        // 而 lag 是排障用的低频读，混进去只会让探活回包变大。
        if (req.method === 'GET' && url.pathname === '/api/metrics') {
            json(res, 200, { lag: lagMonitor?.snapshot() ?? null });
            return;
        }

        // GET /api/health —— **一句话结论**：这台实例健不健康、慢在哪（u56）。
        //
        // 为什么不让人/bot 自己读 /metrics：Prometheus 文本是给机器扫的，判断（阈值、
        // 「数据涨了会让每轮收尾变慢」这层因果）写在指标里既难读又难改。这里给出
        // verdict + 逐条 finding（带 hint）+ 最慢的几项，bot 直接念给人听就够。
        //
        // 成本：footprint 有 15 秒缓存；slowest 直接读内存 span 环（不读盘）。
        if (req.method === 'GET' && url.pathname === '/api/health') {
            const snapshot = lagMonitor?.snapshot();
            let dbBytes: number | undefined;
            try {
                // sync-io-ok: 三次 stat（低频，人/bot 主动问健康时才走），不在事件流里。
                // **必须带上 -wal / -shm**：切了 WAL 之后主文件可以长时间很小，而真正的写入
                // 都在 wal 里 —— 只看主文件会把「库已经膨胀」报成健康。
                dbBytes = [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`].reduce(
                    (sum, file) => sum + sizeOf(file),
                    0,
                );
            } catch {
                dbBytes = undefined;
            }
            json(
                res,
                200,
                healthOf({
                    footprint: footprintOf(config.home),
                    // 快照是毫秒；healthOf 要的 `lagMs` 也是毫秒（内部再换算成秒做判据/文案）
                    ...(snapshot === undefined ? {} : { lagMs: snapshot }),
                    ...(dbBytes === undefined ? {} : { dbBytes }),
                    // 启动尖峰不算故障（见 health.ts::HealthInput.uptimeMs）
                    uptimeMs: Math.round(process.uptime() * 1000),
                    rssBytes: process.memoryUsage().rss,
                    slowest: slowestSpansOf(500),
                    // 启动风暴（u?）：最近 10 分钟被拉起几次 —— 只有启动史答得出来（见 ./boot-history）
                    restarts: await restartStats(config.home, Date.now()),
                    // 系统维护任务耗时（见 ./maintenance-stats，从调度器 lastRun/recentRuns 派生）
                    maintenance: maintenanceStatsFromTasks(
                        maintenanceScheduler?.list() ?? [],
                        WORKER_MAINTENANCE_JOB_IDS,
                    ),
                }),
            );
            return;
        }

        // GET /api/idle —— 全局「还有没有活在跑」（壳的自动更新用它判「等到轮末再退」）：
        // `{ running, queued, jobs }`，idle 判据 = running + queued 都 0（后台作业不挡重启；
        // 与 wait.idle 的 global scope 同一份 scopeActivityOf，不另算一份）。
        // 探活（/api/info）不走这里；只有更新安装前会低频轮询它。
        if (req.method === 'GET' && url.pathname === '/api/idle') {
            json(res, 200, await scopeActivityOf('global'));
            return;
        }

        // GET /api/tool-output?call=<itemId> —— 工具输出的**原文**。
        //
        // 为什么必须经过库：调用方只给条目 id（`tool-<toolCallId>`，全局唯一），路径从
        // item 里的 `data.output.ref` 取 —— **绝不接受调用方传路径**，否则客户端能枚举
        // `runs/tool/` 下任何文件（含别的房间的输出）。路径安全 + Range + HEAD 都在
        // `./tool-output-read`；这里只做「id → ref / result」这一步。
        //
        // 两种来源（2026-11-30）：
        //   · `data.output` 有值 ⇒ 正文在库外文件里（投影层只留 ref + 头尾预览）；
        //   · 否则看 `data.result` ⇒ 老数据 / 结构化结果，正文就在条目里。
        // 以前只服务第一种，第二种回 404「不在库外」—— 于是 120 字 ~ 64KB 的输出在界面上
        // 只剩一句「历史里只带前 120 字」，人核对不了 bot 当时看到了什么（账本 `tool-fulltext`）。
        if (req.method === 'GET' || req.method === 'HEAD') {
            // GET /api/reasoning?bot=<id>&turn=<n> —— 一轮里模型思考的**全文**。
            //
            // 为什么单开一只：时间线里的思考条目只存开头 400 字（投影层 `REASONING_PREVIEW_CHARS`），
            // 会话首屏不该为「人均 36% 的消息带思考」付传输代价（2026-12-13 用户：惰性加载）。
            // 全文真源是 `bot_messages`（运行时本来就得存完整消息给模型看），这里只按 bot+turn 挑出来。
            if (url.pathname === '/api/reasoning') {
                const botId = url.searchParams.get('bot') ?? '';
                const turn = Number(url.searchParams.get('turn') ?? '');
                if (botId === '' || !Number.isFinite(turn)) {
                    json(res, 400, { error: '要 bot 与 turn' });
                    return;
                }
                const parts: string[] = [];
                for (const row of await store.botMessagesOf(botId, Number.MAX_SAFE_INTEGER)) {
                    if (row.turn !== turn) continue;
                    const content = (row.message as { content?: unknown } | null)?.content;
                    if (!Array.isArray(content)) continue;
                    for (const part of content) {
                        if (part === null || typeof part !== 'object') continue;
                        if ((part as { type?: unknown }).type !== 'reasoning') continue;
                        const text = (part as { text?: unknown }).text;
                        if (typeof text === 'string' && text !== '') parts.push(text);
                    }
                }
                if (parts.length === 0) {
                    json(res, 404, { error: '这一轮没存下思考正文' });
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
                res.end(parts.join('\n\n'));
                return;
            }
            if (url.pathname === '/api/tool-output') {
                const itemId = url.searchParams.get('call') ?? '';
                const found =
                    itemId === ''
                        ? undefined
                        : (await store.itemsByIds([itemId])).find((entry) => entry.type === 'tool');
                if (found === undefined || found.type !== 'tool') {
                    json(res, 404, { error: '没有这条工具输出' });
                    return;
                }
                if (found.data.output !== undefined) {
                    await serveToolOutput({ home: config.home, req, res, ref: found.data.output.ref });
                    return;
                }
                const result = found.data.result;
                if (result === undefined) {
                    json(res, 404, { error: '这条工具没有输出正文（运行中，或失败时本就不留结果）' });
                    return;
                }
                // 非字符串（stdout/stderr 对象、图片块…）照样能看：JSON 化比「回 404」诚实
                serveInlineText({
                    req,
                    res,
                    text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
                });
                return;
            }
        }

        // GET /api/traces/recent —— **内存里**最近的 span（u10）。
        //
        // 为什么要有这条：文件出口是批处理 + 按天轮转（刚发生的要等 5s 那一批才落盘），
        // 外部后端可能没配 / 连不上 / 只采样一部分。而「刚刚这一轮跑了什么」应当立刻能读。
        //
        // ⚠️ 这些数据**不出本机**（内存 → 本机 HTTP → 本机界面），所以保留完整路径；
        // 谁要往外发，必须自己过一遍 `./redact`（见 `./span-ring` 文件头的脱敏边界）。
        // GET /api/traces/requests?chat=<chatId>&limit= —— 执行视图的「模型请求」行（DB 主源）。
        // 与 /api/traces/recent（trace span）分工：这里是花费 / token / 耗时 / 状态/收尾原因的
        // 真源（117 起逐请求落库），span 只补增量与正文构成等重详情。
        if (req.method === 'GET' && url.pathname === '/api/traces/requests') {
            const chat = url.searchParams.get('chat') ?? '';
            if (chat === '') {
                json(res, 400, { error: '缺少 chat 参数' });
                return;
            }
            const limitRaw = url.searchParams.get('limit');
            const parsed = limitRaw === null ? undefined : Number.parseInt(limitRaw, 10);
            const limit =
                parsed === undefined || Number.isNaN(parsed) ? undefined : Math.max(1, Math.min(parsed, 2000));
            json(res, 200, {
                requests: await store.reads.turnRequests({ chatId: chat, ...(limit === undefined ? {} : { limit }) }),
            });
            return;
        }

        // GET /api/cost/analysis?scope=chat|all&chat=<chatId> —— 花费分析页的数据源。
        // 逐请求行（agent_turn_requests）+ content 仓 manifest 前缀比对的缓存归因。
        // scope=all 跨房间（「全部花费」档）；scope=chat 只取这个房间。
        // summary=1：只回告警计数（输入框花费按钮的红点 / 黄点用）—— 不传整份逐请求行。
        if (req.method === 'GET' && url.pathname === '/api/cost/analysis') {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const chat = url.searchParams.get('chat') ?? '';
            if (scope === 'chat' && chat === '') {
                json(res, 400, { error: 'scope=chat 需要 chat 参数' });
                return;
            }
            try {
                const currentVersion = currentAppVersion;
                const data = await readCostAnalysis({
                    pricing: modelPricing,
                    db: store.db,
                    home: config.home,
                    scope,
                    ...(scope === 'chat' ? { chatId: chat } : {}),
                    modelConfigPath: config.modelConfigPath,
                    ...(currentVersion === '' ? {} : { appVersion: currentVersion }),
                    ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
                });
                if (url.searchParams.get('summary') === '1') {
                    /* 唯一判据 costAnomalyByChat（与状态箱 channel=cost 扫描同一份算法）；
                       标记收敛到**当前版本**（2026-12-19 用户）：升级后旧版本出的 bug 不再持续报警 */
                    const map = costAnomalyByChat(data, currentVersion, scope === 'chat' ? chat : undefined);
                    const summary = sumCostAnomaly(map);
                    json(res, 200, {
                        total: data.requests.length,
                        bug: summary.bug,
                        warn: summary.warn,
                        currentVersion,
                        currentCommit: currentBuildCommit,
                    });
                    return;
                }
                sendBigJson(req, res, 200, data);
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/cost/overview?scope=chat|all&chat=<chatId>&provider=&model=&version=&from=&to=&catField=&catValue=&regionX0=...
        // 图表视图的服务端聚合（#272 性能优化：前端不再持有全量请求行）：
        // 服务端过滤 + 聚合 + 降采样，只回 KPI / 版本 / 冷却分箱 / 几百~几千个图点；请求点列式紧凑传输。
        // version: 省略 / '__all' = 全部；'__current' = 当前版本（当前版本无请求则回落全部）；其余 = 具体版本 key。
        if (req.method === 'GET' && url.pathname === '/api/cost/overview') {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const chat = url.searchParams.get('chat') ?? '';
            if (scope === 'chat' && chat === '') {
                json(res, 400, { error: 'scope=chat 需要 chat 参数' });
                return;
            }
            try {
                const data = await readCostAnalysis({
                    pricing: modelPricing,
                    db: store.db,
                    home: config.home,
                    scope,
                    ...(scope === 'chat' ? { chatId: chat } : {}),
                    modelConfigPath: config.modelConfigPath,
                    ...(currentAppVersion === '' ? {} : { appVersion: currentAppVersion }),
                    ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
                });
                const params = parseCostViewParams((k) => url.searchParams.get(k));
                // #272 u8：未命中拆分 / 趋势的 TTL 阈值——有动态估算用估算值，没有用声明下界（5m / opencode-go 40m）
                const overview = buildCostOverview(data, params, {
                    ttlMsOf: (provider: string) =>
                        cacheTtlSourceOf(cacheTtlEstimate, provider) === 'estimated'
                            ? cacheTtlFor(cacheTtlEstimate, provider, config.compact.cacheTtlFallbackMs)
                            : cacheTtlLowerOf(provider),
                });
                // Work #350 u4：压缩触发快照（与手工压缩面板同一份）—— 费用面板的 TTL 参考线 / 当前 gap / 判定条件
                let triggers: Awaited<ReturnType<BotRuntime['compactTriggers']>>;
                if (scope === 'chat') {
                    try {
                        const base = await (await chatOf(chat))?.compactTriggers();
                        if (base !== undefined) {
                            // Work #357 u2：缓存失效多花钱（30 天按天）—— 与手工压缩面板同一份
                            const cacheWaste = await readCacheWasteOf(chat);
                            triggers = cacheWaste === undefined ? base : { ...base, cacheWaste };
                        }
                    } catch {
                        triggers = undefined; // 只读展示：拿不到就不画（不影响总览接口本身）
                    }
                }
                sendBigJson(
                    req,
                    res,
                    200,
                    triggers === undefined ? overview : { ...overview, gap: { ...overview.gap, triggers } },
                );
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/cost/requests?scope=&chat=&<同 overview 过滤>&sort=&dir=&page=&pageSize=
        // 逐请求明细：服务端过滤 + 排序 + 分页；回列式紧凑块（cols + 每列数组，去重复 key）。
        if (req.method === 'GET' && url.pathname === '/api/cost/requests') {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const chat = url.searchParams.get('chat') ?? '';
            if (scope === 'chat' && chat === '') {
                json(res, 400, { error: 'scope=chat 需要 chat 参数' });
                return;
            }
            try {
                const data = await readCostAnalysis({
                    pricing: modelPricing,
                    db: store.db,
                    home: config.home,
                    scope,
                    ...(scope === 'chat' ? { chatId: chat } : {}),
                    modelConfigPath: config.modelConfigPath,
                    ...(currentAppVersion === '' ? {} : { appVersion: currentAppVersion }),
                    ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
                });
                const params = parseCostViewParams((k) => url.searchParams.get(k));
                const rawSort = url.searchParams.get('sort') ?? '';
                const sortKey = (
                    ['at', 'chatName', 'provider', 'appVersion', 'step', 'inputTokens', 'hitRatio', 'cost', 'attr'] as const
                ).find((k) => k === rawSort) ?? 'cost';
                const sort: CostSortSpec = { key: sortKey, dir: url.searchParams.get('dir') === 'asc' ? 'asc' : 'desc' };
                const page = Number(url.searchParams.get('page') ?? '0');
                const pageSize = Number(url.searchParams.get('pageSize') ?? '50');
                json(res, 200, buildCostRequestsPage(data, params, sort, page, pageSize));
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/cost/request?scope=&chat=&id=<requestId>
        // 单条请求 + 同一轮各 step（选中详情用；少、明文回）。
        if (req.method === 'GET' && url.pathname === '/api/cost/request') {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const chat = url.searchParams.get('chat') ?? '';
            const id = Number(url.searchParams.get('id'));
            if (scope === 'chat' && chat === '') {
                json(res, 400, { error: 'scope=chat 需要 chat 参数' });
                return;
            }
            if (!Number.isFinite(id)) {
                json(res, 400, { error: '需要 id 参数' });
                return;
            }
            try {
                const data = await readCostAnalysis({
                    pricing: modelPricing,
                    db: store.db,
                    home: config.home,
                    scope,
                    ...(scope === 'chat' ? { chatId: chat } : {}),
                    modelConfigPath: config.modelConfigPath,
                    ...(currentAppVersion === '' ? {} : { appVersion: currentAppVersion }),
                    ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
                });
                const detail = buildCostRequestDetail(data, id);
                if (detail === null) {
                    json(res, 404, { error: '没有这条请求' });
                    return;
                }
                json(res, 200, detail);
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/cost/backtest?scope=chat|all&chat=<chatId>&from=&to=&provider=&model=&version=
        // 回测 tab 的筛选版本：只回 backtest（轻）；筛选条件 = 时间窗 / 供应商 / 模型 / 版本（2026-12-31 用户）。
        // 底层 readCostAnalysis 按 scope+chat 缓存，重复调只重跑回测这一小段。
        if (req.method === 'GET' && url.pathname === '/api/cost/backtest') {
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'chat';
            const chat = url.searchParams.get('chat') ?? '';
            if (scope === 'chat' && chat === '') {
                json(res, 400, { error: 'scope=chat 需要 chat 参数' });
                return;
            }
            const numParam = (key: string): number | undefined => {
                const raw = url.searchParams.get(key);
                if (raw === null || raw === '') return undefined;
                const n = Number(raw);
                return Number.isFinite(n) ? n : undefined;
            };
            const from = numParam('from');
            const to = numParam('to');
            const provider = url.searchParams.get('provider');
            const model = url.searchParams.get('model');
            const version = url.searchParams.get('version');
            const hasFilter =
                from !== undefined ||
                to !== undefined ||
                (provider !== null && provider !== '') ||
                (model !== null && model !== '') ||
                (version !== null && version !== '');
            try {
                const currentVersion = currentAppVersion;
                const data = await readCostAnalysis({
                    pricing: modelPricing,
                    db: store.db,
                    home: config.home,
                    scope,
                    ...(scope === 'chat' ? { chatId: chat } : {}),
                    modelConfigPath: config.modelConfigPath,
                    ...(currentVersion === '' ? {} : { appVersion: currentVersion }),
                    ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
                    ...(hasFilter
                        ? {
                              backtestFilter: {
                                  ...(from === undefined ? {} : { from }),
                                  ...(to === undefined ? {} : { to }),
                                  ...(provider === null || provider === '' ? {} : { provider }),
                                  ...(model === null || model === '' ? {} : { model }),
                                  ...(version === null || version === '' ? {} : { version }),
                              },
                          }
                        : {}),
                });
                json(res, 200, { backtest: data.backtest });
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        if (req.method === 'GET' && url.pathname === '/api/traces/recent') {
            const limitRaw = url.searchParams.get('limit');
            const limit = limitRaw === null ? undefined : Number.parseInt(limitRaw, 10);
            const traceId = url.searchParams.get('trace_id') ?? undefined;
            // `turn_id` 才是界面手里的那个 id（traceId 是内部的）。子 span 现在也带
            // `diy.turn.id`（见 entity-runtime 的 `tracing.ts`），所以按轮筛是一次遍历。
            const turnId = url.searchParams.get('turn_id') ?? undefined;
            // `chat` = 界面手里的房间 id（u51）：给内存环**兜底读盘**用。
            // 不传就还是纯内存口径（CLI / 别的调用方维持原样）。
            const chat = url.searchParams.get('chat') ?? undefined;
            const ring = tracing?.recentSpans;
            if (ring === undefined) {
                json(res, 200, { enabled: false, stats: null, spans: [] });
                return;
            }
            const max = limit === undefined || Number.isNaN(limit) ? undefined : Math.max(1, Math.min(limit, 1000));
            json(
                res,
                200,
                recentSpansOf({
                    home: config.home,
                    input: {
                        ...(max === undefined ? {} : { limit: max }),
                        ...(traceId === undefined ? {} : { traceId }),
                        ...(turnId === undefined ? {} : { turnId }),
                        ...(chat === undefined || chat === '' ? {} : { chatId: chat }),
                    },
                }),
            );
            return;
        }

        // GET /api/traces/inspect?turn=<turnId> —— **某一轮到底发了什么**（u31 的数据源）。
        //
        // 为什么不在内存 span 上做：内存环单条属性预算 4 KB（`span-ring.ts`），真机上一轮
        // 的 system 是 38 KB，读出来是 `<省略 4196 字节>` —— 界面上「点开看全文」就永远看
        // 不到正文。所以配比是：**指标看内存（即时、已压过），全文看这里（落盘、按需点开）**。
        //
        // 为什么不走 `traces.inspect` 那条 RPC：那个 handler 的 `home` 缺省是 `~/.diy`
        // （CLI 视角），从实例内调用会读到**另一个数据根**；这里 `config.home` 才是本实例的。
        if (req.method === 'GET' && url.pathname === '/api/traces/inspect') {
            const turnId = url.searchParams.get('turn');
            if (turnId === null || turnId === '') {
                json(res, 400, { error: '需要 turn 参数（turn-xxxx）' });
                return;
            }
            const botId = url.searchParams.get('bot') ?? undefined;
            // 可选 `seq`：只给这一步补逐条正文（界面点开某一步时才用全量 / 体量；
            // 不带 = 整轮都补，一轮几十步时是 7 MB / 8 s —— 2026-12-23 实测）。
            const seqRaw = url.searchParams.get('seq');
            const seq = seqRaw === null || seqRaw === '' ? undefined : Number(seqRaw);
            if (seq !== undefined && (!Number.isFinite(seq) || seq <= 0)) {
                json(res, 400, { error: 'seq 必须是 >=1 的整数' });
                return;
            }
            try {
                // sync-io-ok: 人在界面上点开某一行才读一次，量是当天 trace 文件（几十 MB 内）；
                // 不在请求热路径上，也不在流式循环里。真要更细再改异步。
                json(
                    res,
                    200,
                    await inspectTurn({
                        home: config.home,
                        turnId,
                        ...(botId === undefined ? {} : { botId }),
                        ...(seq === undefined ? {} : { seq }),
                    }),
                );
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/traces/raw?turn=<turnId>&seq=<n> —— **逐字节的原始请求体**（u49）。
        //
        // 与 inspect 的分工：inspect 给「结构化视图」（三段 / 分节 / 逐条，来自 span 与
        // 会话日志，正文受预算截断）；这里给**原件** —— 上游真正收到的那串字节，用来复现 / 对账。
        // 按 turnId+seq 定位，读出来先比 sha256，对不上就直说「不是原件」。
        if (req.method === 'GET' && url.pathname === '/api/traces/raw') {
            const turnId = url.searchParams.get('turn');
            const seq = Number(url.searchParams.get('seq') ?? '');
            if (turnId === null || turnId === '' || !Number.isFinite(seq) || seq <= 0) {
                json(res, 400, { error: '需要 turn（turn-xxxx）与 seq（>=1）' });
                return;
            }
            const result = await readRawRequest({ dir: join(config.home, 'log', 'request'), turnId, seq });
            json(
                res,
                result.ok ? 200 : 404,
                result.ok ? { ok: true, ...result.record } : { ok: false, reason: result.reason },
            );
            return;
        }

        // GET /api/traces/content?turn=&seq= —— 内容仓里的**分段正文**（##79）。
        //
        // 与 /api/traces/raw 的分工：raw 是旧的「一次请求存一份整包」（u49，已停写，只给历史轮次
        // 兜底）；这里是新内容仓（##75）—— 按 turn+seq 找 manifest，正文按 sha 从 blob 取。
        // 返回的 `body` 是**重组**出来的（`reconstructed: true`）：逐字节原件不再单独保存，
        // 要「复现/对账」看分段原文 + 每段 sha 就够了。
        if (req.method === 'GET' && url.pathname === '/api/traces/content') {
            const turnId = url.searchParams.get('turn');
            const seq = Number(url.searchParams.get('seq') ?? '');
            if (turnId === null || turnId === '' || !Number.isFinite(seq) || seq <= 0) {
                json(res, 400, { error: '需要 turn（turn-xxxx）与 seq（>=1）' });
                return;
            }
            // 读法只有一份（`./traces-read` 的 `stepOf`）：CLI、`api.traces.step`、这个端点都走它 ——
            // 否则「界面看到的 system」与「bot 读到的」会各有一套（真机踩过：`role: system` 与
            // `message:system` 两种形状，一种认、一种不认）。
            try {
                const result = await stepOf({ home: config.home, turnId, seq });
                json(res, result.ok ? 200 : 404, result);
            } catch (error) {
                json(res, 500, { ok: false, reason: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /api/traces/turn?turn=<turnId>[&seq=<n>] —— **一轮的全文概览**（u13）。
        //
        // 与 /api/traces/content 的分工：那个给「某一步的原文」（重组 body、逐段）；
        // 这里给「这一轮全部步」：每步的段与字节、system 的 preamble/help/vars 分节、
        // 以及「与上一步比哪几段变了」。数据同样出自正文仓 —— 只是按轮组织，
        // 省得人一步步点开（也才能看出「这一轮 system 有没有被改写」）。
        if (req.method === 'GET' && url.pathname === '/api/traces/turn') {
            const turnId = url.searchParams.get('turn');
            if (turnId === null || turnId === '') {
                json(res, 400, { error: '需要 turn 参数（turn-xxxx）' });
                return;
            }
            const seqRaw = url.searchParams.get('seq');
            const seq = seqRaw === null || seqRaw === '' ? undefined : Number(seqRaw);
            try {
                // 与 CLI `traces show` / `api.traces.turn` 同一份实现（`./traces-read`）
                json(res, 200, await readTurnOf({ home: config.home, turnId, ...(seq === undefined ? {} : { seq }) }));
            } catch (error) {
                json(res, 500, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
        }

        // GET /metrics —— Prometheus 文本（VictoriaMetrics / promtop / 外部监控读它）。
        // 与 /api/metrics 同源，但多给累计 counter 与进程/机器水位；UI 人读仍用 /api/metrics。
        if (req.method === 'GET' && url.pathname === '/metrics') {
            const text = renderPrometheus(lagMonitor, {
                home: config.home,
                launch: config.launch,
                env: config.env,
                dbPath: config.dbPath,
                // 数据体积（u56）：与 /api/health 吃同一份 15 秒缓存
                footprint: footprintOf(config.home),
                // 启动风暴：与 /api/health 同源（同一个窗口、同一份阈值）
                restarts: await restartStats(config.home, Date.now()),
                // 系统维护任务耗时（见 ./maintenance-stats）
                maintenance: maintenanceStatsFromTasks(maintenanceScheduler?.list() ?? [], WORKER_MAINTENANCE_JOB_IDS),
            });
            res.writeHead(200, {
                'content-type': 'text/plain; version=0.0.4; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(text);
            return;
        }

        // 仓库里的文档 / demo 页（产物的「文档」类）：`/repo/<仓库相对路径>`
        // 放在静态之前 —— `/repo/…` 不可能是 UI 的路由，先判少一次文件探测。
        if ((req.method === 'GET' || req.method === 'HEAD') && serveRepoFile !== undefined) {
            if (await serveRepoFile(url.pathname, res)) return;
        }

        // 静态资源 / SPA 路由：/api 之外的 GET 交给 UI 产物
        if (req.method === 'GET' && !url.pathname.startsWith('/api') && serveStatic !== undefined) {
            if (await serveStatic(url.pathname, res)) return;
        }

        json(res, 404, { error: `unknown ${req.method ?? '?'} ${url.pathname}` });
    } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
};

// ─── 装配入口（唯一） ──────────────────────────────────────────────

// `DiyAppInfo`（`/api/info` 的回包形状）已搬到 `@diy-agent/diy-runtime`（probe.ts 要它，留在 app 会成环）。
// 这里 re-export，老调用方 `import { DiyAppInfo } from './app'` 不受影响。
export type { DiyAppInfo } from '@diy-agent/diy-runtime';

export interface DiyApp {
    /** 静态资源要 await 磁盘，所以是 Promise —— 错误已在内部 try/catch 收掉，不会 reject */
    handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    /**
     * 续跑：把各房间没投递完的消息重新点着（`recover()`）。
     *
     * **必须在监听之后调**（##554 后续）：它一调就会发 LLM 请求，而在监听之前点火等于
     * 「UI 还没人能连上，模型配额已经开始烧」—— 启动顺序里最贵的这一步不该抢在门打开之前。
     */
    /** 串行续跑所有房间（拿到 Promise 是为了测试 / 优雅关闭能等它）；入口不必 await */
    resume: () => Promise<void>;
    /**
     * 系统维护任务调度器（#136）：配置页「维护任务」与定时调度的同一份真源。
     *
     * 入口在 **listen 之后**调 `maintenance.start()`（只排期，首次运行还延后几十秒）——
     * 启动那几秒不再被清理按停。测试直接装配 app 时调度器不 start，不会莫名删数据。
     */
    maintenance: MaintenanceScheduler;
    /**
     * 处理一条 HTTP upgrade（`/rpc` 归这里，返回 true；其余返回 false 交给别人 ——
     * dev 里 vite 的 HMR 也走 upgrade 通道，**不要动不是自己的 socket**）。
     */
    handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
    /** 当前 WS 连接与它们正在订阅的房间（dev app / 排查用） */
    rpcStreams: () => RpcStreamInfo[];
    info: () => DiyAppInfo;
    /**
     * 预热 api.db.query 的常驻查询子进程（入口在 listen 之后调，避免首条查询吃子进程加载成本）。
     * 幂等：已在跑就什么都不做；`close()` 会把它杀掉。
     */
    warm: () => void;
    /** 关闭所有 SSE / WS 订阅（进程退出 / dev 重启前调用；sqlite 由进程退出收尾） */
    close: () => void;
}

/*
 * 「某个成员上一轮的结局」查询器已移到 `@diy-agent/entity-runtime` 的 `createTurnLookup`
 * （`chat.list` 与 `bots.rows` 共用一份，判据在 `bot-status.ts`）。
 */

/**
 * 装配一个 diy 应用（**不监听端口**）。
 *
 * @param opts.config 运行配置（`./config` 的唯一真源）
 * @param opts.webDir 静态服务目录：`null` = 明确不要（dev 交给 vite）；`undefined` = 用 config 的
 * @param opts.port   实际监听端口（`() => server.address().port`；dev 单端口时由调用方给）
 */
/**
 * 调用链句柄（模块级，与 `decorateFetch` 同一种写法：装配期写入、请求期只读）。
 *
 * 只在 `/api/traces/recent` 里读 —— 别的地方要观测数据请走 `./trace` 的返回值。
 */
let tracing: Tracing | undefined;

/**
 * 最近的 span：先内存环、缺这个房间就读盘。
 *
 * 一份实现两个入口：HTTP `/api/traces/recent`（人看执行视图）与 `api.traces.recent`
 * （code tool / 别的 bot 做分析，u84）—— 两边口径必须一致，否则「界面卡了、bot 说没问题」。
 *
 * 内存环里**没有这个房间的 span** 时读盘（2026-12-11 真机：生产实例重启过 /
 * 被别的房间挤出 500 条窗口 → 执行视图一片空白，而盘上有 345 条）。盘上也没有才如实回答空。
 */
function recentSpansOf(opts: {
    home: string;
    input: { chatId?: string; turnId?: string; traceId?: string; limit?: number };
}): {
    enabled: boolean;
    stats: unknown;
    source: 'memory' | 'disk';
    disk?: { files: number; bytes: number; scanned: number };
    spans: readonly RecentSpanEntry[];
} {
    const ring = tracing?.recentSpans;
    if (ring === undefined) return { enabled: false, stats: null, source: 'memory', spans: [] };
    const { chatId, turnId, traceId, limit } = opts.input;
    const ringSpans = ring.recent(limit, {
        ...(traceId === undefined ? {} : { traceId }),
        ...(turnId === undefined ? {} : { turnId }),
    });
    const chatOfSpan = (span: RecentSpanEntry): string | undefined => {
        const attrs = span.attrs;
        const conversation = attrs?.['gen_ai.conversation.id'];
        if (typeof conversation === 'string' && conversation !== '') return conversation;
        const chatAttr = attrs?.['diy.room.id'];
        return typeof chatAttr === 'string' && chatAttr !== '' ? chatAttr : undefined;
    };
    if (chatId === undefined || chatId === '') {
        return { enabled: true, stats: ring.stats(), source: 'memory', spans: ringSpans };
    }
    const ofChat = ringSpans.filter((span) => chatOfSpan(span) === chatId);
    if (ofChat.length > 0) return { enabled: true, stats: ring.stats(), source: 'memory', spans: ofChat };
    const fromDisk = recentSpansFromDisk({
        files: DEFAULT_FILES,
        maxBytes: TRACE_DISK_MAX_BYTES,
        home: opts.home,
        chatId,
        limit: limit ?? DEFAULT_LIMIT,
    });
    return { enabled: true, stats: ring.stats(), source: 'disk', disk: fromDisk.stats, spans: fromDisk.spans };
}

/**
 * 内存 span 环里最慢的几项（u56）—— 「慢在哪」的那一半。
 *
 * 为什么从环里取而不是读盘：人在界面上问「现在为什么慢」时要的是立刻的答案；
 * 环里已经有最近 500 条会话 span，按 duration 排一下就够。真要看全文再点进「执行」视图。
 */
function slowestSpansOf(limit: number): SlowItem[] {
    const ring = tracing?.recentSpans;
    if (ring === undefined) return [];
    const spans = ring.recent(limit);
    const items: SlowItem[] = [];
    for (const span of spans) {
        // 容器 span（turn / step）的时长 = 它包含的那些步之和，永远最"慢"，
        // 却指不出任何可行动的东西 —— 判据与 `/api/health` 共用 `health.ts` 的那一份，
        // 免得两处列表各写一份、慢慢漂移。
        if (isContainerSpan(span.name)) continue;
        const ms = typeof span.duration_ms === 'number' ? span.duration_ms : 0;
        if (ms <= 0) continue;
        const brief = span.attrs?.['diy.tool.brief'];
        items.push({
            name: span.name,
            ms,
            ...(span.at === undefined ? {} : { at: span.at }),
            ...(span.trace_id === undefined ? {} : { traceId: span.trace_id }),
            ...(typeof brief === 'string' && brief !== '' ? { brief } : {}),
        });
    }
    items.sort((a, b) => b.ms - a.ms);
    return items.slice(0, 5);
}

/**
 * 文件大小（不存在 / 读不了 = 0）。同步是**故意的**：它只在人/bot 主动问健康时走，
 * 一次三个 stat、不在事件流上；异步化只会让端点多一个 async 却拿不到确切数。
 */
function sizeOf(file: string): number {
    try {
        return statSync(file).size; // sync-io-ok: /api/health 每次最多三次 stat，低频、不在事件流里
    } catch {
        return 0;
    }
}

/**
 * 「系统现在忙不忙」判据（维护任务调度器用，见 ./maintenance 文件头）。
 *
 * 两条任中一条就算忙：事件循环刚被卡过（>1s），或机器 load 高（load1 > 核数 × 1.5）。
 * 命中时调度器延后再试（最多几次，不会永远不跑）；真跑起来也是分片 + pause。
 */
function systemBusy(): boolean {
    const snap = lagMonitor?.snapshot();
    if (snap !== undefined && snap.max > 1000) return true;
    const [load1 = 0] = loadavg();
    const cores = cpus().length === 0 ? 1 : cpus().length;
    return load1 > cores * 1.5;
}

export async function createDiyApp(opts: {
    config: DiyConfig;
    webDir?: string | null | undefined;
    port?: () => number | null;
    /**
     * 包在模型请求最底层 fetch 外面的装饰器（缺省不装）—— **只给 dev 的故障注入用**
     * （`./dev-chaos`：造 429 / 断流 / 首包长尾，验重试与「重试中」那一行）。
     *
     * 生产入口永远不传：不传时一条 `decorateFetch` 都不会进到 `BotRuntimeDeps`，
     * 与改动前逐字节相同（见 `providers.ts::modelOf` 的同名参数）。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
    /**
     * dev 的故障注入器本身（只给 RPC 面用：`diy.dev.chaos.*`）。
     *
     * 为什么把「注入器」和「装饰器」分开传：装饰器是**稳态**（每个房间构造时读一次），
     * 而注入器的剧本是**运行时可变**的（面板上一点就换）。两个都从 dev 入口来，
     * 但一个进了房间装配、一个只挂在 RPC 上 —— 混成一个参数会让「谁依赖谁」看不出来。
     */
    devChaos?: DevChaos;
    /** 上下文 / 缓存混沌故障注入器（dev 入口才传；生产 undefined） */
    contextChaos?: ContextChaos;
    /**
     * 调用链句柄（缺省 = 没装 tracing）。
     *
     * 为什么要传进来（u10）：`/api/traces/recent` 要读**内存里**最近那些 span。
     * 入口在 `createDiyApp` 之前就装好了 tracing（日志的 trace_id 靠它），
     * 所以句柄在那时已经存在 —— 与其在 app 里再造一个模块级单例，不如显式传。
     */
    tracing?: Tracing;
}): Promise<DiyApp> {
    // 本 app 的启动时刻：恢复清单与自动续跑只认**早于它**的账（见模块级 `appBootAt`）
    appBootAt = Date.now();
    // opencode-go 套餐限额 meter（按账号缓存 60s）：只读、零 token 成本（#240 调研 §3.B）
    const goUsage = new GoUsageMonitor();

    config = opts.config;
    // 工作形式 + 工作流目录（全局配置 `<home>/flow/`）：读盘（旧 flows.json 首次读自动拆目录 + .bak）
    flowsConfig = (await readFlowCatalog(config.home)).catalog;
    flowSettings = await readFlowSettings(config.home);
    // flow-loop 配置（默认自动挡开启）：形状 / 缺省归 @diy-agent/flow-loop 的归一函数
    flowLoopSettings = normalizeFlowLoopSettings(await readFlowLoopConfig(config.home));
    // 通用 MCP 客户端（`<home>/mcp.json`）：没配置就不连任何东西；连接放后台（失败只 warn，不挡启动）
    void mcpHub?.close();
    mcpHub = await openMcpHub({ home: config.home, log });
    void mcpHub.start();
    // 版本 / commit 读不到或非法 → 抛错拒绝启动（2026-12-20：构建版 version 含 stamp+commit，每次构建可区分）
    const identity = await buildIdentityOf(config.appRoot);
    currentAppVersion = identity.version;
    currentBuildCommit = identity.commit;
    tracing = opts.tracing;
    /*
     * span 一结束就推给它所属的会话（u32）——界面订阅那条房间流即可，**不必每 2 秒轮询**。
     *
     * 为什么推：轮询有 2 秒延迟（监控要实时），而每次轮询自己又带一条 rpc span ——
     * 既是噪音又是上一轮「把要看的挤出去」的元凶（`span-ring.ts` 的 `keep` 只是挡灾，
     * 根治是不再制造那批请求）。
     *
     * 路由用 `gen_ai.conversation.id`：它就是房间 id（`proj:diy` 那种）。没有会话身份的
     * span（rpc / 后台作业）不推——它们本来也不进账本。`keep` 已经先挡过一次，这里再判
     * 一次是因为**这条通道有别人在听**（聊天界面）：多余的帧都算打扰。
     */
    if (tracing !== undefined) {
        tracing.recentSpans.setOnEntry((entry) => {
            const chatId = entry.attrs?.['gen_ai.conversation.id'];
            if (typeof chatId === 'string' && chatId !== '') broadcast(chatId, { kind: 'trace', span: entry });
        });
    }
    /*
     * 「上次还有没跑完的」清单：**同一实例内可重复读**（算一次、缓存住、谁问都给同一份）。
     *
     * 为什么不再「给一次就清空」（2026-12-23 用户报）：旧写法第一次 `recovery.list` 后
     * `recoveryServed = true`，之后同实例一律给空 —— 实测（2026-12-23 10:02:36 迁移态重启）
     * 前端在 10:03:10.6 拉过一次（233ms 成功）把清单拿走，之后页面重建 / 刷新 / 另一标签页
     * 再拉全是空，横条就再也没出现在人眼前。
     * 改成结果缓存：只读 SQL 不重复跑，清单不会丢；「只提示一次」交给界面按指纹
     * （`bootAt` + 房间 ids）记 —— 同一份清单处理过（跳过 / 已恢复）就不再弹，
     * 重启换了 `bootAt` 的新清单才重新提示。
     *
     * **放在这里不放在模块级**：模块级是“进程”，而一个进程里可能起多个 app
     * （测试就是如此，前一个实例把缓存吃掉、后一个就永远看不到清单）。
     */
    let recoveryListCache: {
        bootAt: number;
        chats: Array<{ id: string; title: string; messages: number; idleMs?: number }>;
    } | null = null;
    // 装饰器（故障注入）**必须在建任何房间之前**落进模块级变量：
    // 房间是惰性装配的，而 `botOf` 在 `seed()` 里就会跑（比 handlers 还早）。
    // 原始请求体（u49）：数据根下按天落 zstd 多帧，页面「原始」页签按 turnId+seq 取回
    rawRequestDir = join(config.home, 'log', 'request');
    // 2026-12-21 用户：混沌测试 prod 也可用，不再控制环境 —— 入口没传就自己建一份，
    // 装饰器缺省也接上 devChaos.decorate（没注入时是恒等装饰器）
    devChaos = opts.devChaos ?? createDevChaos();
    contextChaos = opts.contextChaos ?? createContextChaos();
    decorateFetch = opts.decorateFetch ?? devChaos.decorate;
    // null 与 undefined 是两件事：null = 「我明确不要静态服务」（dev 的页面来自 vite），
    // undefined = 「按配置来」（生产）。写成 `??` 会让 dev 在 build/prod/web 存在时**悄悄**
    // 拿到上一轮的旧壳子 —— 那种 bug 只能靠肉眼分辨「为什么改了 UI 没变」。
    /**
     * 装配分段计时（启动只发生一次，所以**每段都记**，不像 `timed` 只记超阈值的）。
     *
     * 为什么需要它（2026-11-28，账本 lag-boot）：用户报的 5875ms 卡顿，日志里
     * `[diy:lag]` 行早于 `[diy:boot]` 行 —— 卡在装配期，但装配里同步重活有好几处
     * （openStore 的迁移+全库自检、bootstrap 的全房间重写），光看 lag 行只能证明「卡了」，
     * 答不出「哪一段卡的」。这里逐段计时，装配结束打一行汇总，同时进 op 指标
     * （`op="boot.<阶段>"`），vmui 上能看历史趋势。
     */
    const bootTimings: Array<{ stage: string; ms: number }> = [];
    const bootStage = <T>(stage: string, fn: () => T): T => {
        const started = performance.now();
        try {
            return fn();
        } finally {
            const ms = performance.now() - started;
            bootTimings.push({ stage, ms });
            recordDuration('diy_op_duration_seconds', [`boot.${stage}`], ms / 1000);
        }
    };
    const bootStageAsync = async <T>(stage: string, fn: () => Promise<T>): Promise<T> => {
        const started = performance.now();
        try {
            return await fn();
        } finally {
            const ms = performance.now() - started;
            bootTimings.push({ stage, ms });
            recordDuration('diy_op_duration_seconds', [`boot.${stage}`], ms / 1000);
        }
    };

    // 仓库根拿得到才开这条路由：发布形态（npm 包）没有仓库，产物文档本来就打不开
    serveRepoFile =
        config.repoRoot === null
            ? undefined
            : bootStage('repo-files', () => createRepoFileHandler(config.repoRoot as string));
    serveStatic = await bootStageAsync('static', () =>
        createStaticHandler(opts.webDir === null ? undefined : (opts.webDir ?? config.webDir)),
    );
    // 事件循环延迟监控（./loop-lag）：从装配开始记，`/api/metrics` 读快照。
    // 重复装配（测试 / dev 重建）先把上一个停掉，不然会留两个采样器。
    // 日志出口走 appLog（本进程不直接碰 console，见 ./log）。
    lagMonitor?.stop();
    void cpuProfileWatch?.stop();
    // 卡顿归因（./profile-watch）：**默认关**（2026-12-24 生产实测）。
    // 它每 30s 轮转一次 Profiler.start/stop，在真机进程里每次阻塞 ~0.5-1.7s（
    // 保存的 cpuprofile 热点就是 node:inspector 的 post；日志上的 lag 尖峰与 30s 节拍严丝合缝），
    // 监控自己成了卡顿源（凌晨安静时段每小时 40~50 次 lag≥500ms 大多来自它）。
    // 排障要抓卡顿栈时再显式 `DIY_CPU_PROFILE=1` 打开（单次排查用完即关）。
    cpuProfileWatch =
        process.env['DIY_CPU_PROFILE'] === '1'
            ? startCpuProfileWatch({
                  dir: join(config.home, 'log', 'profile'),
                  log: (line) => log.warn(line),
              })
            : undefined;
    lagMonitor = startLoopLag({
        log: (line) => log.warn(line),
        onLag: (lagMs, meta) => cpuProfileWatch?.markLag(lagMs, meta.cpuRatio),
    });
    // 启动自检（u56）：数据根已经超预算就在启动行直说一句，别等人发现「越来越慢」。
    // 只 warn 一次、不阻塞、不删数据 —— 删数据要人拍板（预算见 `./health` 的 DATA_BUDGETS）。
    try {
        const bootHealth = healthOf({
            footprint: footprintOf(config.home, { refresh: true }),
            rssBytes: process.memoryUsage().rss,
        });
        if (bootHealth.verdict !== 'ok') log.warn(`[health] ${healthLine(bootHealth)}`);
    } catch {
        // 自检失败不影响启动
    }
    // 来源定时刷新：启动先拉一次（ETag 命中很便宜），之后每 6 小时；失败只 warn（不炸）
    stopSnapshotRefresh?.();
    stopSnapshotRefresh = startSourcesRefresh(config.modelDir, DEFAULT_INTERVAL_MS, (line) => log.warn(line));
    configureSlowLog((line) => log.warn(line));
    bots = new Map();
    pageBridge = createPageA11yBridge();
    subscribers = new Map();
    activityFeed.reset();
    watchWiring?.stop();
    watchWiring = undefined;
    costNoticeWatch?.stop();
    costNoticeWatch = undefined;
    alertLedger = new AlertLedger();

    await mkdir(config.home, { recursive: true });
    // 慢查询埋点阈值可用环境变量临时调低（排障用：`DIY_DB_SLOW_MS=0` 让每条查询都出 span）。
    // 缺省 10ms —— 一次请求里几百条点查都在 1ms 内，全开会把 trace 淹掉。
    const slowDbMs = Number.parseInt(process.env.DIY_DB_SLOW_MS ?? '', 10);
    try {
        store = await bootStageAsync('openStore', () =>
            openAsyncStore(config.dbPath, {
                // 装配点按配置选 isolated / inline（u11）：isolated = sync Store 跑子进程，慢 SQL 不卡主线程
                isolated: config.dbMode === 'isolated',
                dbTracing: { slowMs: Number.isNaN(slowDbMs) ? DEFAULT_SLOW_DB_MS : Math.max(0, slowDbMs) },
                onLedgerChange: scheduleLedgerChange,
                onWorkerChange: scheduleWorkerChange,
                onWorkerWarn: (message, meta) => log.warn(message, meta ?? {}),
            }),
        );
    } catch (error) {
        // 打不开最常见的两种原因是「被占着」与「迁移失败」：前者在这里说清是谁
        const holders = describeDbHolders(dbHoldersOf(config.dbPath, process.pid));
        if (holders !== undefined) {
            log.error(
                `[db] 打不开 ${config.dbPath}：被 【${holders}】 占着 —— 关掉那个进程，或换一个数据根（--home）`,
                { dbPath: config.dbPath, holders },
                error,
            );
        }
        throw error;
    }
    // 批 24：任务级工作流一次性回填（老 type → task.flow_id / 批打勾态 → current / 删 type 列；幂等）
    await bootStageAsync('backfillFlowWorkLevel', () =>
        backfillFlowWorkLevel(store.db as unknown as FlowBackfillDb, { home: config.home, catalog: flowsConfig }),
    );

    /*
     * 启动时先探一次写锁（用户 2026-12-10 选 wal+holder）：**先说清，而不是撞到才说**。
     *
     * WAL 下读不挡写，只剩「另一个写者」这一种会真撞；而它可能来自另一个实例 / 命令 / 脚本。
     * 探测用 `busy_timeout = 0` 的空事务（立刻返回，不阻塞启动），拿到占用者就报 pid。
     */
    {
        const probe = await probeWriteLock(store.db, config.dbPath);
        const who = describeDbHolders(probe.holders);
        if (probe.held) {
            log.error(`[db] 写锁被占着：${who ?? '占用者查不到（lsof 没给结果）'} —— 写入会等到 5 秒后失败`, {
                dbPath: config.dbPath,
                holders: probe.holders.map((holder) => holder.pid),
            });
        } else if (who !== undefined) {
            log.warn(`[db] 这份库同时被另一个进程开着：${who} —— WAL 下读写不互阻，但它长时间写时这里会等 5 秒`, {
                dbPath: config.dbPath,
                holders: probe.holders.map((holder) => holder.pid),
            });
        }
    }

    // 模型粘性（2026-12-15）：升级前建的会话没有自己的模型快照，用当时的缺省补上（只补 NULL 行）
    const filledModels = await bootStageAsync('backfillBotModels', backfillBotModels);
    if (filledModels > 0) log.info(`[model] 给 ${String(filledModels)} 个老会话补写了当前缺省模型`);

    const taskFlowIdOf = async (workId: string): Promise<string | null> => (await store.workOf(workId))?.flowId ?? null;
    /**
     * 模板改版后：绑这条流的 Work 里，只有**当前阶段在新模板里已经不存在**的才置待评估。
     * 当前阶段还在（改标题 / 改提示 / 后面增删或重排阶段）→ 保留游标，不丢进度。
     */
    const reassessWorksOfFlow = async (flowId: string, actor: DiyActor = { kind: 'system' }): Promise<void> => {
        const flow = flowsConfig.flows.find((item) => item.id === flowId);
        if (flow === undefined) return;
        const taskRows = await store.listWorks();
        for (const taskRow of taskRows) {
            if ((taskRow.flowId ?? null) !== flowId) continue;
            const current = taskRow.flowCurrent ?? null;
            if (current === null || current === ASSESS_STAGE) continue;
            const orphan = !flow.steps.some((step) => step.id === current);
            if (!orphan) continue;
            await store.saveWork({ ...taskRow, flowCurrent: ASSESS_STAGE });
            await store.appendFlowEvent({
                workId: taskRow.id,
                at: Date.now(),
                kind: 'switch',
                from: current,
                to: ASSESS_STAGE,
                flowId,
                by: actor.kind,
                reason: '模板阶段已失效',
            });
        }
    };
    /**
     * task 启用工作 / 换流：游标置待评估（不清历史事件）。
     * 启用工作（prev === null）也必须走这段：避免 null 被当成「走完」。
     */
    const switchWorkFlow = async (
        workId: string,
        prevFlowId: string | null,
        nextFlowId: string | null,
        actor: DiyActor = { kind: 'client' },
    ): Promise<void> => {
        if (prevFlowId === nextFlowId) return;
        if (nextFlowId === null) return;
        const work = await store.workOf(workId);
        if (work === undefined) return;
        const current = work.flowCurrent ?? null;
        if (current === ASSESS_STAGE) return;
        await store.saveWork({ ...work, flowCurrent: ASSESS_STAGE });
        await store.appendFlowEvent({
            workId,
            at: Date.now(),
            kind: 'switch',
            from: current,
            to: ASSESS_STAGE,
            flowId: nextFlowId,
            by: actor.kind,
            reason: prevFlowId === null ? '启用工作' : '切换工作流',
        });
    };
    /**
     * 2027-01-01（Work #274 u5）：操作者来自 RPC wire 上下文（header），不再由入参手传；
     * 事件 `by` 落真实调用者（human / bot / system / client）。
     */
    const moveWorkFlowByActor = async (
        workId: string,
        action: 'advance' | 'skip' | 'reject' | 'assess',
        opts: { target?: string; reason?: string },
        actor: DiyActor,
    ): Promise<WorkRecord & { flowView: FlowView }> => {
        const moved = await store.moveWorkFlow(workId, action, { ...opts, by: actor.kind }, { catalog: flowsConfig });
        const events = await store.listFlowEvents(workId);
        return {
            ...moved.work,
            flowView: flowView(flowsConfig, moved.work.flowId ?? null, moved.flowCurrent, events),
        };
    };
    /**
     * 验收鉴权（2026-12-25 过渡期）：人参与挡只收 actor.kind === 'human'。
     * 判据写在入口方法定义里（tool / RPC 走同一道）：原来 RPC 一律当 human，bot 走 run_code 就能绕过。
     */
    const assertAcceptActor = async (workId: string, actor: DiyActor): Promise<void> => {
        const work = await store.workOf(workId);
        const mode = await approvalModeOfWork(work);
        if (mode === 'human' && actor.kind !== 'human') {
            throw new Error('当前是「人参与」挡：验收只能由人点（调用者 actor 不是 human）', {
                cause: { code: 'agent/approval-human-required' },
            });
        }
    };

    const boardOf = async (workId: string) => workItemBoard(await store.listWorkItems(workId));

    /**
     * 短 TTL + 单飞（in-flight 复用）的读投影缓存。
     *
     * 为什么要有（#263 性能排查）：`queuedByChat` / `pendingAsksByChat` / `unreadByChat`
     * 是**全局聚合**（`unreadByChat` 要逐房间 200+ 次 seek，约 10~16ms），但每个侧栏
     * RPC 都要它们：`chat.list` 一次、`workerLeases.list` 一次。项目页 BotSideColumn 对每个
     * Work 各发一次 workerLeases.list（实测 135 次）→ 这三条各跑 135 遍（~3.6s store-worker
     * 纯 SQL，整个 store 队列被堵死，页面与其它请求一并等）。1s TTL 的迟滞没人看得出来
     * （界面本身 2.5~6s 轮询），却把同一秒内的重复降成一次。失败不缓存，下一问重新算。
     */
    const cachedProjection = <T>(fn: () => Promise<T>, ttlMs = 1000): (() => Promise<T>) => {
        let entry: { at: number; promise: Promise<T> } | undefined;
        return () => {
            if (entry !== undefined && Date.now() - entry.at < ttlMs) return entry.promise;
            const promise = fn();
            const current = { at: Date.now(), promise };
            entry = current;
            // 失败不缓存：挂一个只清缓存的 rejection 处理器（不吞原 promise 的 reject）
            void promise.then(undefined, () => {
                if (entry === current) entry = undefined;
            });
            return promise;
        };
    };
    /** 侧栏各处共用的三条库存投影（`chat.list` / `workerLeases.list` 同源，见 `cachedProjection`） */
    const queuedByChatCached = cachedProjection(() => store.queuedByChat());
    const pendingAsksByChatCached = cachedProjection(() => store.pendingAsksByChat());
    const unreadByChatCached = cachedProjection(() => store.unreadByChat());

    /**
     * 「某个成员上一轮的结局」查询器 —— **全进程一份、带 5s 缓存**（2026-11-26）。
     *
     * `chat.list` 与 `bots.rows` 每隔 1.5~6 秒都要这一份数据，每次重建要跑两条全表
     * json 分组（实测 529ms + 39ms）；三个 agent 在跑时它们几乎不停地跑，同连接的
     * 其他请求（chat.load / 点击后的 RPC）只能排队。缓存的理由与 TTL 取舍见
     * `createCachedTurnLookup` 的注释。
     */
    const lookupTurn = createCachedTurnLookup(store, 5000, Date.now, {
        // 只给真查库那一次计时（命中和搭 pending promise 的等待者不记）：
        // 旧写法包住整个 turnOf，store 一排队，同一份查询的每个等待者各落一条
        // `[diy:slow] turnLookup`（实测 1130 条 / 33 分钟，全是同一批等待者）。
        onLookupMs: (ms) => recordTimed('turnLookup', ms),
        // TTL 错开（#309）：一次 chat.list / worker 活动会一口气缓存上百个 (房间, bot)，
        // 不错开的话它们同一毫秒到期、下一轮同时未命中 → 上百条点查一起涌进 store 队列。
        // 按 key 把到期时刻摊开：基础 TTL 5s + 0~4s 的错开偏移（同「上一轮结局」的迟滞取舍）。
        staggerMs: 4000,
    });
    const turnOf = (chatId: string, botId: string) => lookupTurn(chatId, botId);

    // 作业账本要在 `bootstrapBots()` / 首个房间之前建好：`botOf` 装配工具时要用它。
    // 根目录 `<home>/log/job/runs`：与其余运行产物同根，清 home 就清干净。
    jobs = bootStage('jobs', () =>
        createJobRegistry({
            rootDir: join(config.home, 'log', 'job', 'runs'),
            // 作业起停也要推活动：作业不属于任何房间流，标题栏那颗「作业 N」靠它亮；
            // 另外逐条给变状态的 run 发 `job:<id>` 变更（wait.watch / wait.op 等作业用）
            onChange: () => {
                publishJobChanges();
                broadcastActivity();
            },
            // 房间已删 / 成员已退 → 回报 false：账本把结局记成 `delivered:false`（盘上 `done.json`
            // 的 `notified:false`），全局面板据此标「结局无人接」。用 `?.` 静默丢弃等于让这条活跑完
            // 之后没人知道 —— 那正是用户报的「逃逸」之一。
            onDone: async (event, owner) => {
                const actor = bots.get(owner.chatId);
                if (actor === undefined) {
                    log.warn('job 结束通知无人接收：房间已不存在', { chatId: owner.chatId, runId: event.run.id });
                    return false;
                }
                return actor.notifyJobDone(owner, event);
            },
        }),
    );

    // 定时唤醒（Work #330 u5）：默认规则探针（查 DB，无变化不唤醒）；持久化在 `<home>/timers.json`
    timerManager = await bootStageAsync('timers', async () => {
        const manager = createTimerManager({
            fingerprintOf: async (chatId) => {
                // 房间存在性（与 rpc 订阅的 hasChat 同一份判据）—— 不存在就不给设（manager 会报 timer/unknown-room）
                const known =
                    chatId === PAGE_ASSISTANT_CHAT_ID ||
                    (await store.workerChatOf(chatId)) !== undefined ||
                    (await store.workOf(chatId)) !== undefined ||
                    (await store.listChats()).some((chat) => chat.id === chatId);
                if (!known) return undefined;
                return roomFingerprintOf(store.db as unknown as TimerDbLike, chatId);
            },
            wake: async (record, info) => {
                const actor = await chatOf(record.chatId);
                if (actor === undefined) {
                    log.warn('定时器唤醒无人接收：房间不存在', { timerId: record.id, chatId: record.chatId });
                    return;
                }
                const what =
                    info.changes.length === 1 && info.changes[0] === 'probe=none'
                        ? '到点提醒（probe=none，未走规则探针）'
                        : `检测到变化（${describeFingerprintChanges(info.changes)}）`;
                const label = record.label === undefined ? '' : `「${record.label}」`;
                const text =
                    `【定时器】${label}${what}，请复查房间状态（timer ${record.id}，第 ${String(info.tick)} 次探针` +
                    `${record.everyMs === undefined ? '' : '，重复中'}）。`;
                await actor.say({
                    text,
                    author: TIMER_AUTHOR,
                    kind: 'system',
                    awaitRecipients: false,
                    notify: { kind: 'timer', text },
                });
            },
            load: () => readTimersFile(config.home),
            save: (file) => writeTimersFile(config.home, file),
            log: (level, text, data) => (level === 'warn' ? log.warn(text, data ?? {}) : log.info(text, data ?? {})),
        });
        try {
            await manager.restore();
        } catch (error) {
            // 坏文件的 timers.json 不能挡启动（startup-nonblocking）：记一行，按空表起
            log.warn('timers.json 读取失败（定时器按空表启动）', {}, error);
        }
        return manager;
    });

    /*
     * Work 评审 / 回执服务（Work #281：没有 delegation —— 评审就是 Work 的状态）装配。
     * 真源：work_works.review_state（当前态）+ work_events（历史 / 回执）。
     */
    {
        const service = createWorkReviewService({
            store,
            notifyParent: async ({ work, text }) => {
                await notifyWorkQuiet({ workId: work.id, text, tag: '回执' });
            },
            notifyChild: async ({ work, event, text, quiet }) => {
                // worker_session_id 已删（2026-12-31）：session 由 worker bot 反查（单 session）
                const workerBotId = work.workerBotId;
                if (workerBotId === null || workerBotId === undefined) return;
                const workerSessionId = await store.sessionOfBot(workerBotId);
                if (workerSessionId === null) return;
                if (quiet) {
                    await notifyWorkQuiet({ workId: workerSessionId, text, tag: '回收（只留痕）' });
                    return;
                }
                const parentBotId = await senderBotIdOf(work.id);
                if (parentBotId === undefined) {
                    log.warn('Work 指令找不到父 bot，退化 quiet 系统条目', { workId: work.id, event: event.eventId });
                    await notifyWorkQuiet({ workId: workerSessionId, text, tag: '指令（降级）' });
                    return;
                }
                const sent = await sendAsBot({ chatId: workerSessionId, text, sourceBotId: parentBotId });
                if (!sent.ok) {
                    log.warn('Work 指令唤醒式投递失败，退化 quiet 系统条目', {
                        workId: work.id,
                        workerSessionId,
                        error: sent.error,
                    });
                    await notifyWorkQuiet({ workId: workerSessionId, text, tag: '指令（降级）' });
                }
            },
            onConcluded: async ({ work }) => {
                const workerBotId = work.workerBotId;
                if (workerBotId === null || workerBotId === undefined) return;
                const workerSessionId = await store.sessionOfBot(workerBotId);
                if (workerSessionId !== null) {
                    bots.get(workerSessionId)?.stop();
                }
            },
        });
        workReviewService = service;
    }

    // flow-loop（上层监督 / 恢复，批 25 / P0-3）装配：默认自动挡开启，见 mountFlowLoopSupervisor 头注
    mountFlowLoopSupervisor(turnOf);
    // Work #325 u2：每次启动把最新内置 skill 同步到 `<diyhome>/.agents/skills/`（内容相同不重写；
    // 用户改过的内置 skill 会被覆盖回包内版本；Windows 上带重试的原子覆盖写）。
    await bootStageAsync('installSkills', () =>
        installBundledSkills({
            home: config.home,
            roots: [join(config.appRoot, 'skills'), bundledSkillsDir()],
            version: currentAppVersion,
        }),
    );
    await bootStageAsync('bootstrap', bootstrapBots);

    // work_steps 扫描器（Work #283 试验；独立于 flow-loop）：放 bootstrap 后，等房间 / chatOf 就绪再首扫
    mountWorkStepsLoop();
    // 观测巡检装配（Work #338 u5）：只装配 —— Watcher / 规则 / alerts / metrics / 通知都在 ./watch-wiring
    watchWiring = mountWatchWiring({
        store,
        context: () => ({ catalog: flowsConfig, approvalMode: flowSettings.approvalMode }),
        alertLedger: () => alertLedger,
        broadcastActivity: () => broadcastActivity(),
        onWake: (gapMs, at) => reconcileAfterWake(gapMs, at),
        runningOf: async (chatId, botId) => {
            const hot = bots.get(chatId);
            return hot !== undefined && (await hot.runningBots()).includes(botId);
        },
        activityAtOf: (chatId, botId) => {
            const hot = bots.get(chatId);
            const row = hot?.progressFacts().find((fact) => fact.botId === botId);
            return row === undefined ? undefined : Date.now() - row.fact.idleMs;
        },
        turnOf: (chatId, botId) => turnOf(chatId, botId),
        executorActivityOf: async ({ sessionId, botId }) => {
            const hot = bots.get(sessionId);
            const running = hot !== undefined && (await hot.runningBots()).includes(botId);
            const queued = (await store.queuedByChat())[sessionId] ?? 0;
            const outcome = (await turnOf(sessionId, botId))?.outcome;
            return buildExecutorActivity({ running, queued, outcome });
        },
        workRoomIdOf: (workId) => workRoomIdOf(workId),
        workRoomRunningOf: (workId) => (bots.get(workId)?.progressFacts().length ?? 0) > 0,
        workLinkOfChat: async (chatId) => {
            const direct = await store.workOf(chatId);
            if (direct !== undefined) {
                return {
                    workId: direct.id,
                    workNumber: direct.number,
                    workTitle: direct.title,
                    projectId: direct.projectId,
                };
            }
            const worker = await store.workerBySession(chatId);
            if (worker === undefined) return undefined;
            const work = await store.workOf(worker.workId);
            if (work === undefined) return undefined;
            return {
                workId: work.id,
                workNumber: work.number,
                workTitle: work.title,
                projectId: work.projectId,
            };
        },
        log: (level, text, data) => (level === 'warn' ? log.warn(text, data ?? {}) : log.info(text, data ?? {})),
    });
    watchWiring.start();
    costNoticeWatch = mountCostNoticeWatch({
        store,
        analyze: async () => {
            const data = await readCostAnalysis({
                pricing: modelPricing,
                db: store.db,
                home: config.home,
                scope: 'all',
                modelConfigPath: config.modelConfigPath,
                ...(currentAppVersion === '' ? {} : { appVersion: currentAppVersion }),
                ...(currentBuildCommit === '' ? {} : { buildCommit: currentBuildCommit }),
            });
            return { data, currentVersion: currentAppVersion };
        },
        broadcastActivity: () => broadcastActivity(),
        log: (level, text, data) => (level === 'warn' ? log.warn(text, data ?? {}) : log.info(text, data ?? {})),
    });
    costNoticeWatch.start();
    startCacheTtlRefresh();

    // 对话框草稿的 owner 是 synthetic scope（`dlg:<用途>:<chatId>`）：删项目时已级联，
    // 剩下的（用户再也不打开那个对话框 / 房间 id 早就换掉）靠 TTL 收，别让库只增不减。
    const prunedDialogs = await bootStageAsync('pruneDrafts', () =>
        store.pruneDraftOwners('dlg:', Date.now() - DIALOG_DRAFT_TTL),
    );
    if (prunedDialogs > 0) log.info('清掉过期对话框草稿', { count: prunedDialogs });

    /**
     * diy 的**命令面**（RPC）：浏览器侧唯一的 API（REST 已删，只剩 `/api/info` 探活）。
     *
     * handler 直接复用路由里的同一套领域操作，不再经过 req/res —— 错误用异常表达，
     * 由 rpc 传输层转成错误帧（HTTP 那边是 4xx/5xx）。
     */
    type DiyHandlers = HandlersOf<typeof diyApi>;

    /**
     * 模块自报的 **UI RPC**（`<namespace>.ui.*`）：依赖倒置的装配点。
     *
     * 契约与「数据 → 面板语义」的映射归各模块（如压缩包的 `compact.ui.contextPanel`），
     * 宿主这里只做两件事：① 把数据端口（store / actor / turn requests）注入模块的工厂；
     * ② 把每个贡献通用地挂上（`bindDiyApi` 里 `uiRpcMountOf` + `withUiRpcs` 给 apiHelp）。
     * 加新模块的 UI RPC = 往这个数组里放一块，不改 `diyApi` 的域清单。
     */
    const uiRpcPieces: readonly UiRpcPiece[] = [
        createCompactUiRpc({
            sessionsOf: async (chatId) => (await requireBot(chatId)).sessionsInfo(),
            estimateOf: async (chatId, botId, options) => (await requireBot(chatId)).compactEstimate(botId, options),
            requestRowsOf: (chatId, limit) => store.reads.turnRequests({ chatId, limit }),
        }),
    ];

    /** diy 的完整契约树 = 手写的 `diyApi` + 各模块自报的 UI RPC（run_code 与 apiHelp 同一份） */
    const fullApi = withUiRpcs(diyApi, uiRpcPieces);

    /**
     * 附件库（懒建一次）：`<home>/blobs`。
     *
     * 与 entity-runtime 里 `defaultAttachmentReader` 写的是同一个路径 —— 上传落这里、
     * 模型侧从这里读。分叉过一次就等着「能上传但模型看不着」那种怪事。
     */
    let blobStore: ReturnType<typeof createBlobStore> | null = null;
    const blobs = (): ReturnType<typeof createBlobStore> => {
        blobStore ??= createBlobStore({
            maxBytes: DEFAULT_MAX_BYTES,
            hashLimit: DEFAULT_HASH_LIMIT,
            root: join(config.home, 'blobs'),
        });
        return blobStore;
    };

    /**
     * 只读查库口（`api.db.query`，2026-12-18）：查询跑在 tinypool 的常驻子进程里（见 `./db-query-runner`），
     * 单条超时 → 杀 worker 重起 —— 2026-12-21 事故：主线程同步跑大表 LIKE 全表扫，事件循环卡死十几分钟。
     * 不传 `store.db` 复用主连接 —— 写库的主连接一旦设 query_only 会连带影响业务写。
     */
    const dbQuery = createDbQueryRunner(config.dbPath);

    /*
     * 系统维护任务（#136）：把「清理 / 淘汰」这类维护活从启动路径里搬出来，做成配置页里
     * 看得见、能启停、有固定周期的后台任务（契约见 ./maintenance 文件头）。
     *
     * 这里只注册与装配，**不 start** —— 入口在 listen 之后调 `app.maintenance.start()`，
     * 而 start 也只排期（首次运行延后 initialDelayMs），启动那几秒不再被清理按停。
     * 重的那两条（执行内容清理、正文仓滚动淘汰）在独立子进程里跑（./maintenance-worker），主进程循环一点不停。
     */
    // 正文仓配置（content.json）当参数缺省：已有配置文件的人升级后不改变当前行为
    const contentCfg = await loadContentConfig(config.home);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const maintenance = createMaintenanceScheduler({
        deferMs: DEFAULT_DEFER_MS,
        deferLimit: DEFAULT_DEFER_LIMIT,
        busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
        keepRuns: DEFAULT_KEEP_RUNS,
        home: config.home,
        isBusy: systemBusy,
        log: {
            info: (message, meta) => log.info(message, meta),
            warn: (message, meta) => log.warn(message, meta),
        },
        tasks: [
            {
                id: 'retention-content-sweep',
                title: '执行内容清理',
                desc: '按保留策略清业务库里过期会话的 reasoning / tool 行与盘上 tool 输出（重活；在独立子进程里跑）',
                doc: {
                    summary:
                        '清「已不活跃会话」的历史执行内容（reasoning / tool 行与盘上 tool 输出）。当前会话（agent_session_messages.retired_at IS NULL）永不碰——即使任务关闭了，也可能被转回来继续聊；只动过期的旧东西，幂等可重复跑。',
                    targets: [
                        "表 chat_entries（按 chat_id）：删 type='reasoning' 的行（该会话归档即清）；删 type='tool' 的行（归档 / 关闭后再过「tool 保留天数」才清）。",
                        "表 agent_session_messages：只改 retired_at IS NOT NULL 的历史行——从 message JSON 的 content[] 里剥掉 type='reasoning' 的 part、删顶层 reasoning_content 键（当前会话行原样不动）。",
                        "归档判据：work_works.status = 'closed'，或最后活动（chat_entries.at / agent_session_messages.at / work_works.updated_at）距今超过「归档空闲天数」。",
                        '磁盘：<home>/runs/tool/<日期>/<chatId>/ 整个目录（该 chat 的 tool 行到期时一起删）；<home>/toolout/*.txt（旧路径，mtime 超过「tool 保留天数」天）。',
                        '不动：当前会话（retired_at IS NULL）、活跃会话、未到期的行 / 文件。',
                    ],
                    example:
                        "例：task-abc 已 closed、closed_at 在 40 天前；tool 保留天数=30 → 它的 chat_entries 里 type='reasoning' 行立即删，type='tool' 行在关闭满 30 天后删，runs/tool/2026-10-01/task-abc/ 目录一起删。\n例：task-xyz 开着但 45 天没任何活动（归档空闲天数=30）→ 按归档处理：清它时间线上的 reasoning / tool 行；但它 agent_session_messages 里的当前会话一行不改，只有 retired_at 非空的历史行剥掉 reasoning part。\n例：昨天还在聊的会话 → 不动。",
                },
                defaultIntervalHours: config.retention.sweepIntervalHours,
                initialDelayMs: 2 * 60 * 1000,
                params: [
                    {
                        key: 'archiveIdleDays',
                        label: '归档空闲天数',
                        unit: '天',
                        default: config.retention.archiveIdleDays,
                        min: 1,
                    },
                    {
                        key: 'toolKeepDays',
                        label: 'tool 保留天数',
                        unit: '天',
                        default: config.retention.toolKeepDays,
                        min: 0,
                    },
                ],
                run: (ctx) =>
                    runRetentionSweepInWorker({
                        home: config.home,
                        dbPath: config.dbPath,
                        policy: {
                            archiveIdleDays: ctx.params['archiveIdleDays'] ?? config.retention.archiveIdleDays,
                            toolKeepDays: ctx.params['toolKeepDays'] ?? config.retention.toolKeepDays,
                            sweepIntervalHours: config.retention.sweepIntervalHours,
                        },
                        signal: ctx.signal,
                        onProgress: (text) => ctx.progress(text),
                    }),
            },
            {
                id: 'debug-log-prune',
                title: '调试产物清理',
                desc: '按时间清 log/profile 与 log/request 里超过保留期的文件',
                doc: {
                    summary:
                        '按时间清两类事后排查用的调试文件（只删文件，不动数据库）。超过保留天数的删；文件名认不出日期的一律留着。',
                    targets: [
                        '目录 <home>/log/profile/：文件名形如 cpu-<YYYY>-<MM>-<DD>T<hh>-<mm>-<ss>…cpuprofile，按文件名里的本地时间判，早于「保留天数」的删。',
                        '目录 <home>/log/request/：按天分片的 <YYYY-MM-DD>.jsonl.zst 与 <YYYY-MM-DD>.idx.jsonl，该天 00:00 早于「保留天数」的整天删。',
                        '不动：其它目录、认不出日期的文件名、数据库表。',
                    ],
                    example:
                        '例：保留天数=7、今天 2026-12-18 → 删掉 cpu-2026-12-10T… 及更早的 profile、2026-12-10.jsonl.zst / .idx.jsonl 及更早的日期文件；2026-12-11 起留着。\n例：README.md / notes.txt 这种认不出日期的文件不动。',
                },
                defaultIntervalHours: 24,
                params: [{ key: 'keepDays', label: '保留天数', unit: '天', default: DEBUG_LOG_KEEP_DAYS, min: 1 }],
                run: async (ctx) => {
                    const keepDays = ctx.params['keepDays'] ?? DEBUG_LOG_KEEP_DAYS;
                    const pruned = await pruneDebugLogs({ home: config.home, keepMs: keepDays * DAY_MS });
                    const mb = Math.round(pruned.bytes / 1024 / 1024);
                    return {
                        summary:
                            pruned.removed === 0
                                ? '无需清理（没有超过保留期的调试产物）'
                                : `删掉 ${String(pruned.removed)} 个文件（${String(mb)} MB）`,
                        stats: { removed: pruned.removed, bytes: pruned.bytes },
                    };
                },
            },
            {
                id: 'content-store-evict',
                title: '正文仓滚动淘汰',
                desc: '按体积预算滚动淘汰旧日期的请求正文、清久未引用的 blob（今天永远不删）',
                doc: {
                    summary:
                        '给「请求正文仓」做体积预算：超预算就按整天从旧到新整份淘汰，并清掉很久没被读写的 blob。今天永远不删；不动数据库。',
                    targets: [
                        '计入体积：<home>/content/requests/<YYYY-MM-DD>.jsonl.zst（每请求一条 manifest 的 zstd 帧）与同目录 <day>.idx.jsonl（明文索引）；旧路径 <home>/log/request/<day>.jsonl.zst 与 <day>.idx.jsonl 一并计入。',
                        '淘汰规则：上述文件总字节 >「体积预算」时，取非今天的最旧日期，整天删掉那两个文件，删到 ≤ 预算为止。',
                        'blob：<home>/content/blobs/<sha前2位>/<sha>.zst（正文 / 附件的内容寻址块）——文件 mtime 超过「blob 保留天数」天没被读写就删。',
                        '不动：当天的请求文件（哪怕今天自己超预算也只 warn）；预算内的日期一天都不删；数据库表。',
                    ],
                    example:
                        '例：体积预算=5 GB，content/requests + log/request 合计 6.2 GB → 从最旧一天起整份删（如 content/requests/2026-11-03.jsonl.zst + 2026-11-03.idx.jsonl），删到 ≤5 GB 停；今天的文件不删。\n例：blob 保留天数=7 → content/blobs/ab/abcd….zst 超过 7 天没被读写就删；最近写过的留着。\n例：合计 3.8 GB（预算内）→ 无需淘汰（什么都没删）。',
                },
                defaultIntervalHours: 6,
                params: [
                    {
                        key: 'maxGB',
                        label: '体积预算',
                        unit: 'GB',
                        default: Math.round((contentCfg.maxBytes / 1024 ** 3) * 100) / 100,
                        min: 0.1,
                    },
                    {
                        key: 'blobKeepDays',
                        label: 'blob 保留天数',
                        unit: '天',
                        default: contentCfg.blobKeepDays,
                        min: 1,
                    },
                ],
                run: (ctx) => {
                    const maxGB = ctx.params['maxGB'] ?? contentCfg.maxBytes / 1024 ** 3;
                    const blobKeepDays = ctx.params['blobKeepDays'] ?? contentCfg.blobKeepDays;
                    return runContentStoreEvictInWorker({
                        home: config.home,
                        config: {
                            maxBytes: Math.max(1, Math.round(maxGB * 1024 ** 3)),
                            minDays: contentCfg.minDays,
                            blobKeepDays,
                        },
                        signal: ctx.signal,
                        onProgress: (text) => ctx.progress(text),
                    });
                },
            },
            {
                id: 'worktree-checkpoint',
                title: 'worktree 半成品快照',
                desc: '给未提交的 worktree 落 wip(checkpoint) 提交（防半成品长期躺在工作区丢；不 push）',
                doc: {
                    summary:
                        '扫各项目仓库的 <repo>.worktrees/*：有未提交改动的做一次 wip(checkpoint) 提交（快照，不 push）；干净的 / 正在 rebase·merge·cherry-pick 中间态 / index.lock 在（worker 正在做 git 操作）的跳过。只动 worktree，不碰主仓工作树。',
                    targets: [
                        '目录 <项目目录>.worktrees/<标识>/（各 project 的 dir；dir 为空的跳过）：只动 worktree。',
                        '判据：git status --porcelain 非空 → git add -A + git commit --no-verify -m "wip(checkpoint): 自动快照未提交改动（<本地时间+偏移>）"。',
                        '跳过：干净 / rebase·merge·cherry-pick·revert·bisect 中间态 / index.lock 在 / commit 失败（记 reason，不打断其它 worktree）。',
                        '不 push、不改 main、不删分支。',
                    ],
                    example:
                        '例：worker 在 332-dev-chain 里改了 3 个文件还没提交 → 到点自动落一个 wip(checkpoint) 提交；worker 照常继续改 / 提交 / push（PR 前可 squash 掉）。\n例：干净 worktree → 跳过（reason=clean）；正在 rebase → 跳过（reason=in-progress:rebase-merge）。',
                },
                defaultIntervalHours: 0.5,
                initialDelayMs: 3 * 60 * 1000,
                run: async (ctx) => {
                    const projects = await store.listProjects();
                    const repoDirs = [
                        ...new Set(
                            projects
                                .map((project) => project.dir)
                                .filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== '')
                                .map((dir) => expandHome(dir)),
                        ),
                    ];
                    const results: Array<{ worktree: string; committed: boolean; files: number; reason?: string }> = [];
                    for (const repoDir of repoDirs) {
                        if (ctx.signal.aborted) break;
                        ctx.progress(`检查 ${repoDir}.worktrees`);
                        results.push(...checkpointRepoWorktrees(repoDir));
                    }
                    const committed = results.filter((result) => result.committed);
                    const files = committed.reduce((sum, result) => sum + result.files, 0);
                    return {
                        summary:
                            committed.length === 0
                                ? `无需快照（扫了 ${String(results.length)} 个 worktree，没有未提交改动）`
                                : `给 ${String(committed.length)} 个 worktree 落 wip(checkpoint) 提交（共 ${String(files)} 个文件）`,
                        stats: {
                            repos: repoDirs.length,
                            worktrees: results.length,
                            committed: committed.length,
                            files,
                        },
                    };
                },
            },
        ],
    });
    maintenanceScheduler = maintenance;

    const bindDiyApi = (server: ChannelServerBinding): void => {
        /*
         * ── 域自己的建 / 改 / 删（2026-12-11，u248「消除 chat」）──
         *
         * 这三件事以前挤在 `chats.create / update / remove` 里，入参还要带
         * `type: 'task' | 'project'` —— 一个泛型「建房」接口同时管两种域对象，
         * 正是「房」这层壳的语言。现在入口按域分开（`works.*` / `projects.*`），
         * 这段是它们共用的那部分：建行 + 建 bot + 建会话，改名，删（项目连带子任务）。
         */
        const createDomainBot = async (input: {
            type: 'task' | 'project';
            name: string;
            data?: Record<string, unknown>;
        }): Promise<Omit<Chat, 'data'> & Record<string, unknown>> => {
            const { type, name } = input;
            const projectId = input.data?.['projectId'];
            // 归属校验的**权威在 store**（`writeWork` 拿库判断，缺了或指向不存在的项目都抛）。
            // 这里留一道只为一件事：在建房**之前**就拦掉，别先落下 entity / bots 行再失败
            // （那会留下一个没有房间的空实例）。所以判据必须与 store 一致 —— 查库，不是查内存表。
            if (
                type === 'task' &&
                (typeof projectId !== 'string' || (await store.projectOf(projectId)) === undefined)
            ) {
                throw new Error('建任务需要有效的 projectId（任务必须有归属）');
            }
            const id = newEntityId(Date.now());
            if (type === 'project') {
                /*
                 * project bot 必须绑定目录（迁移 156）：先落项目行（带 dir），ensureBot 才能从
                 * work_projects.dir 拿到 root_dir。缺目录在这里就拦。
                 */
                const dir = typeof input.data?.['dir'] === 'string' ? input.data['dir'].trim() : '';
                if (dir === '') {
                    throw new Error('建项目必须绑定目录（dir 不能为空）', {
                        cause: { code: 'agent/project-dir-required' },
                    });
                }
                await store.saveProject({
                    id,
                    name,
                    dir,
                    workSpecId:
                        typeof input.data?.['workSpecId'] === 'string' && input.data['workSpecId'] !== ''
                            ? input.data['workSpecId']
                            : null,
                    createdAt: Date.now(),
                });
            }
            // 建房即建 bot（2026-12-09）：每个房间一个，颜色 / 人格取该类型的出厂值，
            // 不再有「先建角色模板、房间从模板派生成员」那一步
            const botId = await store.ensureBot(type, id);
            // 模型粘性（2026-12-15）：新会话把 defaultModel 当时的值抄进自己这一行，
            // 以后改缺省不影响它（否则「改缺省 = 连老会话一起改」）。
            const initialModel = persistedDefaultModelKey();
            if (initialModel !== '') await store.setBotModel(botId, initialModel);
            const spec: Chat = {
                id,
                type,
                // 容器名跟着容器走：任务的标题 / 项目的名字都在 data 里
                data: type === 'task' ? { status: 'open', title: name, ...input.data } : { name, ...input.data },
                botId: await chatBotIdOf(id, type),
            };
            await store.saveChat(spec);
            await botOf(spec);
            // 回包与 `chat.list` **同一个形状**（域字段摊平、没有 `data`）——
            // 否则调用方要按「哪条命令」决定读 `chat.data.number` 还是 `chat.number`（2026-12-11 u248）
            return domainRowOf((await store.listChats()).find((chat) => chat.id === id) ?? spec);
        };

        // 模块级口子：delegation 的 spawnChild 复用同一份建房逻辑（不另写第二份）
        createChildWorkImpl = createDomainBot;

        const updateDomainBot = async (input: {
            id: string;
            name?: string;
            data?: Record<string, unknown>;
        }): Promise<Record<string, unknown>> => {
            // 批 11 / u43：Work（task）没有聊天房 / actor，直接写 work_works 行；项目仍走 actor.update
            if ((await store.workOf(input.id)) !== undefined) return await updateWorkDomain(input);
            const actor = await requireBot(input.id);
            // 容器的名字落在自己的键上：任务叫 title，项目叫 name
            const namePatch =
                input.name === undefined ? {} : { [actor.spec.type === 'task' ? 'title' : 'name']: input.name };
            await actor.update(
                input.name === undefined && input.data === undefined ? {} : { data: { ...namePatch, ...input.data } },
            );
            // 项目行回包与 chat.list 同形（含短编号 number，Work #274 u8）
            if (actor.spec.type === 'project') {
                const fresh = (await store.listChats()).find((chat) => chat.id === input.id);
                if (fresh !== undefined) return domainRowOf(fresh);
            }
            return domainRowOf(actor.spec);
        };

        const removeDomainBot = async (input: { id: string }): Promise<{ id: string; deleted: string[] }> => {
            // 批 11 / u43：Work（task）没有房间 / actor —— 按域行直删；项目仍连带子 Work（查 tasks 表）
            const work = await store.workOf(input.id);
            const project = work === undefined ? await store.projectOf(input.id) : undefined;
            if (work === undefined && project === undefined) {
                throw new Error(`bot 不存在：${input.id}`, { cause: { code: 'work/not-found' } });
            }
            /*
             * 级联删子 Work：**查库，不查 `chats`**（2026-12-08 懒建；批 11 / u43 起 task 也不在 listChats 里了）。
             * 未激活的子任务不在 `chats` 里，只遍历它会漏删 —— 那些任务会变成
             * 「项目没了、任务还在」的孤儿。
             */
            const victims =
                project !== undefined
                    ? [
                          input.id,
                          ...(await store.listWorks()).filter((row) => row.projectId === input.id).map((row) => row.id),
                      ]
                    : [input.id];
            for (const chatId of victims) {
                bots.get(chatId)?.stop();
                bots.delete(chatId);
                await store.deleteChat(chatId);
                broadcast(chatId, { kind: 'done' });
            }
            return { id: input.id, deleted: victims };
        };

        /** 项目 id → 项目目录（文档挂载 / 任何按项目读写目录的域共用）；没目录就报一句人话 */
        const projectDirOfId = async (projectId: string): Promise<string> => {
            const project = await store.projectOf(projectId);
            if (project === undefined) throw new Error(`项目不存在：${projectId}`);
            const dir = project.dir ?? '';
            if (dir === '') {
                throw new Error(`项目「${project.name}」没有目录（dir 未设），不能配文档挂载`);
            }
            return dir;
        };

        /** WorkItem首行短描述（事件文案里用；太长截断） */
        const briefWorkItem = (text: string): string => {
            const line = (text.split('\n')[0] ?? '').trim();
            return line.length > 40 ? `${line.slice(0, 40)}…` : line;
        };

        /**
         * 人点了WorkItem / 批的收口按钮（验收、取消、删除）→ 两件一起做：
         *   ① 落一条**房间可见的操作事件**（`kind` system 卡；模型侧落 `notify` 段）；
         *   ② 记一条上下文变化来源（`signalContext`）→ 下一步 updates 里对应单元带 `causes`。
         *
         * 为什么两件一起（2026-12-27 用户裁）：「事件点击后显示为一个操作事件，然后作为 context
         * 变化来源一起投递到 user message」。只改 store 的话，模型要到 diff 那步才知道变了，
         * 且分不清是「人点的」还是别的什么触发的。
         */
        const announceWorkItemAction = async (input: {
            workId: string;
            text: string;
            kind: string;
            paths: readonly string[];
        }): Promise<void> => {
            // Work 没有自己的房间 —— 人的操作公告落到所属 dir bot 房（2026-12-28 u80 去聚焦后不再有门禁）
            const roomId = await workRoomIdOf(input.workId);
            if (roomId === undefined) return;
            const chat = await chatOf(roomId);
            if (chat === undefined) return;
            try {
                await chat.sayEvent({ text: input.text, kind: input.kind });
                for (const path of input.paths) chat.signalContext({ path, cause: input.text });
            } catch {
                /* 事件 / 信号是旁路：房间不在 / 写失败都不该把人点的操作弄成失败 */
            }
        };

        /**
         * Work 级验收 / 归档核心（2026-12-28 u74；Work #276 起 `works.accept` 与 auto 挡自动验收**共用**）：
         * done WorkItem 全收成 closed + Work 归档（close）。
         * 前置：无 open WorkItem、flow 走完（无 flow 或 current=null）、无在办委派（执行租约 active；
         * 评审 pending 但执行者已终态不算在办 —— 判据与 flow-loop 的 isOpenWorker 同一份）。
         */
        /** 验收 / 打回这类动作的 journal 作者（bot → 它的 id；human → human；system → system） */
        const journalWriterOfActor = (actor: DiyActor): string => actorKeyOf(actor);
        const acceptWorkCore = async (
            workId: string,
            actor: DiyActor,
            note?: string,
        ): Promise<Record<string, unknown>> => {
            await assertAcceptActor(workId, actor);
            const work = await store.workOf(workId);
            if (work === undefined) {
                throw new Error(`任务不存在：${workId}`, { cause: { code: 'work/not-found' } });
            }
            if (work.status === 'closed' || work.closedAt !== null) {
                return {
                    ok: true,
                    status: 'closed',
                    alreadyClosed: true,
                    workItemIds: [],
                    work: await workRowOf(work),
                };
            }
            const workItems = await store.listWorkItems(workId);
            if (workItems.length === 0) {
                throw new Error('这个 Work 还没有 WorkItem（没有可验收的产出）', {
                    cause: { code: 'work/empty' },
                });
            }
            const openItems = workItems.filter((item) => item.status === 'open');
            if (openItems.length > 0) {
                throw new Error(`还有 ${String(openItems.length)} 条 WorkItem 是 open（未标 done）：不能验收 Work`, {
                    cause: { code: 'work/open-items' },
                });
            }
            const flowEvents = await store.listFlowEvents(workId);
            const view = flowView(flowsConfig, work.flowId ?? null, work.flowCurrent ?? null, flowEvents);
            const flowError = flowGateError(view);
            if (flowError !== undefined) {
                throw new Error(flowError, { cause: { code: 'work/flow-incomplete' } });
            }
            // 「在办」判据（2026-12-30 执行者建模 v3）：Work open 且（执行者会话 activity running/queued
            // 或 review_state=pending）—— 不能写成 worker_bot_id 非空（派了 worker 但没在跑、也没交审不算在办）。
            const executor = await store.executorOfWork(workId);
            const executorSessionId = executor?.sessionId ?? null;
            let executorRunning = false;
            let executorQueued = 0;
            if (executor !== undefined && executorSessionId !== null) {
                const hot = bots.get(executorSessionId);
                executorRunning = hot !== undefined && (await hot.runningBots()).includes(executor.botId);
                executorQueued = (await queuedByChatCached())[executorSessionId] ?? 0;
            }
            if (
                isOpenWorker({
                    reviewState: work.reviewState ?? 'not_requested',
                    running: executorRunning,
                    queued: executorQueued,
                })
            ) {
                throw new Error('还有在办的执行者（执行者会话在跑 / 有待审评审）：不能验收 Work', {
                    cause: { code: 'work/active-worker' },
                });
            }
            // 归档 blocker（Work #283 试验）：没 done/cancelled 的 step 挡验收（flow-loop 自动挡 / 人工验收同一道门）
            const blockingSteps = (await store.listWorkSteps(workId)).filter((step) => isStepBlockingWork(step));
            if (blockingSteps.length > 0) {
                throw new Error(
                    `还有 ${String(blockingSteps.length)} 条步骤未完成（${blockingSteps
                        .map((step) => `${step.id}(${step.status})`)
                        .join('、')}）：不能验收 Work`,
                    { cause: { code: 'work/steps-open' } },
                );
            }
            const closedIds = await store.acceptDoneWorkItems(workId);
            const closingNote = (note ?? '').trim();
            const autoTag = actor.kind === 'system' ? '自动挡' : '';
            const text = `${actorLabelOf(actor)}${autoTag === '' ? '' : `（${autoTag}）`}验收通过 Work「${work.title}」并归档（收口 ${String(closedIds.length)} 条 WorkItem）${closingNote === '' ? '' : `：${closingNote}`}`;
            await store.appendJournal(workId, { kind: 'decision', text, writer: journalWriterOfActor(actor) });
            // 结案描述落 work_events（kind = settled；用户 2026-12-30：关闭 Work 要带一段结案描述形成事件）
            await store.appendWorkEvent({
                workId,
                kind: 'settled',
                actor: actorKeyOf(actor),
                at: Date.now(),
                data: {
                    by: actor.kind,
                    closedWorkItems: closedIds.length,
                    ...(closingNote === '' ? {} : { note: closingNote }),
                },
            });
            // 先公告再归档（归档后 ctx 脱开，公告仍能落到所属 dir bot 房）
            await announceWorkItemAction({ workId, text, kind: 'work', paths: ['workItems'] });
            const updated = await updateWorkDomain({
                id: workId,
                data: { status: 'closed', closedAt: Date.now() },
            });
            // Work 归档触发换执行者：执行者回 owner（清 worker_bot_id / session_id；fencing token +1）
            try {
                await store.resetExecutorToOwner({
                    workId,
                    ...(actor.id === undefined ? {} : { callerBotId: actor.id }),
                    reason: 'Work 归档',
                });
            } catch (error) {
                log.warn('归档换执行者（回 owner）失败', { workId }, error);
            }
            broadcast(work.projectId, { kind: 'ledger.changed' });
            return { ok: true, status: 'closed', workItemIds: closedIds, work: updated };
        };


        const handlers: DiyHandlers = {
            /**
             * 页面助手调用面（批 5 / u20）：与页面工具（read_page / guide_page / act_page /
             * list_capabilities / call_capability）同一个 pageBridge；多步 / 循环 / 条件编排
             * 在 run_code 里串起来（api.page.* 只对页面助手会话暴露，见 botScopedApi / botApiHelpOf）。
             *
             * `eval` 是 opt-in：开关在页面助手标题栏 / 头像辅助图标（页面自报 `eval` 能力才发命令，
             * 关着时 evalPage 快速报「开关未开启」）；只对页面助手会话暴露；页面内还会再弹一次确认，
             * 执行结果有字符预算并记审计日志。
             */
            page: {
                snapshot: async () => ({ snapshot: await pageBridge.snapshot(PAGE_COMMAND_TIMEOUT_MS) }),
                guide: async ({ input }) => {
                    const steps = input.steps?.map((step) => ({
                        text: step.text,
                        ...(step.note === undefined ? {} : { note: step.note }),
                        ...(step.badge === undefined ? {} : { badge: step.badge }),
                    }));
                    return pageBridge.guide(
                        {
                            ...(input.text === undefined ? {} : { text: input.text }),
                            ...(input.note === undefined ? {} : { note: input.note }),
                                            ...(input.focus === undefined ? {} : { focus: input.focus }),
                        },
                        PAGE_COMMAND_TIMEOUT_MS,
                    );
                },
                act: async ({ input }) => {
                    let actInput: PageActInput;
                    if (input.action === 'scroll') {
                        actInput = {
                            action: 'scroll',
                            ...(input.down === undefined ? {} : { down: input.down }),
                            ...(input.pages === undefined ? {} : { pages: input.pages }),
                        };
                    } else if (input.target !== undefined) {
                        actInput = {
                            action: input.action,
                            target: input.target,
                            ...(input.text === undefined ? {} : { text: input.text }),
                            ...(input.option === undefined ? {} : { option: input.option }),
                        };
                    } else {
                        if (input.index === undefined) {
                            throw new Error('page.act 需要 target 或 index', { cause: { code: 'page/act-input' } });
                        }
                        actInput = {
                            action: input.action,
                            index: input.index,
                            ...(input.text === undefined ? {} : { text: input.text }),
                            ...(input.option === undefined ? {} : { option: input.option }),
                        };
                    }
                    return pageBridge.act(actInput, PAGE_COMMAND_TIMEOUT_MS);
                },
                capabilities: async () => ({ capabilities: await pageBridge.capabilities(PAGE_COMMAND_TIMEOUT_MS) }),
                callCapability: async ({ input }) =>
                    pageBridge.callCapability(
                        { name: input.name, ...(input.input === undefined ? {} : { input: input.input }) },
                        60_000,
                    ),
                eval: async ({ input }) => {
                    const result = await pageBridge.evalPage({
                        code: input.code,
                        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    });
                    log.info('page.eval 审计', {
                        ok: result.ok,
                        codeChars: input.code.length,
                        ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
                        ...(result.timedOut === true ? { timedOut: true } : {}),
                        ...(result.denied === true ? { denied: true } : {}),
                        ...(result.truncated === true ? { truncated: true, chars: result.chars ?? 0 } : {}),
                        ...(result.error === undefined ? {} : { error: result.error.slice(0, 300) }),
                    });
                    return result;
                },
            },
            /**
             * 通用等待（批 4）：任何变化（watch）/ 作用域静默（idle）/ opId 完成认领（op）。
             * 三件套与 chat.wait 共用一个变更核（./wait-bus）：同一份 cursor、同一套唤醒 / 清理。
             */
            wait: {
                watch: async ({ input, signal }) => {
                    // 不传 sinceCursor = 告诉调用方当前 cursor（拿去读一次，再带它续等 —— 漏不了事件）
                    if (input.sinceCursor === undefined) {
                        return { cursor: changeBus.cursor, events: [], timedOut: false, cursorExpired: false };
                    }
                    const result = await changeBus.watch({
                        afterCursor: input.sinceCursor,
                        filter: waitFilterOf(input.scopes, input.kinds),
                        timeoutMs: waitTimeoutOf(input.timeoutMs),
                        signal,
                    });
                    return {
                        cursor: result.cursor,
                        cursorExpired: result.cursorExpired,
                        timedOut: result.timedOut,
                        events: result.events.map((event) => ({
                            cursor: event.cursor,
                            scope: event.scope,
                            kind: event.kind,
                            at: event.at,
                        })),
                    };
                },
                idle: async ({ input, signal }) => waitIdleOf(input, signal),
                op: async ({ input, signal }) => waitOpOf(input.opId, waitTimeoutOf(input.timeoutMs), signal),
            },
            usage: {
                // 看板与命令出口同一份数：只读 cost 列，不重新计价（见 entity-runtime/usage.ts）
                summary: ({ input }) => store.reads.usageSummary(input),
            },
            compactions: {
                // 压缩结算账（每次压缩一行；读口与读取/聚合同源，见 entity-runtime/context-compactions.ts）
                list: async ({ input }) => ({ compactions: await store.reads.contextCompactions(input) }),
                recall: async ({ input }) => store.reads.compactionRecall(input),
                diagnose: async ({ input }) => {
                    const { limit, ...filter } = input;
                    const rows = await store.reads.contextCompactions({
                        ...filter,
                        ...(limit === undefined ? { limit: 500 } : { limit }),
                    });
                    return diagnoseCompactions(rows);
                },
            },
            // 只读查库：没有现成 RPC 时的 SQL 检索口（护栏在 ./db-read；tinypool 常驻 worker 在 ./db-query-runner）
            db: {
                query: async ({ input }) => dbQuery.query(input),
            },
            /**
             * 观测数据的读口（u84）：与 HTTP `/api/traces/*` **同一份实现**（`./traces-read`）。
             *
             * 为什么要进 RPC：`run_code` 里没有端口、也不知道 base URL，拼 HTTP 做不到；
             * 而别的 bot 要分析「这一轮发了什么」只能拿到对象才有用（沾 bash + 解析 JSON 就是浪费）。
             */
            traces: {
                turn: async ({ input }) =>
                    readTurnOf({
                        home: config.home,
                        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
                        ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
                        ...(input.latest === undefined ? {} : { latest: input.latest }),
                        ...(input.seq === undefined ? {} : { seq: input.seq }),
                        ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                step: async ({ input }) => stepOf({ home: config.home, turnId: input.turnId, seq: input.seq }),
                turns: async ({ input }) =>
                    turnsOf({
                        home: config.home,
                        chatId: input.chatId,
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                series: async ({ input }) =>
                    seriesOf({
                        home: config.home,
                        chatId: input.chatId,
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                    }),
                recent: ({ input }) => recentSpansOf({ home: config.home, input }),
            },
            /**
             * 历史检索与还原（RFC v2，批 8）：bot 找历史的统一入口。
             * 四个原语全部直读同一份库（`store.db`），ref / cursor 对 bot 不透明。
             */
            history: {
                overview: ({ input }) => store.reads.historyOverview(input),
                search: ({ input }) => store.reads.historySearch(input),
                get: ({ input }) => store.reads.historyGet(input, { home: config.home }),
                related: ({ input }) => store.reads.historyRelated(input),
                messages: ({ input }) => store.reads.historyMessages(input),
                timeline: ({ input }) => store.reads.historyTimeline(input, { home: config.home }),
            },
            /*
             * 域自己的增删改（2026-12-11，u248）：入口按域分开，不再有泛型「建房」。
             *
             * `modelKey` 这两组都**不收**：房间/任务的模型真源在 bot 行上（`bots.update`），
             * 老 `chats.create` 收了它也从来没落库 —— 与其继续假装支持，不如不收。
             */
            // ── 状态箱（Work #347 u2）：统一 notice 记录（channel=watch/cost/system/sim…；双轴 resolved + ack）──
            notices: {
                list: async ({ input }) => {
                    const due = await store.sweepDueNotices(Date.now());
                    if (due.length > 0) broadcastActivity();
                    const view = input.view ?? 'pending';
                    const base = {
                        ...(input.channel === undefined ? {} : { channel: input.channel }),
                        ...(input.level === undefined ? {} : { level: input.level }),
                        ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
                        ...(input.q === undefined || input.q.trim() === '' ? {} : { q: input.q }),
                    };
                    const counts = await store.noticeStats(base);
                    // channel 芯片的选项：不带 channel 过滤（否则选中某 channel 后其它芯片会消失）
                    const channelPool = await store.noticeStats({
                        ...(input.level === undefined ? {} : { level: input.level }),
                        ...(input.q === undefined || input.q.trim() === '' ? {} : { q: input.q }),
                    });
                    const total = await store.countNotices({ view, ...base });
                    const notices = await store.listNotices({
                        view,
                        ...base,
                        limit: input.limit ?? 20,
                        offset: input.offset ?? 0,
                    });
                    // 角标 = 全局非静默待处理（不随面板里的 channel / level / 搜索过滤变化）
                    const globalStats = await store.noticeStats({});
                    return {
                        notices,
                        counts,
                        total,
                        channels: Object.keys(channelPool.byChannel),
                        badge: globalStats.pendingVisible,
                    };
                },
                ack: async ({ input }) => {
                    const notice = await store.ackNotice({
                        id: input.id,
                        kind: input.kind,
                        ...(input.reason === undefined ? {} : { reason: input.reason }),
                        at: Date.now(),
                    });
                    if (notice === undefined) {
                        throw new Error(`notice 不存在：${input.id}`, { cause: { code: 'notice/not-found' } });
                    }
                    // 人轴打标（已读/忽略）后摘掉对应提醒；行仍在（历史可找回）
                    alertLedger.remove((alert) => alert.id === `notice:${input.id}`);
                    broadcastActivity();
                    return { notice };
                },
                unack: async ({ input }) => {
                    const notice = await store.unackNotice({ id: input.id, at: Date.now() });
                    if (notice === undefined) {
                        throw new Error(`notice 不存在：${input.id}`, { cause: { code: 'notice/not-found' } });
                    }
                    broadcastActivity();
                    return { notice };
                },
            },
            works: {
                /** Work 列表（批 11 / u43）：Work 不再有自己的聊天房，侧栏 / Work 页从这条取 */
                list: async ({ input }) => {
                    const works = (await store.listWorks()).filter(
                        (work) => input.projectId === undefined || work.projectId === input.projectId,
                    );
                    // 活动时间一次批量算（u81：只读投影，不做门禁）
                    const activity = await store.lastActivityAtByWork(works.map((work) => work.id));
                    // 优先级也一次批量算（#278：Work 级 = 它的 WorkItems 的最大优先级投影）
                    const priorities = await store.priorityByWork(works.map((work) => work.id));
                    const rows: Array<Record<string, unknown>> = [];
                    // 批量算过就用批量结果（缺失 = null，**不是** undefined）—— 否则 workRowOf
                    // 会对每个「没活动 / 没优先级」的 Work 各补一次 store 点查（#288：225 个 Work
                    // 全无优先级 → ~450 次串行 IPC，把 store-worker 队列堵成几秒）。
                    for (const work of works) {
                        rows.push(await workRowOf(work, activity[work.id] ?? null, priorities[work.id] ?? null));
                    }
                    return { works: rows };
                },
                /**
                 * 工作目录（taskDir = 白板 / 数据交换；Work #352 u8）：路径 + 顶层条目 + brief.md 全文。
                 * 界面 Work 卡「工作目录」入口用（只读；不做编辑）；目录不存在 → `exists:false`（不建目录）。
                 */
                workDir: async ({ input }) => {
                    const work = await store.workOf(input.id);
                    if (work === undefined) {
                        throw new Error(`Work 不存在：${input.id}`, { cause: { code: 'work/not-found' } });
                    }
                    const workDir = await store.taskDirOf(work.id);
                    if (workDir === undefined) {
                        throw new Error(`没有数据根（:memory: 库）：${work.id}`, {
                            cause: { code: 'work/no-dataroot' },
                        });
                    }
                    const snapshot = readWorkDirSnapshot(workDir);
                    return {
                        workDir,
                        exists: snapshot.exists,
                        ...(snapshot.brief === undefined ? {} : { brief: snapshot.brief }),
                        entries: snapshot.entries,
                    };
                },
                /**
                 * 工作目录里看单个文件（只读预览；Work #354 u5）：相对路径、≤256KB、
                 * 二进制 / 非文本不预览、防路径穿越（readWorkDirFile 负责判）。
                 */
                workDirFile: async ({ input }) => {
                    const work = await store.workOf(input.id);
                    if (work === undefined) {
                        throw new Error(`Work 不存在：${input.id}`, { cause: { code: 'work/not-found' } });
                    }
                    const workDir = await store.taskDirOf(work.id);
                    if (workDir === undefined) {
                        throw new Error(`没有数据根（:memory: 库）：${work.id}`, {
                            cause: { code: 'work/no-dataroot' },
                        });
                    }
                    return readWorkDirFile(workDir, input.path);
                },
                /** 需求收纳台账（Work #274 u1）：按约定自动汇总，不新建表 / 只读 */
                ledger: async ({ input }) => {
                    const allProjects = await store.listProjects();
                    const projects =
                        input.projectId === undefined
                            ? allProjects
                            : allProjects.filter((project) => project.id === input.projectId);
                    const worksAll = await store.listWorks();
                    const filtered = worksAll.filter(
                        (work) =>
                            (input.projectId === undefined || work.projectId === input.projectId) &&
                            (input.includeClosed === true || work.status !== 'closed'),
                    );
                    const workItemsByWork = new Map<
                        string,
                        Array<{
                            id: string;
                            number: number;
                            workitem: string;
                            status: string;
                            priority?: string;
                        }>
                    >();
                    for (const work of filtered) {
                        const items = await store.listWorkItems(work.id);
                        workItemsByWork.set(
                            work.id,
                            items.map((item) => ({
                                id: item.id,
                                number: item.number,
                                workitem: item.workitem,
                                status: item.status,
                                ...(item.priority == null ? {} : { priority: item.priority }),
                            })),
                        );
                    }
                    const evidence = await collectWorkLedgerEvidence(
                        projects.map((project) => ({ id: project.id, name: project.name, dir: project.dir })),
                        { ghCache: ledgerGhCache },
                    );
                    return buildWorkLedger({
                        generatedAt: Date.now(),
                        projects: projects.map((project) => ({ id: project.id, name: project.name, dir: project.dir })),
                        works: filtered.map((work) => ({
                            id: work.id,
                            number: work.number,
                            title: work.title,
                            status: work.status,
                            projectId: work.projectId,
                        })),
                        knownWorkNumbers: worksAll.map((work) => work.number),
                        workItemsByWork,
                        evidence,
                    });
                },
                /**
                 * 建新 Work（批 11 / u43）：**只写 work_works 行** —— 不建 task bot / 不建聊天房。
                 * `owner_bot_id` = 所属项目的 dir bot；per-Work 覆盖列先空（继承 dir bot）。
                 */
                create: async ({ input, ctx }) => {
                    // 2026-12-30 用户：新建 Work 必须带 WorkItem（不许建空 Work；空 Work 的条目要后补，
                    // 而且 bot 可以一次把条目建成 done → auto 挡当秒验收归档，人看不到 Work）。
                    // 2026-12-31 用户（Work #311）：入库需求必设优先级 —— 每条 WorkItem 必须带 priority（P0-P3）。
                    const workItemInputs = input.workItems
                        .map((entry) => ({ workitem: entry.workitem.trim(), priority: entry.priority }))
                        .filter((entry) => entry.workitem !== '');
                    if (workItemInputs.length === 0) {
                        throw new Error('建 Work 必须至少带一条 WorkItem（workItems 不能为空）', {
                            cause: { code: 'work/workitems-required' },
                        });
                    }
                    const project = await store.projectOf(input.projectId);
                    if (project === undefined) {
                        throw new Error('建任务需要有效的 projectId（任务必须有归属）', {
                            cause: { code: 'work/project-required' },
                        });
                    }
                    const ownerBot = await dirBotOfProject(input.projectId);
                    if (ownerBot === undefined) {
                        throw new Error(`项目没有 dir bot，不能建 Work：${input.projectId}`, {
                            cause: { code: 'work/dir-bot-missing' },
                        });
                    }
                    const work = await store.saveWork({
                        id: newEntityId(Date.now()),
                        title: input.title,
                        projectId: input.projectId,
                        dir: input.dir ?? null,
                        status: 'open',
                        closedAt: null,
                        ownerBotId: ownerBot.id,
                    });
                    // WorkItem 随 Work 一起建（状态 open；做完由 bot 自己 workitem_upsert 标 done）
                    for (const entry of workItemInputs) {
                        await store.saveWorkItem({
                            workId: work.id,
                            workitem: entry.workitem,
                            status: 'open',
                            priority: entry.priority,
                        });
                    }
                    // Work #354 u2：建 Work 一步挂 type（等价 create 后 setWorkType；规范里没该 type → 拒，
                    // Work 与 WorkItem 留在库里，由调用方决定是否清）
                    let finalWork = work;
                    if (input.type !== undefined) {
                        const switched = await store.setWorkType(work.id, input.type, {
                            catalog: flowsConfig,
                            by: actorOfCtx(ctx).kind,
                        });
                        finalWork = switched.work;
                    }
                    // 新 Work → 所属项目房广播（项目页左栏 / 导航蜂窝重拉 works 投影）
                    broadcast(input.projectId, { kind: 'ledger.changed' });
                    return await workRowOf(finalWork);
                },
                /**
                 * 给 Work 派执行者（worker；Work #281：执行者并回 Work，1:1）并投首条说明叫醒它。
                 * 不建子 Work 账本 / 不建子批；幂等键 = requestId（写进 review_request_id）。
                 */
                spawn: async ({ input, ctx }) => {
                    const work = await store.workOf(input.workId);
                    if (work === undefined) {
                        throw new Error(`Work 不存在：${input.workId}`, { cause: { code: 'work/not-found' } });
                    }
                    // caller 取 ctx.actor 的 bot id（worker 不能派 / 换执行者，由 store 拒）；
                    // parentBotId 缺省由 ctx → owner 推（Wire #336 u2）
                    const callerBotId = botIdOfActor(ctx);
                    const parentBotId = callerBotId ?? (await senderBotIdOf(work.id)) ?? undefined;
                    if (parentBotId === undefined) {
                        throw new Error(`Work 没有 owner dir bot，不能派活：${work.id}`, {
                            cause: { code: 'work/parent-bot-missing' },
                        });
                    }
                    const requestId = input.requestId ?? `spawn:${crypto.randomUUID()}`;
                    // 文件范围 overlap 预检（Work #332 u2）：并行派活时，先看一眼其他活跃 worktree 已改了
                    // 哪些文件（互撞 / 与本次声明的 fileScope 撞）。只告警不拦：撞车了要不要拆由 owner 定。
                    let overlap:
                        | {
                              active: Array<{ worktree: string; files: number }>;
                              collisions: Array<{ path: string; worktrees: readonly string[] }>;
                              scopeHits: Array<{ path: string; worktrees: readonly string[] }>;
                              warnings: readonly string[];
                          }
                        | undefined;
                    try {
                        const projectOfWork = await store.projectOf(work.projectId);
                        const repoDirRaw = work.dir ?? projectOfWork?.dir ?? null;
                        if (repoDirRaw !== null && repoDirRaw.trim() !== '') {
                            const sets = collectWorktreeChanges(expandHome(repoDirRaw), {
                                excludePrefix: `${String(work.number)}-`,
                            });
                            const report = buildOverlapReport(sets, input.fileScope ?? []);
                            overlap = {
                                active: report.active.map((set) => ({ worktree: set.worktree, files: set.files.length })),
                                collisions: report.collisions.slice(0, 12),
                                scopeHits: report.scopeHits.slice(0, 12),
                                warnings: report.warnings,
                            };
                            if (report.warnings.length > 0) {
                                log.warn('works.spawn: 文件范围 overlap 预检命中', {
                                    workId: work.id,
                                    warnings: report.warnings,
                                });
                            }
                        }
                    } catch (error) {
                        log.warn('works.spawn: overlap 预检失败（忽略，不影响派活）', { error: String(error) });
                    }
                    const overlapBlock =
                        overlap !== undefined && overlap.warnings.length > 0
                            ? `\n\n⚠️ 文件范围预检（派活时，别撞车）：\n${overlap.warnings
                                  .map((warning) => `- ${warning}`)
                                  .join('\n')}\n这些文件别的活跃 worktree 已经在改：尽量不动；真要动，在自己的 worktree 里窄范围改并在回执里说明。`
                            : '';
                    // 工作目录（Work #352 u8）：taskDir 绝对路径进首条说明（先读 brief.md）
                    const promptWorkDir = await store.taskDirOf(work.id);
                    const prompt =
                        (input.prompt ??
                            buildWorkerPrompt({
                                title: input.title ?? work.title,
                                ...(input.workItems === undefined ? {} : { workItems: input.workItems }),
                                ...(input.plan === undefined ? {} : { plan: input.plan }),
                                ...(promptWorkDir === undefined ? {} : { workDir: promptWorkDir }),
                            })) + overlapBlock;
                    const { worker, created } = await store.assignWorker({
                        workId: work.id,
                        parentBotId,
                        requestId,
                        ...(callerBotId === undefined ? {} : { callerBotId }),
                        reason: 'works.spawn（派 / 换执行者）',
                    });
                    let messageId: string | null = null;
                    if (created && input.autoStart !== false && worker.sessionId !== null) {
                        const sent = await sendAsBot({ chatId: worker.sessionId, text: prompt, sourceBotId: parentBotId });
                        if (!sent.ok) {
                            // 首投失败：不再有 release/revoke 状态机 —— 执行者留在 worker（owner 可重试 spawn 换人）
                            throw new Error(sent.error, { cause: { code: 'work/prompt-deliver-failed' } });
                        }
                        messageId = sent.messageId;
                    }
                    const workerSessionId = worker.sessionId;
                    if (workerSessionId === null) {
                        throw new Error(`执行者刚建立却没有会话：${work.id}`, {
                            cause: { code: 'work/worker-session-missing' },
                        });
                    }
                    const childSpec = (await store.workerChatOf(workerSessionId)) ?? (await requireBot(workerSessionId)).spec;
                    return { work: domainRowOf(childSpec), worker, created, messageId, ...(overlap === undefined ? {} : { overlap }) };
                },
                update: async ({ input, ctx }) => {
                    // 批 24 v3：task 级工作流（默认工作态：选流 = 工作流态 / null = 普通态）+ 审批挡覆写
                    if (input.type !== undefined && input.flowId !== undefined) {
                        throw new Error('type 与 flowId 不能同时给（type 已派生 flow；要切流只给 type）', {
                            cause: { code: 'work/bad-type' },
                        });
                    }
                    // Work #352 u7：换 type 直接切到该 type 的 flow + 游标重置首步（store.setWorkType）
                    if (input.type !== undefined) {
                        await store.setWorkType(input.id, input.type, {
                            catalog: flowsConfig,
                            by: actorOfCtx(ctx).kind,
                        });
                    }
                    let flowIdPatch: { flowId: string | null } | Record<string, never> = {};
                    if (input.flowId !== undefined) {
                        const before = (await store.workOf(input.id))?.flowId ?? null;
                        if (input.flowId !== null) {
                            const work = await store.workOf(input.id);
                            const project = work === undefined ? undefined : await store.projectOf(work.projectId);
                            const spec = specOfProject(flowsConfig, project?.workSpecId ?? null);
                            const flow = flowInSpec(flowsConfig, spec, input.flowId);
                            if (flow === undefined) {
                                const exists = flowsConfig.flows.find((item) => item.id === input.flowId);
                                if (exists === undefined) {
                                    throw new Error(`工作流不存在：${input.flowId}`, {
                                        cause: { code: 'agent/flow-not-found' },
                                    });
                                }
                                if (exists.archived === true) {
                                    throw new Error(`工作流「${exists.name}」已归档：先取消归档再选`, {
                                        cause: { code: 'agent/flow-archived' },
                                    });
                                }
                                throw new Error(
                                    `工作流「${exists.name}」不属于项目的工作规范（${spec?.name ?? '默认规范'}）`,
                                    {
                                        cause: { code: 'agent/flow-spec-mismatch' },
                                    },
                                );
                            }
                        }
                        await switchWorkFlow(input.id, before, input.flowId, actorOfCtx(ctx));
                        flowIdPatch = { flowId: input.flowId };
                    }
                    let approvalModePatch: { approvalMode: 'auto' | 'human' | null } | Record<string, never> = {};
                    if (input.approvalMode !== undefined) {
                        if (
                            input.approvalMode !== null &&
                            input.approvalMode !== 'auto' &&
                            input.approvalMode !== 'human'
                        ) {
                            throw new Error('approvalMode 只能是 auto / human / null', {
                                cause: { code: 'agent/bad-approval-mode' },
                            });
                        }
                        approvalModePatch = { approvalMode: input.approvalMode };
                    }
                    let intentPatch: { intent: 'active' | 'parked' } | Record<string, never> = {};
                    if (input.intent !== undefined) {
                        if (input.intent !== 'active' && input.intent !== 'parked') {
                            throw new Error('intent 只能是 active / parked', { cause: { code: 'work/bad-intent' } });
                        }
                        intentPatch = { intent: input.intent };
                    }
                    const updated = await updateDomainBot({
                        id: input.id,
                        ...(input.title === undefined ? {} : { name: input.title }),
                        data: {
                            ...(input.status === undefined ? {} : { status: input.status }),
                            // flowId / approvalMode / intent 只认顶层字段（走校验）；data 里的同名键不能绕过
                            ...(() => {
                                const rest = { ...input.data };
                                // type 只认顶层字段（走 setWorkType 校验）；data 里的同名键不能绕过
                                delete rest['type'];
                                delete rest['flowId'];
                                delete rest['approvalMode'];
                                delete rest['intent'];
                                return rest;
                            })(),
                            ...flowIdPatch,
                            ...approvalModePatch,
                            ...intentPatch,
                        },
                    });
                    // Work 行变了（标题 / 状态 / flow / 挡位）→ 所属项目房广播（项目页左栏 / 导航重拉）
                    const projectId = typeof updated['projectId'] === 'string' ? updated['projectId'] : '';
                    if (projectId !== '') broadcast(projectId, { kind: 'ledger.changed' });
                    return updated;
                },
                /**
                 * **Work 级验收**（2026-12-28 u74）：done WorkItem 全收成 closed + Work 归档（close）。
                 * 前置：无 open WorkItem、flow 走完（无 flow 或 current=null）、无在办委派（执行租约 active；
                 * 评审 pending 但执行者已终态不算在办 —— 判据与 flow-loop 的 isOpenWorker 同一份）。
                 */
                accept: async ({ input, ctx }) => await acceptWorkCore(input.id, actorOfCtx(ctx), input.note),
                /**
                 * **Work 级打回**：done WorkItem 退回 open（Work 保持 open）；原因写 journal + 公告。
                 */
                reject: async ({ input, ctx }) => {
                    const actor = actorOfCtx(ctx);
                    await assertAcceptActor(input.id, actor);
                    const work = await store.workOf(input.id);
                    if (work === undefined) {
                        throw new Error(`任务不存在：${input.id}`, { cause: { code: 'work/not-found' } });
                    }
                    if (work.status === 'closed' || work.closedAt !== null) {
                        throw new Error('Work 已归档：不能打回（先重开 Work）', { cause: { code: 'work/closed' } });
                    }
                    const doneItems = (await store.listWorkItems(input.id)).filter((item) => item.status === 'done');
                    if (doneItems.length === 0) {
                        throw new Error('没有 done 的 WorkItem 可打回（Work 级打回把 done 条目退回 open）', {
                            cause: { code: 'work/no-done-items' },
                        });
                    }
                    for (const item of doneItems) await store.rejectWorkItem(input.id, item.id);
                    const reason = (input.reason ?? '').trim();
                    const text = `${actorLabelOf(actor)}打回 Work「${work.title}」：${String(doneItems.length)} 条 WorkItem 退回 open${reason === '' ? '' : `（${reason}）`}`;
                    await store.appendJournal(input.id, {
                        kind: 'decision',
                        text,
                        writer: journalWriterOfActor(actor),
                    });
                    await announceWorkItemAction({ workId: input.id, text, kind: 'work', paths: ['workItems'] });
                    broadcast(work.projectId, { kind: 'ledger.changed' });
                    return { ok: true, status: 'open', workItemIds: doneItems.map((item) => item.id) };
                },
                /** 执行者（2026-12-30 v3）：换执行者底层 RPC（assign）/ 查（list + activity）/ 交付写（write） */
                worker: {
                    assign: async ({ input, ctx }) => {
                        // caller 取 ctx.actor 的 bot id（worker 不能换执行者，由 store 拒）；
                        // parentBotId 缺省由 ctx.actor → owner 推（Wire #336 u2）
                        const callerBotId = botIdOfActor(ctx);
                        const parentBotId = input.parentBotId ?? callerBotId;
                        return {
                            ...(await store.assignWorker({
                                workId: input.workId,
                                ...(parentBotId === undefined ? {} : { parentBotId }),
                                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                                ...(callerBotId === undefined ? {} : { callerBotId }),
                                ...(input.reason === undefined ? {} : { reason: input.reason }),
                            })),
                        };
                    },
                    /**
                     * 查执行者（派生：worker_bot_id ?? owner_bot_id）+ 按 Work 投影的会话活动：
                     * `activity[workId]` = 执行者会话的 running / queued / pendingAsks / unread / broken。
                     */
                    list: async ({ input }) => {
                        const workers = await store.listWorkers({
                            ...(input.workId === undefined ? {} : { workId: input.workId }),
                            ...(input.workIds === undefined ? {} : { workIds: input.workIds }),
                            ...(input.workerBotId === undefined ? {} : { workerBotId: input.workerBotId }),
                            ...(input.parentBotId === undefined ? {} : { parentBotId: input.parentBotId }),
                        });
                        if (input.activity === false) return { workers, activity: {} };
                        // 服务端兜底（#309）：activity 只算 open Work —— 调用方把 closed Work 也传进来时
                        // workerActivityByWork 直接跳过（不给归档 Work 扇出 turnLookup）。
                        // 只有 worker 执行者有独立会话（owner 自做 sessionId=null）；worker session 由 bot 反查
                        const active = workers.flatMap((worker) =>
                            worker.sessionId === null
                                ? []
                                : [
                                      {
                                          workId: worker.workId,
                                          workerBotId: worker.workerBotId ?? worker.botId,
                                          sessionId: worker.sessionId,
                                          fencingToken: worker.fencingToken,
                                          closed: worker.status === 'closed',
                                      },
                                  ],
                        );
                        return {
                            workers,
                            activity: await workerActivityByWork(active, {
                                isRunning: async (chatId, botId) => {
                                    const hot = bots.get(chatId);
                                    return hot !== undefined && (await hot.runningBots()).includes(botId);
                                },
                                queuedByChat: () => queuedByChatCached(),
                                pendingAsksByChat: () => pendingAsksByChatCached(),
                                unreadByChat: () => unreadByChatCached(),
                                outcomeOf: async (chatId, botId) => (await turnOf(chatId, botId))?.outcome,
                            }),
                        };
                    },
                    write: async ({ input }) => ({
                        workitem: await store.writeWorkerOutput({
                            workId: input.workId,
                            workitemId: input.workitemId,
                            workerBotId: input.workerBotId,
                            fencingToken: input.token,
                            ...(input.deliverable === undefined ? {} : { deliverable: input.deliverable }),
                            ...(input.receipt === undefined ? {} : { receipt: input.receipt }),
                        }),
                    }),
                },
                /** 动态步骤（work_steps；Work #283 试验）：do|wait + type/data */
                steps: {
                    list: async ({ input }) => ({ steps: await store.listWorkSteps(input.workId) }),
                    add: async ({ input }) => ({
                        step: await store.addWorkStep({
                            workId: input.workId,
                            id: input.id,
                            title: input.title,
                            type: input.type,
                            ...(input.data === undefined ? {} : { data: input.data }),
                            ...(input.after === undefined ? {} : { after: input.after }),
                            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
                        }),
                    }),
                    update: async ({ input }) => ({
                        step: await store.updateWorkStep({
                            workId: input.workId,
                            id: input.id,
                            ...(input.title === undefined ? {} : { title: input.title }),
                            ...(input.data === undefined ? {} : { data: input.data }),
                            ...(input.after === undefined ? {} : { after: input.after }),
                            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
                        }),
                    }),
                    notify: async ({ input, ctx }) => ({
                        step: await store.notifyWorkStep({
                            workId: input.workId,
                            id: input.id,
                            reason: input.reason,
                            actor: actorKeyOf(actorOfCtx(ctx)),
                            ...(input.nextAt === undefined ? {} : { nextAt: input.nextAt }),
                            ...(input.note === undefined ? {} : { note: input.note }),
                        }),
                    }),
                    receipt: async ({ input, ctx }) => {
                        // requestId 可省：不给 = 当前 rev 派生的那个（`<workId>:<id>@r<rev>`）
                        const target = await store.workStepOf(input.workId, input.id);
                        if (target === undefined) {
                            throw new Error(`step 不存在：${input.workId}/${input.id}`, {
                                cause: { code: 'work/step-not-found' },
                            });
                        }
                        return await store.recordWorkStepReceipt({
                            workId: input.workId,
                            id: input.id,
                            requestId: input.requestId ?? requestIdOf(target),
                            actor: actorKeyOf(actorOfCtx(ctx)),
                            ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                            ...(input.artifactVersion === undefined
                                ? {}
                                : { artifactVersion: input.artifactVersion }),
                            ...(input.note === undefined ? {} : { note: input.note }),
                        });
                    },
                    complete: async ({ input, ctx }) => ({
                        step: await store.completeWorkStep({
                            workId: input.workId,
                            id: input.id,
                            actor: actorKeyOf(actorOfCtx(ctx)),
                            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
                        }),
                    }),
                    cancel: async ({ input, ctx }) => ({
                        step: await store.cancelWorkStep({
                            workId: input.workId,
                            id: input.id,
                            actor: actorKeyOf(actorOfCtx(ctx)),
                            ...(input.reason === undefined ? {} : { reason: input.reason }),
                        }),
                    }),
                },
                /** 某个 Work 的全部事件（worker 节点 / 评审回执 / 工作流阶段；按 seq 正序） */
                events: async ({ input }) => ({ events: await store.listWorkEvents(input.id) }),
                /** worker 回报（review-request / blocked / merged） */
                report: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.report({
                        workId: input.workId,
                        kind: input.kind,
                        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                        ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
                        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
                        ...(input.data === undefined ? {} : { data: input.data }),
                    });
                },
                reviewApprove: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.approve({
                        workId: input.workId,
                        ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
                        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
                        ...(input.note === undefined ? {} : { note: input.note }),
                    });
                },
                reviewReject: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.reject({
                        workId: input.workId,
                        reason: input.reason,
                        ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
                        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
                    });
                },
                reviewAuthorizeMerge: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.authorizeMerge({
                        workId: input.workId,
                        ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
                        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
                        ...(input.note === undefined ? {} : { note: input.note }),
                    });
                },
                reviewReclaim: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.reclaim({
                        workId: input.workId,
                        ...(input.artifactVersion === undefined ? {} : { artifactVersion: input.artifactVersion }),
                        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
                        ...(input.note === undefined ? {} : { note: input.note }),
                    });
                },
                reviewInbox: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return {
                        events: await workReviewService.inbox({
                            workId: input.workId,
                            ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                            ...(input.limit === undefined ? {} : { limit: input.limit }),
                        }),
                    };
                },
                reviewWait: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.wait({
                        workId: input.workId,
                        ...(input.sinceSeq === undefined ? {} : { sinceSeq: input.sinceSeq }),
                        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    });
                },
                reviewPending: async ({ input }) => {
                    if (workReviewService === undefined) {
                        throw new Error('Work 评审服务尚未装配', { cause: { code: 'work/review-not-assembled' } });
                    }
                    return await workReviewService.pending({ workId: input.workId });
                },
                remove: async ({ input }) => {
                    // 删 Work 连带它的 worker 租约 / worker 会话（store.deleteChat 按 work_id 点名清）
                    const work = await store.workOf(input.id);
                    const res = await removeDomainBot({ id: input.id });
                    // Work 被删 → 所属项目房广播（项目页左栏 / 导航重拉 works 投影）
                    if (work !== undefined) broadcast(work.projectId, { kind: 'ledger.changed' });
                    return { id: input.id, deleted: res.deleted };
                },
            },
            /**
             * flow-loop（批 25 / P0-3）：上层监督 / 自动挡的状态 / 配置 / 手动扫描。
             * 不提供 advance / skip / reject / assess —— 那些归执行者 / 人；这里只报告与授权内 accept。
             */
            flowLoop: {
                status: async () => {
                    if (flowLoopSupervisor === undefined) {
                        throw new Error('flow-loop 监督器尚未装配', { cause: { code: 'flow-loop/not-assembled' } });
                    }
                    return flowLoopSupervisor.status();
                },
                settings: async () => normalizeFlowLoopSettings(flowLoopSettings),
                saveSettings: async ({ input }) => {
                    const merged = normalizeFlowLoopSettings({
                        readonly: input.readonly ?? flowLoopSettings.readonly,
                        autoAccept: input.autoAccept ?? flowLoopSettings.autoAccept,
                        notify: input.notify ?? flowLoopSettings.notify,
                        staleAfterMs: input.staleAfterMs ?? flowLoopSettings.staleAfterMs,
                        scanIntervalMs: input.scanIntervalMs ?? flowLoopSettings.scanIntervalMs,
                    });
                    await saveFlowLoopConfig(config.home, merged as unknown as Record<string, unknown>);
                    flowLoopSettings = merged;
                    // 配置变了（含定时器间隔）：重建监督器让新间隔立刻生效（会再跑一次只读启动扫描）
                    mountFlowLoopSupervisor(turnOf);
                    return merged;
                },
                scan: async () => {
                    if (flowLoopSupervisor === undefined) {
                        throw new Error('flow-loop 监督器尚未装配', { cause: { code: 'flow-loop/not-assembled' } });
                    }
                    return await flowLoopSupervisor.scan({ kind: 'manual' });
                },
            },
            projects: {
                create: async ({ input }) => {
                    // 批 24 v3：项目选一个工作规范（缺省 = 系统默认演示规范）
                    const workSpecId =
                        input.workSpecId ??
                        flowsConfig.specs.find((spec) => spec.builtin === true)?.id ??
                        flowsConfig.specs[0]?.id ??
                        '';
                    if (!flowsConfig.specs.some((spec) => spec.id === workSpecId)) {
                        throw new Error(`工作规范不存在：${workSpecId}`, { cause: { code: 'agent/spec-not-found' } });
                    }
                    const existing = await store.listProjects();
                    // project bot 必须绑定目录（迁移 156）：dir 必填
                    const rawDir = input.dir?.trim() ?? '';
                    if (rawDir === '') {
                        throw new Error('建项目必须绑定目录（dir 不能为空）', {
                            cause: { code: 'agent/project-dir-required' },
                        });
                    }
                    // 2026-12-28 u70：同目录不能建两个 dir bot（规范化后比较，~ 展开 + resolve）
                    {
                        const norm = resolve(expandHome(rawDir));
                        const dup = existing.find((project) => {
                            const dir = project.dir?.trim() ?? '';
                            return dir !== '' && resolve(expandHome(dir)) === norm;
                        });
                        if (dup !== undefined) {
                            throw new Error(`这个目录已经有一个 dir bot：${dup.name}（目录：${dup.dir ?? rawDir}）`, {
                                cause: { code: 'agent/project-dir-exists' },
                            });
                        }
                    }
                    // bot 名派生自项目名（名字真源在项目 / bot 行）：同名自动加序号，避免两个 bot 同名
                    let name = input.name.trim();
                    if (existing.some((project) => project.name === name)) {
                        let n = 2;
                        while (existing.some((project) => project.name === `${name} ${String(n)}`)) n += 1;
                        name = `${name} ${String(n)}`;
                    }
                    return createDomainBot({
                        type: 'project',
                        name,
                        data: {
                            workSpecId,
                            dir: rawDir,
                        },
                    });
                },
                /** 弹系统目录选择器（u70）：返回 { dir: string | null, reason? } */
                pickDirectory: async ({ input }) => pickDirectoryOf(input.prompt ?? '选择目录'),
                update: async ({ input }) => {
                    let workSpecPatch: { workSpecId: string } | Record<string, never> = {};
                    if (input.workSpecId !== undefined) {
                        const spec = flowsConfig.specs.find((item) => item.id === input.workSpecId);
                        if (spec === undefined) {
                            throw new Error(`工作规范不存在：${input.workSpecId}`, {
                                cause: { code: 'agent/spec-not-found' },
                            });
                        }
                        // 批 24 v3：换规范遇不兼容任务（任务选了流但该流不在新规范里）→ 拒绝并列出受影响任务
                        // 批 11 / u43：Work 不在 listChats 里了 —— 查 work_works 表
                        const taskRows = await store.listWorks();
                        const conflicts: string[] = [];
                        for (const taskRow of taskRows) {
                            if (taskRow.projectId !== input.id) continue;
                            const flowId = taskRow.flowId ?? '';
                            if (flowId === '') continue;
                            if (!spec.flows.includes(flowId)) conflicts.push(taskRow.title ?? taskRow.id);
                        }
                        if (conflicts.length > 0) {
                            throw new Error(
                                `工作规范「${spec.name}」装不下这些任务所用的工作流，请先处理：${conflicts.join('、')}`,
                                { cause: { code: 'agent/spec-conflict' } },
                            );
                        }
                        workSpecPatch = { workSpecId: input.workSpecId };
                    }
                    // workSpecId / approvalMode 只认顶层字段（走校验）；data 里同名键不能绕过（批 24 review）
                    const restData = { ...input.data };
                    delete restData['workSpecId'];
                    delete restData['approvalMode'];
                    let projectApprovalPatch: { approvalMode: 'auto' | 'human' | null } | undefined;
                    if (input.approvalMode !== undefined) {
                        if (
                            input.approvalMode !== null &&
                            input.approvalMode !== 'auto' &&
                            input.approvalMode !== 'human'
                        ) {
                            throw new Error('approvalMode 只能是 auto / human / null', {
                                cause: { code: 'agent/bad-approval-mode' },
                            });
                        }
                        projectApprovalPatch = { approvalMode: input.approvalMode };
                    }
                    // project bot 必须绑定目录（迁移 156）：不能把 dir 清空 / 写空串
                    if ('dir' in restData) {
                        const dir = typeof restData['dir'] === 'string' ? restData['dir'].trim() : '';
                        if (dir === '') {
                            throw new Error('项目必须保留目录（不能清空 dir）', {
                                cause: { code: 'agent/project-dir-required' },
                            });
                        }
                        restData['dir'] = dir;
                    }
                    const updated = await updateDomainBot({
                        id: input.id,
                        ...(input.name === undefined ? {} : { name: input.name }),
                        ...(input.workSpecId === undefined && input.data === undefined
                            ? {}
                            : { data: { ...restData, ...workSpecPatch } }),
                    });
                    // 项目行变了（名字 / 目录 / 工作规范 / 审批挡）→ 项目房广播，开着的窗口不用等轮询
                    broadcast(input.id, { kind: 'ledger.changed' });
                    if (projectApprovalPatch === undefined) return updated;
                    await store.setProjectApprovalMode(input.id, projectApprovalPatch.approvalMode);
                    // 回包按库重读：approvalMode 投影在 projectToChat（listChats），不在 actor.spec.data
                    const fresh = (await store.listChats()).find((chat) => chat.id === input.id);
                    return fresh === undefined ? updated : domainRowOf(fresh);
                },
                remove: async ({ input }) => removeDomainBot({ id: input.id }),
            },
            /**
             * 项目文档挂载（2026-12-22 批 10）：真源 = `<项目目录>/.diy/mounts.yaml`。
             * 每个写方法都回整张挂载列表（界面一次刷新到位）。
             */
            docs: {
                list: async ({ input }) => {
                    const dir = await projectDirOfId(input.projectId);
                    return { mounts: docMountInfos(dir) };
                },
                add: async ({ input }) => {
                    const dir = await projectDirOfId(input.projectId);
                    return { added: addDocMount(dir, input.path), mounts: docMountInfos(dir) };
                },
                remove: async ({ input }) => {
                    const dir = await projectDirOfId(input.projectId);
                    return { removed: removeDocMount(dir, input.path), mounts: docMountInfos(dir) };
                },
            },
            chat: {
                /*
                 * `create` / `update` / `remove` **已移到 `works.*` / `projects.*`**（2026-12-11，u248）：
                 * 它们做的是域写入（建任务 / 建项目 / 改名 / 删容器连带子任务），不是「房间」的动作。
                 * 留在这里只会让「房」看起来有生命周期 —— 而它只是域实体的会话面。
                 */
                list: async () => {
                    // 打点：这三条是侧栏每次刷新都要跑的 SQL（实测冷库里 lastItemPerBot
                    // 529ms、其余几十 ms），卡住时日志里必须看得见是谁（./loop-lag）
                    const draftOwners = await store.draftOwnersByKind();
                    const withInputDraft = new Set(draftOwners.input);
                    /*
                     * **房间全集从库里取，不从 `chats` 取**（2026-12-08 懒建）。
                     *
                     * `chats` 现在是「已激活的缓存」：没打开过的房间不在里面。而侧栏要的是
                     * **全部**房间 —— 那是 `store.listChats()`。
                     *
                     * 这一改正是启动提速的关键：以前这条 RPC 遍历 `bots.values()`，
                     * 而 `chats` 装满 83 个房间的前提是启动时把它们全构造出来。现在
                     * 列表只读库（本来就这么设计：`listChats` 是投影），一个 actor 都不用建。
                     */
                    // 成员现派生（2026-12-10，`room_members` 已删）—— 工作流房的名单库侧拼不出来
                    const allChats = await store.listChats();
                    for (const chat of allChats) {
                        // 列表从库投影、不经过 actor（懒建），派生字段得在这里补：
                        // 不补的话侧栏/引用拿不到 `data.repo`（PR 引用就永远没有链接）
                        await adoptRepo(chat);
                    }
                    const chatIds = allChats.map((chat) => chat.id);
                    const lastItemAt = await timedAsync('chat.list.lastItemAtByChat', () =>
                        store.lastItemAtByChat(chatIds),
                    );
                    // 未读：只对有水位记录的房间逐个 count（没读过 = 0，见 store.unreadByChat）
                    const unread = await timedAsync('chat.list.unreadByChat', () => unreadByChatCached());
                    /*
                     * 「排队中的投递」与「待答提问」的**库侧来源**（懒建之后必须走这里）。
                     *
                     * 以前这两项读 actor 的内存态（`queuedByBot()` / `pendingAskRequests()`），
                     * 于是「列表里看不出这房间在排队 / 在等你回答」这件事被绑在「actor 已存在」上。
                     * 但它们本来就有库：`queuedByBot` 内部就是数 `pendingDeliveries`，
                     * `AskGate` 的待答也是从 `asks` 表恢复出来的。这里一次查全量，比逐房间问 actor 更省。
                     */
                    const queuedByChat = await timedAsync('chat.list.queuedByChat', () => queuedByChatCached());
                    const pendingAsksOf = await timedAsync('chat.list.pendingAsks', () => pendingAsksByChatCached());
                    // 「上一轮出错的成员」：侧栏图标要变红（用户 2026-11-26：表格说「出错」而侧栏
                    // 图标没变，两处不一致）。数据与 `bots.rows` 同源（`turnLookupOf`），不各算一份。
                    // 打点包住**取数**那一下：命中缓存时是个 Map 查（<1ms），未命中才是 529ms
                    const rows: Array<Record<string, unknown>> = [];
                    for (const chat of allChats) {
                        // 内置页面助手会话（type=assistant）也投影：悬浮头像要显示
                        // 「对话中 / 错误 / 有未读 / 待答提问 / 草稿」——与任务图标同一份事实。
                        // 不进侧栏由客户端 store 按 type==='assistant' 过滤（批 26）。
                        const id = chat.id;
                        const at = lastItemAt[id];
                        /*
                         * `running` 是**唯一**只能问内存的一项（「此刻哪个 bot 的 turn 在跑」）：
                         * 它没有库侧真源（`turn_open` 是崩溃残轮标记，不是活跃状态）。
                         * 所以只对**已激活**的房间查 —— 没激活的房间不可能在跑。
                         */
                        const hot = bots.get(id);
                        const running = hot === undefined ? 0 : (await hot.runningBots()).length;
                        const pendingAskTitles = pendingAsksOf[id] ?? [];
                        const pendingAsks = pendingAskTitles.length;
                        // 上一轮结局不是 done 的成员数 —— **不排除在跑的**（用户 2026-11-26 原话：
                        // “表格说「出错」，左侧导航栏的任务图标也应该变状态”）。
                        // 之前排除在跑的理由是“它此刻正在挣扎”，但那样恰好把最该看见的情况
                        // （上轮被中断、这轮在重试）藏掉了：表格里写着「上轮 · 中断」，图标却什么都不说。
                        // 两件事本来就能并存 —— 红图标 = 上一轮有问题，绿点 = 此刻在跑。
                        let broken = 0;
                        // 2026-12-14（#73）：一房一 bot —— 这个循环只剩它自己
                        for (const member of [chat.botId]) {
                            const turn = await turnOf(id, member);
                            // 「要你看」= 可继续 + 失败（`needsAttentionOutcome`）。
                            // 两条口径与 BotRow.state 共用同一个函数，但**这一个不排除在跑的**：
                            // 2026-11-26 用户要求「表格说第 N 轮出错，左侧图标也应变状态」，
                            // 在跑的成员上一轮有问题也要看得见（红图标与绿点呼吸并存）。
                            // 2026-11-29 修的一个旧病：`interrupted`（用户自己按停）以前也算错，
                            // 于是点过停止的席位会一直红着 —— 与「取消不算失败」同一个道理。
                            if (needsAttentionOutcome(turn?.outcome)) broken += 1;
                        }
                        // 排队中的投递（含重启后的待续跑）：以前列表里没有这个数，
                        // 于是房间「看着没事、其实排着队」或「明明在干、只是还没轮到它」都看不见
                        const queued = queuedByChat[id] ?? 0;
                        rows.push({
                            ...domainRowOf(chat),
                            hasDraft: withInputDraft.has(id),
                            ...(running === 0 ? {} : { running }),
                            ...(queued === 0 ? {} : { queued }),
                            ...(pendingAsks === 0 ? {} : { pendingAsks }),
                            // 带题干：侧栏 ? 的 tooltip 要说清「问的是什么」，只说个数进房间还得自己翻
                            ...(pendingAsks === 0 ? {} : { pendingAskTitles }),
                            ...(at === undefined ? {} : { lastActivityAt: at }),
                            ...((unread[id] ?? 0) === 0 ? {} : { unread: unread[id] }),
                            ...(broken === 0 ? {} : { broken }),
                        });
                    }
                    return rows;
                },
                /**
                 * 单取一个房间的一行（与 `chat.list` 同形状）。
                 * `/chat/<sessionId>` 直达 worker 会话时用：worker Session 不进 `chat.list`（不进侧栏），
                 * 由 `store.workerChatOf` 从租约投影；找不到 → null。
                 */
                get: async ({ input }) => {
                    const worker = await store.workerChatOf(input.id);
                    if (worker !== undefined) return domainRowOf(worker);
                    const row = (await store.listChats()).find((chat) => chat.id === input.id);
                    return row === undefined ? null : domainRowOf(row);
                },
                /**
                 * 上报未读水位（房间打开且页面可见时由 UI 调）。
                 * 只前进不后退 —— 多个标签页 / 迟到的旧上报不能把水位拉回去。
                 */
                markRead: async ({ input }) => {
                    await store.markRead(input.id, input.seq);
                    return { ok: true, seq: (await store.readSeqOf(input.id)) ?? input.seq };
                },
                /*
                 * `chats.status` / `chats.setStatus`（active / paused / stopped）**已删除**
                 * （2026-12-11，u248「消除 chat」）：全仓零调用。
                 *
                 * 它原本是「这一摊停没停」的对外出口（u239 / u57）；一房一 bot 之后：
                 *   · 工作流房的判据改成从 `flow_runs` 派生（`chatStatusOf(房)`，见 db.ts）；
                 *   · 其余房间没有「暂停一个 bot」这个动作了（bot 就是域实体本身）。
                 * 内部那套 `BotRuntime.pause()/halt()/resume()` 与 `store.chatStatusOf` 保留 ——
                 * `recover()` 仍按它甄别「重启后要不要续跑」。
                 */
                history: async ({ input }) => {
                    const actor = await chatOf(input.id);
                    if (actor === undefined) {
                        throw new Error(`bot 不存在：${input.id}`, { cause: { code: 'chat/not-found' } });
                    }
                    // 分页（2026-11-26）：实测一次回包 **5.7 MB**（6000+ 条 items）——
                    // 前端 JSON.parse + 渲染就是那 2~5 秒的长任务（用户“切任务很慢”）。
                    // 默认只发**最近的 HISTORY_LIMIT 条**；`limit<=0` = 全量（用户点“加载更早”）。
                    // `total`/`hasMore` 让界面能说清“上面还有多少条没加载”。
                    const limit = input.limit ?? HISTORY_LIMIT;
                    const items = limit > 0 ? await actor.lastItems(limit) : await actor.items(0);
                    const total = limit > 0 ? await actor.countItems() : items.length;
                    return {
                        items: trimToolResults(items),
                        total,
                        hasMore: items.length < total,
                        deliveries: await actor.deliveries(),
                        asks: actor.pendingAskRequests(),
                        answered: actor.answeredAskRequests(),
                        // 服务端事实：谁还在跑。取房间自己的 `running` 集合（与广播同源），
                        // 客户端不再靠「有没有流式条目」倒推 —— 卡在等上游的那一轮没有流式条目。
                        speaking: await actor.runningBots(),
                        // 在跑的那几轮从何时开始：刷新后消息头 / 「已用 Ns」靠它，
                        // 不能由客户端拿条目时刻去估（收轮时会跟 turn.end 给的 startedAt 跳一下）
                        runningTurns: await actor.runningTurns(),
                        // 快照那一刻「在干什么」（2026-12-13）：progress 事件只在事实变化时才发，
                        // 新开的页面 / 重连拿不到当前值，首屏就会退化成「本轮跑了 ≥180s ⇒ 疑以卡住」。
                        progress: actor.progressFacts().map((row) => ({
                            botId: row.botId,
                            turnId: row.turnId,
                            awaiting: row.fact.awaiting,
                            step: row.fact.step,
                            ...(row.fact.toolStartedAt === undefined ? {} : { toolStartedAt: row.fact.toolStartedAt }),
                            idleMs: row.fact.idleMs,
                            alive: row.fact.alive,
                            stage: row.stage,
                        })),
                        // 跑过的每一轮的结算事实（落盘那份）：刷新后结算行靠它。
                        // 与上面那个分工：`runningTurns` 只含在跑的，这个是历史全量。
                        turnSettlements: await actor.turnSettlements(),
                    };
                },
                wait: async ({ input, signal }) => {
                    const actor = await requireBot(input.id);
                    const sinceSeq = input.sinceSeq ?? 0;
                    // 10s：要明显小于 run_code 的 30s 预算（见 protocol 里那条注释）
                    const deadline = Date.now() + Math.min(input.timeoutMs ?? 10_000, 120_000);
                    // 不再 200ms 轮询 DB：挂到通用等待核上（新条目 = chat:<id> 的 item 变更，事件即醒）
                    for (;;) {
                        const after = changeBus.cursor;
                        const fresh = await actor.items(sinceSeq);
                        if (fresh.length > 0) {
                            // 只回最近 50 条：长轮询是「醒来看看」，不是拉全量（拉全量是 history 的事）
                            const tail = fresh.slice(-50);
                            return { timedOut: false, seq: tail[tail.length - 1]?.seq ?? sinceSeq, items: tail };
                        }
                        const remaining = deadline - Date.now();
                        if (remaining <= 0 || signal.aborted) return { timedOut: true, seq: sinceSeq, items: [] };
                        await changeBus.watch({
                            afterCursor: after,
                            filter: (event) => event.scope === `chat:${input.id}` && event.kind === 'item',
                            timeoutMs: remaining,
                            signal,
                        });
                    }
                },
                send: async ({ input, ctx }) => {
                    const actor = await requireBot(input.chatId);
                    // 来源由 RPC 上下文（actor / via）派生 —— 不再由入参手传（Work #336 u1）
                    const source = await messageSourceOfCtx(ctx);
                    // ── bot 发的：以来源 bot 身份投递（不解析人的命令、不收附件）──
                    if (source.kind === 'bot') {
                        if ((input.attachments ?? []).length > 0) {
                            throw new Error('bot 发的消息不能带附件', { cause: { code: 'chat/send-bot-attachments' } });
                        }
                        const sent = await sendAsBot({
                            chatId: input.chatId,
                            text: input.text,
                            sourceBotId: source.botId,
                        });
                        if (!sent.ok) throw new Error(sent.error, { cause: { code: 'chat/send-unknown-bot' } });
                        return { ok: true, messageId: sent.messageId };
                    }
                    // ── 人发的：走人类命令解析 + 附件 / skill 挂载 ──
                    const author = humanAuthorOf(source);
                    // ── /loop:<策略> <任务>：2026-12-25 用户裁 Loop 停用（控制入口先注释掉；消息按普通文本处理）──
                    // 恢复时把下面这段解回（并去掉上面注释里的「按普通文本处理」分支）。
                    // const loopMatch = /^\/loop(?::([a-z0-9-]+))?\s+([\s\S]+)$/.exec(input.text.trim());
                    // if (loopMatch !== null) {
                    //     const bot = await actor.bot();
                    //     if (bot === undefined)
                    //         throw new Error('聊天房没有 bot，不能起循环', { cause: { code: 'chat/loop-no-bot' } });
                    //     const started = await actor.startLoop(
                    //         bot.id,
                    //         loopMatch[1] ?? 'open',
                    //         loopMatch[2]!.trim(),
                    //         input.text.trim(),
                    //     );
                    //     if (!started.ok) throw new Error(started.error, { cause: { code: 'chat/loop-start-failed' } });
                    //     return { ok: true, ...(started.item === undefined ? {} : { messageId: started.item.id }) };
                    // }
                    // `/skill:<名> …`：剥掉命令 → 人写的话 + 结构化 skills 字段；技能正文走挂载
                    // （u16：不再拼进用户消息；挂载随 vars 增量投递、可卸载、跨轮持久）
                    const parsed = await parseSkillCommand(
                        (await cwdOf(actor.spec)) ?? config.workDir,
                        input.text.trim(),
                    );
                    // 正文里提及记号 → 结构化实体引用（u41；旧 `@<n>` 仍兼容）：存储 + 模型信封都带
                    const workMentions = parseMentions(parsed.text, await mentionTargetsOf());
                    // 统一引用（u93）：正文里的全部引用记号（含 `/skill:`）→ item.data.refs + 信封 chat[].refs
                    const refs = parseChatRefs(input.text, await refTargetsOf(input.chatId, parsed.skills, input.text));
                    // 附件在 zod 层已验过形状；这里再走一遍真源校验（防“zod 宽了、ref 却不对”）
                    // —— 网络边界上是最后一道，宁可炸在发消息时，也不要存进 db 后才发现。
                    const attachments =
                        input.attachments === undefined
                            ? []
                            : parseAttachmentRefs(input.attachments, 'chat.send.attachments');
                    if (parsed.text === '' && attachments.length === 0 && parsed.skills.length === 0) {
                        throw new Error('text or attachments required');
                    }
                    // 挂载技能：失败要说出来（不静默丢掉用户要用的技能；挂上后正文随下一步 vars 增量去模型）
                    // u93：技能挂载从统一 refs（type=skill）触发，不再单独扫 parsed.skills
                    for (const ref of refs) {
                        if (ref.type !== 'skill') continue;
                        const mounted = actor.mounts.mount(`skill:${ref.id}`);
                        if (!mounted.ok)
                            throw new Error(`挂载技能失败：${ref.id} —— ${mounted.reason ?? '未知原因'}`, {
                                cause: { code: 'chat/skill-mount-failed' },
                            });
                    }
                    // 受理即返：不等收件人把这一轮跑完（awaitRecipients:false）；投递失败照旧广播 error
                    const item = await actor.say({
                        text: parsed.text,
                        author,
                        source,
                        attachments,
                        ...(parsed.skills.length === 0 ? {} : { skills: parsed.skills }),
                        ...(workMentions.length === 0 ? {} : { mentions: workMentions }),
                        ...(refs.length === 0 ? {} : { refs }),
                        awaitRecipients: false,
                        onDeliveryError: (error: unknown) => {
                            broadcast(input.chatId, {
                                kind: 'error',
                                message: error instanceof Error ? error.message : String(error),
                            });
                        },
                    });
                    return { ok: true, messageId: item.id };
                },
                cancel: async ({ input }) => {
                    // `keepQueue` 已删（2026-11-28）：队列里没被处理的一律标 cancelled。
                    (await requireBot(input.id)).cancel(input.botId === undefined ? {} : { botId: input.botId });
                    return { ok: true };
                },
                sessions: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    const sessions = await actor.sessionsInfo();
                    // 缓存失效多花钱（Work #357 u2）：30 天按天统计 → triggers.cacheWaste（宿主装配层塞进来）
                    const cacheWaste = await readCacheWasteOf(input.id);
                    const withWaste = sessions.map((session) => withCacheWasteOf(session, cacheWaste));
                    // 缓存剩余时间（#240 调研 §6.2）：本房最近一条模型请求 + TTL 表与价目 → `stats.cache`
                    const [last] = await store.reads.turnRequests({ chatId: input.id, limit: 1 });
                    if (last === undefined) return { sessions: withWaste };
                    const now = Date.now();
                    return {
                        sessions: withWaste.map((session) => {
                            const rates = modelRatesOf(session.modelKey);
                            const providerId =
                                rates?.providerId ??
                                (() => {
                                    try {
                                        return parseModelKey(session.modelKey).provider;
                                    } catch {
                                        return undefined;
                                    }
                                })();
                            return {
                                ...session,
                                stats: {
                                    ...session.stats,
                                    cache: cacheStateOf({
                                        now,
                                        lastRequestAt: last.at,
                                        inputTokens: last.inputTokens,
                                        cacheReadTokens: last.cacheReadTokens ?? 0,
                                        ...(providerId === undefined ? {} : { providerId }),
                                        ttlMs: cacheTtlFor(cacheTtlEstimate, providerId, config.compact.cacheTtlFallbackMs),
                                        ttlSource: cacheTtlSourceOf(cacheTtlEstimate, providerId),
                                        ...(rates?.cost === undefined
                                            ? {}
                                            : {
                                                  rates: {
                                                      input: rates.cost.input,
                                                      ...(rates.cost.cacheRead === undefined
                                                          ? {}
                                                          : { cacheRead: rates.cost.cacheRead }),
                                                  },
                                              }),
                                    }),
                                },
                            };
                        }),
                    };
                },
                /** 会话消息原文（2026-12-20 u37）：按轮看模型实际读到的每条 message（原始 YAML / JSON） */
                sessionMessages: async ({ input }) => store.reads.historyRawMessages(input),
                /**
                 * 找回被压缩掉的旧对话（只读）：按关键词 / 轮号 / seq 查 `agent_session_messages`，
                 * **含 retired 行**。缺省查这个房间自己的 bot；一房多 bot 时显式传 `botId`。
                 */
                sessionHistory: async ({ input }) => {
                    // 兼容薄壳（RFC v2 §13）：旧入参 + 旧返回形状，底下走 history.search 的
                    // session 源（search_text + FTS，不再 LIKE 原始 JSON）。新代码请直接用 `api.history.*`。
                    const actor = await requireBot(input.id);
                    const botId = input.botId ?? (await actor.bot())?.id ?? (await actor.sessionsInfo())[0]?.botId;
                    if (botId === undefined) {
                        return { items: [], nextCursor: null, hasMore: false };
                    }
                    return store.reads.historySessionHistory({
                        chatId: input.id,
                        botId,
                        ...(input.q === undefined ? {} : { q: input.q }),
                        ...(input.turnFrom === undefined ? {} : { turnFrom: input.turnFrom }),
                        ...(input.turnTo === undefined ? {} : { turnTo: input.turnTo }),
                        ...(input.seqFrom === undefined ? {} : { seqFrom: input.seqFrom }),
                        ...(input.seqTo === undefined ? {} : { seqTo: input.seqTo }),
                        ...(input.limit === undefined ? {} : { limit: input.limit }),
                        ...(input.includeRetired === undefined ? {} : { includeRetired: input.includeRetired }),
                    });
                },
                nextRequest: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    const draft = input.draft?.trim() ?? '';
                    // 基线 = 当前上下文（已含上一轮回复，不含下一步增量 / 草稿）；next = 基线 + 下一步增量 + 草稿
                    const baseline = await actor.nextRequestEstimate({ includeDelta: false });
                    const estimate = await actor.nextRequestEstimate(draft === '' ? {} : { draftText: draft });
                    const bot = await actor.bot();
                    return nextRequestPreview({
                        chatId: input.id,
                        ...(bot === undefined ? {} : { botId: bot.id }),
                        estimate,
                        baseline,
                    });
                },
                /**
                 * 压缩受理（Work #350：三种方式 recall / summary / reset，自动与手动同一实现、同一参数）：
                 *
                 * · recall（找回记忆，缺省）：纯折叠（不调 LLM）→ 落结论卡 + 自查指令 → 叫醒 bot；
                 * · summary（摘要）：一次 LLM 摘要 → 落结论卡，不注入自查；
                 * · reset（清零）：彻底截断上下文（不摘要 / 不自查 / 不叫醒）。
                 * 进展看会话里的消息与结论卡 —— 没有进度事件、没有取消。失败走 `error` 广播。
                 */
                compact: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    // 受理 op：先登记再压 —— 三种方式都是同步先压，onCompact 就在本次调用里完成
                    const opId = `compact:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                    ops.start({ opId, kind: 'chat.compact', scope: `chat:${input.id}` });
                    const strategy = input.strategy ?? 'recall';
                    const { requestId } = await actor
                        .compact(input.botId, {
                            ...(typeof input.keepTurns === 'number' ? { keepTurns: input.keepTurns } : {}),
                            strategy,
                        })
                        .catch((error: unknown) => {
                            // bot 不在房间里：让用户看得见，不能静默
                            const message = error instanceof Error ? error.message : String(error);
                            settleOp(opId, { state: 'failed', error: message });
                            broadcast(input.id, { kind: 'error', message });
                            return { requestId: '' };
                        });
                    if (requestId === '') {
                        settleOp(opId, { state: 'failed', error: '压缩请求没有受理（见房间报错）' });
                    } else if (ops.get(opId)?.state === 'pending') {
                        settleOp(opId, {
                            state: 'done',
                            result: {
                                dropped: 0,
                                note: strategy === 'reset' ? '上下文已清零' : '没有可压缩的内容',
                            },
                        });
                    }
                    return { requestId, opId };
                },
                compactEstimate: async ({ input }) => {
                    // 只读：给面板画「不压缩 vs 当前压缩选项」的对比预测（不单独拆摘要成本），不产生任何状态
                    return (await requireBot(input.id)).compactEstimate(input.botId, {
                        ...(typeof input.keepTurns === 'number' ? { keepTurns: input.keepTurns } : {}),
                        ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
                    });
                },
                bots: async () => {
                    // 带上 domainType：界面拿它做「按类型」的展示（模型 chip 的标题等）。
                    // 身份表本身不含它（那是 `bots` 行的字段，不是化身的字段）。
                    const rows = new Map((await store.listBots()).map((row) => [row.id, row] as const));
                    return (await botIdentitiesOf(store)).map((bot) => {
                        const row = rows.get(bot.id);
                        return {
                            ...bot,
                            type: row?.domainType ?? '',
                            ...(row?.reasoningEffort === undefined ? {} : { reasoningEffort: row.reasoningEffort }),
                        };
                    });
                },
                /**
                 * 每个席位一行状态：二级浮层（只要人动手的）与三级全量表**同一份**。
                 *
                 * 一行 = 房间 × 角色（成员由类型派生）。四态是**互斥单值**，优先级
                 * running > asking > needs-attention > idle —— 在跑时哪怕上一轮是错的也不催你
                 * （它自己会接着干）。
                 *
                 * 三路真源全部现成，这里**不另算一套**：在跑 = `runningBots()`、等回答 =
                 * `pendingAskRequests()` 里带 owner 的那张、上一轮结局 = `turnOf()`（与侧栏红
                 * 图标同源）。各算一份的话，「表格说出错、侧栏没事」那种对不上迟早出现。
                 */
                setModel: async ({ input }) => {
                    const bot = (await store.listBots()).find((item) => item.id === input.botId);
                    if (bot === undefined) throw new Error(`bot 不存在：${input.botId}`);
                    // modelKey 不传 = 不动（只改 effort 时用）；null / 空串 = 清掉；字符串 = 设为该模型
                    await store.setBotModel(input.botId, input.modelKey, input.reasoningEffort);
                    // 生效：房间的成员身份表重算（session 的 modelKey 是构造时快照 ——
                    // refreshIdentities 会把它换掉，下一轮就用新模型）
                    const chatId = bot.domainId;
                    if (chatId !== undefined) await bots.get(chatId)?.refreshIdentities();
                    return { ok: true, botId: input.botId, modelKey: input.modelKey };
                },
                botRows: async () => {
                    // 身份表直接从 `bots` 行现算（2026-12-09 起没有出生模板了）
                    const identities = new Map((await botIdentitiesOf(store)).map((bot) => [bot.id, bot] as const));
                    const instances = await store.listBots();
                    const roleOf = (botId: string) => identities.get(botId);
                    /*
                     * 三级全量表要**全部房间**（2026-12-08 懒建）：
                     * 以前遍历 `bots.values()`，而现在 `chats` 只装已激活的 ——
                     * 照旧写法，没打开的房间里那些「上轮出错」的席位就再也不出现在表里。
                     *
                     * 内存态（在跑 / 待答 / 排队）只对**已激活**的房间取：
                     *  · 在跑：没有库侧真源（见 `chat.list` 的注释），未激活 ⇒ 不可能在跑；
                     *  · 待答 / 排队：**库里有**（`asks` / `deliveries`），所以走库查覆盖全部房间。
                     */
                    const queuedAll = await store.queuedByChat();
                    const rows: BotRow[] = [];
                    for (const spec of await store.listChats()) {
                        const hot = bots.get(spec.id);
                        // 一个快照拿全（2026-12-12，u262）：在跑 / 排队 都从它推，不再各问一个方法
                        const snapshots = (await hot?.snapshots()) ?? [];
                        const running = new Set(
                            snapshots.filter((snapshot) => snapshot.running).map((snapshot) => snapshot.botId),
                        );
                        /*
                         * 提问的 `owner` 才是「谁在等回答」；老数据 / 非成员发起的归不到人，不进表。
                         *
                         * 库侧只有题干（`pendingAsksByChat`），没有 owner —— 所以 owner 仍从
                         * 已激活的 actor 取；未激活的房间给不出 owner 就**不进表**（与老口径一致：
                         * 归不到人的不进表）。这是有意的取舍：宁可少一行，也不凭空造一个 owner。
                         */
                        const asking = new Map<string, AskRequest>();
                        for (const request of hot?.pendingAskRequests() ?? []) {
                            if (request.owner !== undefined && !asking.has(request.owner)) {
                                asking.set(request.owner, request);
                            }
                        }
                        /*
                         * 排队数：**按 bot 的细粒度只能问 actor**（`queuedByBot`）；未激活的房间
                         * 退到库侧的「这个房间一共几条」（`queuedAll`）—— 页面至少要能看见
                         * 「这房间有活在排队」，不能让「没打开过」等于「没排队」。
                         */
                        const queued = new Map(
                            snapshots
                                .filter((snapshot) => snapshot.queued > 0)
                                .map((snapshot) => [snapshot.botId, snapshot.queued]),
                        );
                        /* 候选成员 = 房间成员（一房一 bot） */
                        const candidates: { botId: string; stepName: string }[] = [{ botId: spec.botId, stepName: '' }];
                        for (const candidate of candidates) {
                            const role = roleOf(candidate.botId);
                            const instance = instances.find((bot) => bot.id === candidate.botId);
                            const modelKey = instance?.modelKey ?? role?.modelKey;
                            const turn = await turnOf(spec.id, candidate.botId);
                            const ask = asking.get(candidate.botId);
                            // 唯一派生点（`protocol/bot-phase.ts`）：running > asking >
                            // needs-attention > idle。别在这里再写一遍优先级 —— 之前就是
                            // 这里一条 if 链、`chat.list` 另一条，两边慢慢走散。
                            const state: BotPhase = botPhaseOf({
                                running: running.has(candidate.botId),
                                asking: ask !== undefined,
                                outcome: turn?.outcome,
                            });
                            /*
                             * 排队数：先问 actor（**按 bot** 的细粒度，只有激活的房间才给得出）。
                             *
                             * 未激活的房间退到库侧的「这房间一共几条」—— 但那份数**分不出是谁**
                             * （`deliveries` 里明明有 bot_id，这里没按 bot 分组，为的是省一次查询）。
                             * 所以只挂在**第一个席位**上：每个席位都挂一遍会把同一个房间的总数
                             * 重复显示成 N 份，比不显示更误导。至少「这房间有活在排队」看得见。
                             */
                            const waiting =
                                queued.get(candidate.botId) ??
                                (hot === undefined && candidate === candidates[0] ? (queuedAll[spec.id] ?? 0) : 0);
                            rows.push({
                                chatId: spec.id,
                                chatTitle: chatTitleOf(spec),
                                chatType: spec.type === 'project' ? 'project' : 'task',
                                botId: candidate.botId,
                                botName:
                                    candidate.stepName !== '' ? candidate.stepName : (role?.name ?? candidate.botId),
                                botColor: role?.color ?? '#8b8b8b',
                                ...(typeof modelKey !== 'string' || modelKey.trim() === '' ? {} : { modelKey }),
                                state,
                                ...(turn === undefined
                                    ? {}
                                    : {
                                          outcome: turn.outcome,
                                          ...(turn.message === undefined ? {} : { outcomeMessage: turn.message }),
                                          lastTurnAt: turn.at,
                                      }),
                                ...(ask === undefined
                                    ? {}
                                    : { askId: ask.askId, askTitle: ask.questions[0]?.question ?? '' }),
                                ...(waiting === 0 ? {} : { queued: waiting }),
                            });
                        }
                    }
                    return { rows };
                },
                /**
                 * 批量「继续」：给选中的 (房间, 席位) 各发一条「继续」（已在跑的跳过）。
                 *
                 * 这是**派活**不是重启进程 —— bot 没有 start/stop 状态机，它只是房间成员；
                 * 「接着干」就是再给它一句话。所以走 `say` 的 recipients 定向，不新造一条
                 * 控制面（否则「继续」和「发消息」会成为两套语义）。
                 *
                 * 同一房间选中的多个席位合成**一条**消息：时间线上只出现一次「继续」，
                 * 各自的上下文各自接着跑。
                 */
                retry: async ({ input }) => {
                    const started: Array<{ botId: string }> = [];
                    const skipped: Array<{ botId: string; reason: string }> = [];
                    for (const { botId } of input.targets) {
                        // 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 先由 bot 行反查它属于哪个房
                        const chatId = (await store.listBots()).find((item) => item.id === botId)?.domainId;
                        const actor = chatId === undefined ? undefined : await chatOf(chatId);
                        if (actor === undefined || chatId === undefined) {
                            skipped.push({ botId, reason: 'bot 不存在' });
                            continue;
                        }
                        if ((await actor.runningBots()).includes(botId)) {
                            skipped.push({ botId, reason: '正在跑' });
                            continue;
                        }
                        started.push({ botId });
                        void actor
                            .say({ text: RETRY_TEXT, author: HUMAN, recipients: [botId] })
                            .catch((error: unknown) => {
                                broadcast(chatId, {
                                    kind: 'error',
                                    message: error instanceof Error ? error.message : String(error),
                                });
                            });
                    }
                    return { started, skipped };
                },
                /**
                 * 发一张「已合入待重启」的 ask 卡（Work #331 u2 / D1+D3 统一）：
                 * 合入新代码后生产实例还是旧代码，需要人手动重启才生效。
                 *
                 * 它就是一个普通 pending ask —— 走同一张卡、同一套超时升级扫描
                 * （`scanAskEscalations`）：答不上来就按 `firstMs/secondMs/repeatMs` 逐级提醒。
                 */
                pendingRestart: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    const spec = actor.spec;
                    const ask = actor.requestAsk(
                        pendingRestartAskInput({
                            ...(input.commit === undefined ? {} : { commit: input.commit }),
                            ...(input.note === undefined ? {} : { note: input.note }),
                        }),
                        input.owner ?? spec.botId,
                    );
                    if (ask === undefined) {
                        throw new Error('创建待重启提问失败', { cause: { code: 'chat/pending-restart-failed' } });
                    }
                    return { ok: true, askId: ask.askId };
                },
            },
            asks: {
                list: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    return { asks: actor.pendingAskRequests(), answered: actor.answeredAskRequests() };
                },
                answer: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    const pending = actor.pendingAskRequests().find((request) => request.askId === input.askId);
                    const outcome = actor.answerAsk(input.askId, input.answer as AskAnswer);
                    if (outcome.ok) {
                        if (pending !== undefined) {
                            await applyWorkStepAskAnswer(pending, input.answer as AskAnswer);
                        }
                        return { ok: true };
                    }
                    throw new Error(outcome.code === 'bad-answer' ? outcome.reason : 'no such pending ask');
                },
                cancel: async ({ input }) => {
                    const actor = await requireBot(input.id);
                    if (!actor.cancelAsk(input.askId, '提问已被撤回')) throw new Error('no such pending ask');
                    return { ok: true, pending: actor.pendingAsks() };
                },
            },
            drafts: {
                list: async ({ input }) => ({ drafts: await store.listDrafts(input.owner) }),
                put: async ({ input }) => {
                    if (tooLargeDraft(input.value)) throw new Error('draft too large (max 256KB)');
                    return { updatedAt: (await store.putDraft(input.owner, input.field, input.value))?.updatedAt ?? 0 };
                },
                remove: async ({ input }) => {
                    await store.deleteDraft(input.owner, input.field);
                    return { ok: true };
                },
            },
            journal: {
                list: async ({ input }) => ({ entries: await store.journalOf(input.id, input.limit ?? 50) }),
            },
            /**
             * 模型目录（选模型器 / 新建房间的缺省值）。
             *
             * 真源是 `model.yaml`（`@diy-agent/model-catalog`），**不经过界面里的表**：界面原来自带
             * 一份 `PROVIDERS`（端点 / 价目 / 上下文窗口），与真配置各自演进 —— 「界面上能选、
             * 服务端发不出去」就是这么来的。回包永不含 key 值（账号只有名字与填没填）。
             */
            /**
             * 压缩的**运行配置**（系统设置 → 压缩 页；Work #350 / #357）：7 字段 —— `strategy`（recall|summary）/
             * `keepTurns` / `ceilingRatio` / `cacheTtlFallbackMs` / `outputReserveTokens` / `headroomTokens` / `cacheHitDropAuto`。
             * 缺省见 `DEFAULT_COMPACT_SETTINGS`。
             * 落 `<home>/bot/compact/compact.yaml`（稀疏写盘：只写跟缺省不同的字段）；
             * 缺字段 = 缺省、`null` = 复位缺省；**改完下一次压缩就生效**（就地改 config.compact）。
             */
            compact: {
                get: async () => ({ ...config.compact }),
                save: async ({ input }) => {
                    // undefined = 不改这一项；null = 该项复位缺省（normalize 补缺省值）
                    const inRec = input as Record<string, unknown>;
                    const merged: Record<string, unknown> = { ...config.compact };
                    for (const key of Object.keys(config.compact)) {
                        const v = inRec[key];
                        if (v === undefined) continue;
                        if (v === null) delete merged[key];
                        else merged[key] = v;
                    }
                    const issues: CompactSettingsIssue[] = [];
                    const next = normalizeCompactSettings(merged, issues);
                    if (issues.length > 0) {
                        throw new Error(`压缩配置非法：${issues.map((i) => i.message).join('；')}`, {
                            cause: { code: 'compact/bad-settings' },
                        });
                    }
                    const ttlChanged = next.cacheTtlFallbackMs !== config.compact.cacheTtlFallbackMs;
                    await writeCompactSettings(config.home, next);
                    // **就地改** config.compact（不是换新对象）：deps.budget 拿的是它的引用，
                    // 换对象会让已经起来的房间继续读旧值（改了设置要「下一次压缩就生效」）。
                    Object.assign(config.compact, next);
                    if (ttlChanged) refreshCacheTtlEstimate();
                    return { ...config.compact };
                },
            },
            /**
             * 定时唤醒（Work #330 u5）：默认规则探针（查 DB 指纹，无变化不唤醒）；
             * TTL 心跳先不做（settings.ttlHeartbeat 只是开关位，开了也没有实现）。
             */
            timers: {
                set: async ({ input }) => {
                    if (timerManager === undefined) {
                        throw new Error('定时器还没装配（app 尚未创建）', { cause: { code: 'timer/not-ready' } });
                    }
                    return await timerManager.set(input);
                },
                list: async ({ input }) => ({
                    timers: timerManager?.list(input.chatId === undefined ? {} : { chatId: input.chatId }) ?? [],
                    settings: timerManager?.getSettings() ?? { ttlHeartbeat: { enabled: false } },
                }),
                cancel: async ({ input }) => ({ ok: (await timerManager?.cancel(input.id)) ?? false }),
            },
            /**
             * 工作流 + 工作规范（全局配置 `<home>/flow/`）：列 / 存删规范 / 存 flow / 归档 / 源码 / 审批挡。
             * 写盘之后同步进程内配置（房间无需重建）。
             */
            flows: {
                list: async () => flowsConfig,
                saveSpec: async ({ input }) => {
                    const { spec, catalog } = await saveWorkSpec(config.home, {
                        ...(input.id === undefined ? {} : { id: input.id }),
                        name: input.name,
                        flows: input.flows,
                        ...(input.types === undefined ? {} : { types: input.types }),
                    });
                    flowsConfig = catalog;
                    return { ...catalog, spec };
                },
                removeSpec: async ({ input }) => {
                    const projects = await store.listProjects();
                    const inUse = projects.filter((project) => (project.workSpecId ?? null) === input.id);
                    if (inUse.length > 0) {
                        throw new Error(
                            `工作规范 ${input.id} 还被项目引用：${inUse.map((p) => p.name).join('、')}——先改这些项目的工作规范`,
                            { cause: { code: 'flows/in-use' } },
                        );
                    }
                    flowsConfig = await removeWorkSpec(config.home, input.id);
                    return flowsConfig;
                },
                resetSpec: async ({ input }) => {
                    flowsConfig = await resetWorkSpec(config.home, input.id);
                    return flowsConfig;
                },
                saveFlow: async ({ input, ctx }) => {
                    const { flow, catalog } = await saveFlow(config.home, {
                        ...(input.id === undefined ? {} : { id: input.id }),
                        name: input.name,
                        ...(input.desc === undefined ? {} : { desc: input.desc }),
                        steps: input.steps,
                    });
                    flowsConfig = catalog;
                    // 批 24：模板改版 —— 仅「当前阶段已不在新模板里」的在办批转待评估（阶段仍在的保留游标）
                    await reassessWorksOfFlow(flow.id, actorOfCtx(ctx));
                    flowLoopSupervisor?.trigger({ kind: 'template', detail: flow.id });
                    return { ...catalog, flow };
                },
                archiveFlow: async ({ input }) => {
                    flowsConfig = await archiveFlow(config.home, input.id);
                    flowLoopSupervisor?.trigger({ kind: 'template', detail: input.id });
                    return flowsConfig;
                },
                unarchiveFlow: async ({ input }) => {
                    flowsConfig = await unarchiveFlow(config.home, input.id);
                    flowLoopSupervisor?.trigger({ kind: 'template', detail: input.id });
                    return flowsConfig;
                },
                resetFlow: async ({ input, ctx }) => {
                    const catalog = await resetFlow(config.home, input.id);
                    flowsConfig = catalog;
                    await reassessWorksOfFlow(input.id, actorOfCtx(ctx));
                    flowLoopSupervisor?.trigger({ kind: 'template', detail: input.id });
                    return flowsConfig;
                },
                /**
                 * 源码视图：`<home>/flow/` 实际文件 + 运行数据（SQLite，不在文件里）：
                 * 全局审批挡（生效值）/ 任务选流与审批挡覆写 / 批当前阶段 / 执行事件（work_flow_events）。
                 */
                source: async () => {
                    const files = await readFlowSource(config.home);
                    // 批 11 / u43：Work 不再在 listChats 里 —— 查 work_works 表
                    const taskRows = await store.listWorks();
                    const works: Array<Record<string, unknown>> = [];
                    const events: FlowEventRecord[] = [];
                    for (const taskRow of taskRows) {
                        const flowId = taskRow.flowId ?? null;
                        const approvalMode = taskRow.approvalMode ?? null;
                        if (flowId !== null || approvalMode !== null) {
                            works.push({
                                workId: taskRow.id,
                                title: taskRow.title ?? taskRow.id,
                                flowId,
                                flowCurrent: taskRow.flowCurrent ?? null,
                                approvalMode,
                            });
                        }
                        events.push(...(await store.listFlowEvents(taskRow.id)));
                    }
                    events.sort((a, b) => a.at - b.at);
                    const EVENT_LIMIT = 500;
                    const kept = events.slice(-EVENT_LIMIT);
                    return {
                        files: [
                            ...files,
                            {
                                path: 'runtime/settings.json',
                                content: JSON.stringify({ approvalMode: flowSettings.approvalMode }, null, 2),
                            },
                            { path: 'runtime/work-flows.json', content: JSON.stringify({ works }, null, 2) },
                            {
                                path: 'runtime/flow-events.json',
                                content: JSON.stringify(
                                    {
                                        total: events.length,
                                        ...(events.length > kept.length
                                            ? { truncated: events.length - kept.length }
                                            : {}),
                                        events: kept,
                                    },
                                    null,
                                    2,
                                ),
                            },
                        ],
                    };
                },
                settings: async () => flowSettings,
                saveSettings: async ({ input }) => {
                    flowSettings = await saveFlowSettings(config.home, { approvalMode: input.approvalMode });
                    // 审批挡切换不产生执行事件 → 提醒 flow-loop 扫一次
                    flowLoopSupervisor?.trigger({ kind: 'approval' });
                    return flowSettings;
                },
                /** 推进 Work 当前 flow 阶段（current → 下一阶段；末阶段 → 走完 null）；reason 可选写进事件 */
                advance: async ({ input, ctx }) => {
                    const work = await moveWorkFlowByActor(
                        input.id,
                        'advance',
                        input.reason === undefined ? {} : { reason: input.reason },
                        actorOfCtx(ctx),
                    );
                    return { ok: true, work };
                },
                /** 跳过当前阶段（这步不做 → 下一阶段）；reason 可选写进事件 */
                skip: async ({ input, ctx }) => {
                    const work = await moveWorkFlowByActor(
                        input.id,
                        'skip',
                        input.reason === undefined ? {} : { reason: input.reason },
                        actorOfCtx(ctx),
                    );
                    return { ok: true, work };
                },
                /** 待评估 → 选一个阶段 */
                assess: async ({ input, ctx }) => {
                    const work = await moveWorkFlowByActor(input.id, 'assess', { target: input.to }, actorOfCtx(ctx));
                    return { ok: true, work };
                },
                /** 打回到更早的阶段（只能往回；记一条执行事件） */
                reject: async ({ input, ctx }) => {
                    const work = await moveWorkFlowByActor(
                        input.id,
                        'reject',
                        {
                            target: input.to,
                            ...(input.reason === undefined ? {} : { reason: input.reason }),
                        },
                        actorOfCtx(ctx),
                    );
                    return { ok: true, work };
                },
                /** 执行事件（work_flow_events）：只追加历史，按时间正序 */
                events: async ({ input }) => ({ events: await store.listFlowEvents(input.id) }),
            },
            models: {
                // 配置页的「更新模型数据」按钮：刷新**所有** URL 来源（models.dev + 导入来源），
                // 回整页配置（含每个来源的状态）+ 本次刷新汇总 + 每个来源的刷新结果
                refreshSnapshot: async () => {
                    const results = await refreshSources(config.modelDir);
                    const updated = results.filter((item) => item.state === 'updated');
                    const failed = results.filter((item) => item.state === 'failed');
                    const state =
                        updated.length > 0
                            ? 'updated'
                            : results.length > 0 && failed.length === results.length
                              ? 'failed'
                              : 'unchanged';
                    const providers = updated.reduce((sum, item) => sum + (item.providers ?? 0), 0);
                    const error =
                        failed.length === 0
                            ? undefined
                            : failed.map((item) => `${item.id}: ${item.error ?? '未知原因'}`).join('；');
                    return {
                        ...modelConfigView(),
                        refresh: {
                            at: Date.now(),
                            state,
                            ...(state === 'updated' ? { providers } : {}),
                            ...(error === undefined ? {} : { error }),
                            sources: results.map((item) => ({
                                id: item.id,
                                state: item.state,
                                ...(item.providers === undefined ? {} : { providers: item.providers }),
                                ...(item.error === undefined ? {} : { error: item.error }),
                            })),
                        },
                        snapshotAge: runtimeSnapshotAge(config.modelDir),
                    };
                },
                // 新增 / 更新一个来源（config.yaml 的 sources）。URL 来源写入后顺手拉一次（失败进来源状态，不抛）
                saveSource: async ({ input }) => {
                    const args = argsOf(input);
                    const id = textArg(args, 'id');
                    const url = args['url'];
                    const file = args['file'];
                    const enabled = args['enabled'];
                    if (url !== undefined && typeof url !== 'string') {
                        throw new Error('url 必须是字符串', { cause: { code: 'model/source-input-invalid' } });
                    }
                    if (file !== undefined && typeof file !== 'string') {
                        throw new Error('file 必须是字符串', { cause: { code: 'model/source-input-invalid' } });
                    }
                    if (enabled !== undefined && typeof enabled !== 'boolean') {
                        throw new Error('enabled 必须是布尔', { cause: { code: 'model/source-input-invalid' } });
                    }
                    writeSource(config.modelDir, {
                        id,
                        ...(url === undefined ? {} : { url }),
                        ...(file === undefined ? {} : { file }),
                        ...(enabled === undefined ? {} : { enabled }),
                    });
                    if (typeof url === 'string' && url.trim() !== '') {
                        await refreshSources(config.modelDir, { only: [id] });
                    }
                    return modelConfigView();
                },
                removeSource: async ({ input }) => {
                    dropSource(config.modelDir, textArg(argsOf(input), 'id'));
                    return modelConfigView();
                },
                // 配置页 provider 树展开看某个 provider 的原始 JSON 规格（按需读单个，不回整份来源）
                sourceProvider: ({ input }) => {
                    const args = argsOf(input);
                    const provider = readSourceProvider(
                        config.modelDir,
                        textArg(args, 'sourceId'),
                        textArg(args, 'providerId'),
                    );
                    return { provider: provider === undefined ? null : provider };
                },
                // `configured` / `snapshotMissing` 不是兼容字段，是**状态**：没有 model.yaml 的
                // 实例是一个明确形态（模型面不可用），界面顶部据此挂横幅 —— 不靠「目录恰好是空的」去猜。
                // opencode-go 套餐限额（rolling / weekly / monthly）：只读 GET /inference/go/v1/usage，
                // 按账号缓存 60s；401/403 / 网络错按账号降级（带 error，不抛）
                goUsage: ({ input }) => goUsage.snapshot(input.refresh === true ? { refresh: true } : {}),
                list: async () => {
                    const visionModelKey = readVisionModel(config.modelDir) ?? undefined;
                    return {
                        providers: modelProviders(),
                        defaultModelKey: defaultModelKeyOf(),
                        ...(visionModelKey === undefined ? {} : { visionModelKey }),
                        configured: existsSync(config.modelConfigPath), // sync-io-ok: 模型配置状态自报，只判文件存在与否；与启动期 modelConfigHint 同源
                        modelConfigPath: config.modelConfigPath,
                        snapshotMissing: !snapshotAvailable(config.modelDir), // sync-io-ok: 同上，用户文件或包内快照任一在
                    };
                },
                // ── 配置页（写侧）──────────────────────────────────────────
                //
                // 每个写方法都回一整页新快照：界面不必自己拼第二份状态，也就不会出现
                // 「服务端已经改了、界面上还是老的」这种最难解释的情形。
                config: async () => modelConfigView(),
                saveProvider: async ({ input }) => {
                    const args = argsOf(input);
                    const kind = args['kind'];
                    if (kind !== undefined && kind !== 'std' && kind !== 'custom') {
                        throw new Error('kind 只能是 std / custom');
                    }
                    writeProvider(config.modelDir, {
                        providerId: textArg(args, 'providerId'),
                        ...(kind === undefined ? {} : { kind }),
                        ...(args['spec'] === undefined
                            ? {}
                            : { spec: args['spec'] as { id?: string; npm?: string; api?: string } }),
                        ...(args['models'] === undefined ? {} : { models: args['models'] as Record<string, never> }),
                        ...(args['filter'] === undefined
                            ? {}
                            : {
                                  filter: args['filter'] as {
                                      include?: readonly string[] | null;
                                      exclude?: readonly string[] | null;
                                  },
                              }),
                    });
                    return modelConfigView();
                },
                removeProvider: async ({ input }) => {
                    dropProvider(config.modelDir, textArg(argsOf(input), 'providerId'));
                    return modelConfigView();
                },
                saveAccount: async ({ input }) => {
                    const args = argsOf(input);
                    const kind = args['kind'];
                    if (kind !== undefined && kind !== 'std' && kind !== 'custom') {
                        throw new Error('kind 只能是 std / custom');
                    }
                    const saved = writeAccount(config.modelDir, {
                        providerId: textArg(args, 'providerId'),
                        name: textArg(args, 'name'),
                        value: textArg(args, 'value'),
                        ...(kind === undefined ? {} : { kind }),
                    });
                    // 只有长度：key 值到此为止（catalog 的硬边界，这里不越）
                    return {
                        config: modelConfigView(),
                        saved: { providerId: saved.providerId, name: saved.name, chars: saved.chars },
                    };
                },
                renameAccount: async ({ input }) => {
                    const args = argsOf(input);
                    relabelAccount(
                        config.modelDir,
                        textArg(args, 'providerId'),
                        textArg(args, 'from'),
                        textArg(args, 'to'),
                    );
                    return modelConfigView();
                },
                removeAccount: async ({ input }) => {
                    const args = argsOf(input);
                    dropAccount(config.modelDir, textArg(args, 'providerId'), textArg(args, 'name'));
                    return modelConfigView();
                },
                saveDefaultModel: async ({ input }) => {
                    const modelKey = argsOf(input)['modelKey'];
                    if (modelKey !== null && typeof modelKey !== 'string') {
                        throw new Error('modelKey 必须是字符串或 null');
                    }
                    writeDefaultModel(config.modelDir, modelKey);
                    return modelConfigView();
                },
                saveVisionModel: async ({ input }) => {
                    const modelKey = argsOf(input)['modelKey'];
                    if (modelKey !== null && typeof modelKey !== 'string') {
                        throw new Error('modelKey 必须是字符串或 null');
                    }
                    if (modelKey !== null && !acceptsImagesOf(modelKey)) {
                        throw new Error(`视觉模型必须支持 image 输入：${modelKey}`);
                    }
                    writeVisionModel(config.modelDir, modelKey);
                    return modelConfigView();
                },
            },
            /**
             * 任务的**WorkItem账本树**（只读）。writer 只有 agent 的 `workitem_*` 工具，
             * 界面是旁观者的窗口 —— 想改就在聊天里说。推导在 `workItemBoard`（同一份纯函数）。
             */
            /**
             * 工作流（2026-12-01）：从目标启动一次运行 / 查实例 / 看当前位置。
             *
             * 只有启动是人点的；推进由 `turn.end` 自动触发（见 `botOf` 的 emit）。
             */
            skills: {
                /**
                 * 技能清单（给 `+` 菜单与 `/skill:<名>` 补全）
                 *
                 * 按**房间的 cwd** 取，不是进程目录：chain 里的项目层跟任务目录走。
                 */
                list: async ({ input }) => {
                    // 查库而不是查内存里的 actor 表：房间可能是懒建的（没被激活就没有 actor），
                    // 与 `cwdOf` 的 botData 同一判据
                    const spec =
                        input.chatId === undefined
                            ? undefined
                            : (await store.listChats()).find((chat) => chat.id === input.chatId);
                    const cwd = spec === undefined ? config.workDir : ((await cwdOf(spec)) ?? config.workDir);
                    if (input.chatId !== undefined) watchSkillsForChat(input.chatId, cwd);
                    return skillsOfCwd(cwd);
                },
                /**
                 * 单条技能正文（输入框 skill chip 悬停卡片用）：按需读 SKILL.md，
                 * 与消息历史 SkillInlineCitation 同一个卡片（打开目录 / 看源码）。
                 */
                read: async ({ input }) => {
                    const spec =
                        input.chatId === undefined
                            ? undefined
                            : (await store.listChats()).find((chat) => chat.id === input.chatId);
                    const cwd = spec === undefined ? config.workDir : ((await cwdOf(spec)) ?? config.workDir);
                    if (input.chatId !== undefined) watchSkillsForChat(input.chatId, cwd);
                    const skill = skillsOfCwd(cwd, { all: true }).rows.find((row) => row.name === input.name);
                    if (skill === undefined) throw new Error(`没有这个技能：${input.name}`);
                    let raw: string | undefined;
                    try {
                        raw = await readFile(skill.path, 'utf8');
                    } catch {
                        /* 读不了：卡片只能看 desc / path */
                    }
                    const content = raw === undefined ? undefined : readBody(raw);
                    return {
                        name: skill.name,
                        desc: skill.desc,
                        source: skill.source,
                        path: skill.path,
                        ...(content === undefined ? {} : { content }),
                        ...(raw === undefined ? {} : { raw }),
                    };
                },
            },
            workItems: {
                /**
                 * 一条WorkItem的**全貌**：WorkItem本身 + 挂在它上面的决策/其它日志。
                 *
                 * 为什么按需取而不是 list 一次给全（2026-11-27）：目标页首屏只要WorkItem层，
                 * 决策只在点开某条时才看 —— 一次全给等于每 5 秒轮询几百条详情。
                 */
                get: async ({ input }) => {
                    const board = await boardOf(input.id);
                    const row = board.rows.find((item) => item.id === input.workItemId);
                    if (row === undefined) throw new Error(`没有这条WorkItem：${input.workItemId}`);
                    const sourceItems =
                        row.sourceSeq === undefined
                            ? await store.itemsByIds([row.source])
                            : await store.itemsBySeqs([row.sourceSeq]);
                    const quotes = sourceQuotesOf(sourceItems);
                    const [withQuote] = withSourceQuotes({ ...board, rows: [row] }, quotes).rows;
                    // 决策 / 其它日志：journal 上是 append-only 的，按 workitem 过滤就是这条WorkItem的决策清单
                    const journal = (await store.journalOf(input.id, 400)).filter(
                        (entry) => entry.workitemId === input.workItemId,
                    );
                    // 2026-12-09 一级账本：没有「子项」这回事了（子项文字已并进父条），
                    // 这一项留成空数组给老前端兜底 —— 界面早就不画它了（tests/workItemBoardList 钉着）。
                    return {
                        need: withQuote ?? row,
                        children: [] as Array<{ id: string; title: string; status: string; accept: string }>,
                        decisions: journal.filter((entry) => entry.kind === 'decision'),
                        notes: journal.filter((entry) => entry.kind !== 'decision'),
                    };
                },
                /**
                 * 产物清单（2026-11-28）：lab 地址 / 阶段文档 / PR / 截图。
                 *
                 * 由宿主在落消息时**自动识别**（`recordArtifacts`，见 entity-runtime/artifacts.ts）：
                 * 人说到的地址、agent 跑完 lab 打印的端口、写到 `docs/` 的文档路径都在里面。
                 * 界面只读 —— 产物归属靠 `workitem_id`（当轮 doing 的那条WorkItem），人不需要手动搬。
                 */
                artifacts: async ({ input }) => {
                    const rows = await store.listArtifacts(input.id, input.workItemId);
                    return { rows };
                },
                /**
                 * 一条WorkItem的**原始存储**：库里的那一行 + 挂它的 journal 事件。
                 * 详情页的「源码」就是它 —— 不是视图投影（投影会补缺省值，看着像原文）。
                 *
                 * 2026-11-27：`steps`（挂在WorkItem下的步骤行）随 `kind = 'step'` 一起退役。
                 */
                list: async ({ input }) => {
                    const board = await boardOf(input.id);
                    // 「来自哪句话」要能当场核对：光有 message id，人还得自己点进去看是谁说的。
                    // 所以这里把 source 解开成「发言人 + 原话」贴上（纯函数 `withSourceQuotes`），
                    // 解不开的（消息已剪 / 老数据 / 非人类触发）就**不贴** —— 不知道比编一个强。
                    // 来源优先按可靠行号（seq）取；老数据没有 seq 时退回 item id
                    const seqs = board.rows
                        .map((row) => row.sourceSeq)
                        .filter((seq): seq is number => typeof seq === 'number');
                    const ids = board.rows
                        .filter((row) => row.sourceSeq === undefined)
                        .map((row) => row.source)
                        .filter((id) => id !== '');
                    const items = [...(await store.itemsBySeqs(seqs)), ...(await store.itemsByIds(ids))];
                    // 账本一眼要看的是「现在做哪一批」（2026-12-12）：批级内容（怎么做 / 统一的勾 /
                    // 验收场景 / worktree）只在批上，`boardOf` 已经带回来了（不在这里再查一次）。
                    return withSourceQuotes(board, sourceQuotesOf(items));
                },
                /**
                 * 一次取多个 Work 的账本（批量版 `list`）：项目页左栏要一次列全项目的 Work，
                 * 逐 Work 各发一条 RPC 在 135 个 Work 的项目上就是 135 条（#263）。
                 * 来源原话也一次性批量解（`itemsBySeqs` / `itemsByIds` 各一次）。
                 */
                boards: async ({ input }) => {
                    const ids = [...new Set(input.ids)];
                    const entries = await Promise.all(ids.map(async (id) => [id, await boardOf(id)] as const));
                    const seqs: number[] = [];
                    const mids: string[] = [];
                    for (const [, board] of entries) {
                        for (const row of board.rows) {
                            if (typeof row.sourceSeq === 'number') seqs.push(row.sourceSeq);
                            else if (row.source !== '') mids.push(row.source);
                        }
                    }
                    const items = [...(await store.itemsBySeqs(seqs)), ...(await store.itemsByIds(mids))];
                    const quotes = sourceQuotesOf(items);
                    const boards: Record<string, unknown> = {};
                    for (const [id, board] of entries) boards[id] = withSourceQuotes(board, quotes);
                    return { boards };
                },
                /**
                 * 模型读到的这个 Work 在 `vars.works` 里的条目原文（YAML）。
                 *
                 * 与上下文注入**同一份代码**（`worksContextText()`）：界面若自己再拼一遍文本，
                 * 两边迟早在溢出退化 / 哪些条目点名上分叉，而人看这一页恰恰是在核对
                 * 「模型到底读到了什么」。
                 */
                text: async ({ input }) => {
                    const work = await store.workOf(input.id);
                    if (work === undefined) return worksContextText({ works: [] });
                    const projectApprovalMode = await store.projectApprovalModeOf(work.projectId);
                    // 工作目录（Work #352 u8）：与上下文注入同一份 digest（workDir 路径 + brief 摘要 + 顶层小清单）
                    const workDir = await store.taskDirOf(work.id);
                    const digest = workDir === undefined ? {} : workDirDigest(workDir);
                    return worksContextText({
                        works: [
                            {
                                id: work.id,
                                number: work.number,
                                title: work.title,
                                status: work.status,
                                updatedAt: work.updatedAt,
                                flowId: work.flowId ?? null,
                                flowCurrent: work.flowCurrent ?? null,
                                approvalMode: work.approvalMode ?? null,
                                ...(workDir === undefined ? {} : { workDir }),
                                ...(digest.brief === undefined ? {} : { brief: digest.brief }),
                                ...(digest.files === undefined ? {} : { files: digest.files }),
                                workItems: await store.listWorkItems(input.id),
                                flowEvents: await store.listFlowEvents(input.id),
                            },
                        ],
                        catalog: flowsConfig,
                        defaultApprovalMode: flowSettings.approvalMode,
                        ...(projectApprovalMode === null ? {} : { projectApprovalMode }),
                    });
                },
                /**
                 * **库里那几行**（2026-12-13 用户要「真数据，不要为 UI 拼的」）：
                 * `work_items` 与 `work_works` 的原始行，不补缺省、不做视图投影。
                 *
                 * 为什么和 `text` 分成两个方法：`text` 是**装配产物**（同一份事实算成
                 * 模型读的 YAML），人核对时既想知道「库里到底存了什么」，也想看「模型读到什么」——
                 * 两者混成一个面板，就会把投影当成原文。
                 */
                storage: async ({ input }) => {
                    const work = (await store.workOf(input.id)) ?? null;
                    return {
                        workItems: await store.listWorkItems(input.id),
                        work,
                    };
                },
                /**
                 * 人改WorkItem正文（2026-12-10 用户裁：「WorkItem变为可以人工修改」）。
                 *
                 * 为什么这条要开在人手上：WorkItem是**人的原话**，bot 只是执行者；人想改口径不该
                 * 绕过去让 bot 代写（那样上下文里看到的是 bot 的翻译）。只动 `workitem` 一格，
                 * todo 勾 / 状态 / 聚焦一概不碰。
                 */
                setWorkItem: async ({ input }) => {
                    const current = await store.workItemOf(input.id, input.workItemId);
                    if (current === undefined) throw new Error(`没有这条WorkItem：${input.workItemId}`);
                    const workitem = input.workitem.trim();
                    if (workitem === '') throw new Error('WorkItem正文不能为空（要删就取消这条）');
                    // 只动 workitem 一格（plan / todos / 修改要求都不在 workitem 上了，2026-12-13 清了这些列）
                    await store.saveWorkItem({
                        workId: input.id,
                        id: current.id,
                        workitem,
                        status: current.status,
                    });
                    return { ok: true, workitem };
                },
                /**
                 * 人设 / 清一条WorkItem的优先级（2026-12-30 Work #278）：只动 `priority` 一格。
                 * 优先级挂在 WorkItem 上；Work 级优先级 = 它全部 WorkItems 的最大优先级投影（不落列，实时算）。
                 */
                setPriority: async ({ input, ctx }) => {
                    const current = await store.workItemOf(input.id, input.workItemId);
                    if (current === undefined) throw new Error(`没有这条WorkItem：${input.workItemId}`);
                    const saved = await store.saveWorkItem({
                        workId: input.id,
                        id: current.id,
                        workitem: current.workitem,
                        status: current.status,
                        priority: input.priority,
                    });
                    if (input.silent !== true) {
                        await announceWorkItemAction({
                            workId: input.id,
                            text: `${actorLabelOf(actorOfCtx(ctx))}把 WorkItem「${briefWorkItem(current.workitem)}」的优先级设为 ${saved.priority ?? '未设'}`,
                            kind: 'workitem',
                            paths: ['workItems'],
                        });
                    }
                    return { ok: true, priority: saved.priority };
                },
                /**
                 * 跨 Work 移动一条 WorkItem（2026-12-31 Work #311）：零碎需求归并到合适的 Work 单元。
                 * 目标 Work 重新分配 id / 号 / seq；正文 / 状态 / 优先级 / 交付 / 回执原样带走；两边各记 journal。
                 */
                move: async ({ input, ctx }) => {
                    // 校验（源 / 目标存在、目标未归档、同项目、WorkItem 存在）与整段事务都在 store.moveWorkItem 里 ——
                    // RPC 与 agent 工具共用同一条路。
                    const actorText = actorLabelOf(actorOfCtx(ctx));
                    const before = await store.workItemOf(input.id, input.workItemId);
                    const moved = await store.moveWorkItem(input.id, input.workItemId, input.toWorkId);
                    const [fromWork, toWork] = await Promise.all([
                        store.workOf(input.id),
                        store.workOf(input.toWorkId),
                    ]);
                    await announceWorkItemAction({
                        workId: input.id,
                        text: `${actorText}把 WorkItem #${String(before?.number ?? '?')}「${briefWorkItem(before?.workitem ?? moved.workitem)}」移到 Work #${String(toWork?.number ?? '?')}`,
                        kind: 'workitem',
                        paths: ['workItems'],
                    });
                    await announceWorkItemAction({
                        workId: input.toWorkId,
                        text: `${actorText}从 Work #${String(fromWork?.number ?? '?')} 移入 WorkItem #${String(moved.number)}「${briefWorkItem(moved.workitem)}」`,
                        kind: 'workitem',
                        paths: ['workItems'],
                    });
                    return { ok: true, fromWorkId: input.id, toWorkId: input.toWorkId, item: moved };
                },
                /**
                 * 人自己关闭 / 重开一条（2026-12-09 用户裁「关闭权在人」）。
                 *
                 * 与 agent 的 `workitem_upsert` 分工：那边有「验收没全过不许关」的闸，这边**没有** ——
                 * 人关掉一条没完成的条目，语义就是取消（用户原话：「关闭没有完成的任务本质应该
                 * 就是取消了」），所以不另设 cancelled 状态。
                 */
                close: async ({ input, ctx }) => {
                    const current = await store.workItemOf(input.id, input.workItemId);
                    if (current === undefined) throw new Error(`没有这条WorkItem：${input.workItemId}`);
                    const closed = input.closed !== false;
                    await store.saveWorkItem({
                        workId: input.id,
                        id: current.id,
                        workitem: current.workitem,
                        status: closed ? 'closed' : 'open',
                    });
                    await announceWorkItemAction({
                        workId: input.id,
                        text: `${actorLabelOf(actorOfCtx(ctx))}${closed ? '取消（关闭）' : '重开了'}WorkItem「${briefWorkItem(current.workitem)}」`,
                        kind: 'workitem',
                        paths: ['workItems'],
                    });
                    return { ok: true, status: closed ? 'closed' : 'open' };
                },
                /**
                 * 人删掉一条WorkItem（2026-12-23 用户：WorkItem板加删除按钮）。
                 *
                 * 真删（从所在批移走 + 删行），与 `close` 只打 closed 标记留底不同；
                 * 与 agent 的 `workitem_drop` 同一条路（引用单向：批次持有 workItems）。
                 */
                remove: async ({ input, ctx }) => {
                    const current = await store.workItemOf(input.id, input.workItemId);
                    if (current === undefined) {
                        throw new Error(`没有这条WorkItem：${input.workItemId}`, {
                            cause: { code: 'agent/workitem-not-found' },
                        });
                    }
                    await store.removeWorkItem(input.id, current.id);
                    await announceWorkItemAction({
                        workId: input.id,
                        text: `${actorLabelOf(actorOfCtx(ctx))}删掉了WorkItem「${briefWorkItem(current.workitem)}」`,
                        kind: 'workitem',
                        paths: ['workItems'],
                    });
                    return { ok: true };
                },
            },
            /**
             * run 表的**只读投影** + 停一个。
             *
             * 与 agent 的 `job list` / `job kill` 同一份账本、同一套语义（`visible` 在这里是
             * 全部：一个实例一张表，界面看的就是这张表）。时长按**现在**算 —— 界面上那个
             * 秒表要跳，不能等下一次 `job status` 回来才知道过去了多久。
             */
            /**
             * 附件：字节进（粘贴 / 拖拽 → blobs）/ 字节出（界面显示缩略图）。
             *
             * blobs 根与 chat 的附件读法**同一个约定**（`<home>/blobs`，见 entity-runtime 的
             * `defaultAttachmentReader`）—— 上传落一份、模型侧读同一份，不复制真相。
             */
            attachment: {
                put: async ({ input }) => {
                    const bytes = Buffer.from(input.base64, 'base64');
                    if (bytes.byteLength === 0) throw new Error('附件内容为空');
                    return blobs().putBytes({
                        bytes,
                        source: input.source ?? 'paste',
                        ...(input.name === undefined ? {} : { name: input.name }),
                        ...(input.mime === undefined ? {} : { mime: input.mime }),
                    });
                },
                get: async ({ input }) => {
                    const ref = parseAttachmentRef(input.ref, 'attachment.get');
                    const bytes = ref.type === 'stored' ? await blobs().read(ref) : await readFile(ref.path);
                    return { base64: Buffer.from(bytes).toString('base64'), mime: ref.mime };
                },
            },
            /**
             * 前端遥测（2026-12-23）：浏览器侧上报的 DOM 干扰事件。
             * 落两处：OTel 日志（结构化字段）+ /metrics counter（按 attribution 分外部干扰 / app 错误）。
             */
            telemetry: {
                domIncident: async ({ input }) => {
                    log.warn(input.attribution === 'app_error' ? '前端渲染错误' : '前端 DOM 干扰事件', {
                        signature: input.signature,
                        attribution: input.attribution,
                        source: input.source,
                        severity: input.severity,
                        ...(input.occurrences === undefined ? {} : { occurrences: input.occurrences }),
                        ...(input.message === undefined ? {} : { message: input.message }),
                        ...(input.stack === undefined ? {} : { stack: input.stack }),
                        ...(input.componentStack === undefined ? {} : { componentStack: input.componentStack }),
                        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
                    });
                    recordCounter('diy_client_dom_incidents_total', [input.attribution, input.source, input.severity]);
                    return { ok: true };
                },
            },
            /**
             * 故障注入 RPC（2026-12-21 用户：prod 也可用 —— 注入器由 `createDiyApp` 缺省装配，
             * 界面也不再按 `import.meta.env.DEV` 门控）。
             */
            dev: {
                state: async () => {
                    const base = devChaosOrThrow().state();
                    const ctx = contextChaos?.state();
                    if (ctx === undefined) return base;
                    const last =
                        ctx.last !== undefined && (base.last === undefined || ctx.last.at > base.last.at)
                            ? { at: ctx.last.at, fault: ctx.last.fault, path: 'context' }
                            : base.last;
                    return {
                        ...base,
                        enabled: base.enabled || ctx.enabled,
                        description: [...base.description, ...ctx.description],
                        hits: base.hits + ctx.hits,
                        ...(last === undefined ? {} : { last }),
                    };
                },
                apply: async ({ input }) => {
                    const ctxLines = input.faults.filter(isContextFaultLine).map((line) => line.replace(/^ctx:/, ''));
                    const modelLines = input.faults.filter((line) => !isContextFaultLine(line));
                    const modelResult =
                        modelLines.length === 0
                            ? { state: devChaosOrThrow().state(), rejected: [] as string[] }
                            : devChaosOrThrow().apply(modelLines);
                    const ctxResult =
                        ctxLines.length === 0 || contextChaos === undefined ? null : contextChaos.apply(ctxLines);
                    const base = modelResult.state;
                    const ctx = contextChaos?.state();
                    return {
                        state:
                            ctx === undefined
                                ? base
                                : {
                                      ...base,
                                      enabled: base.enabled || ctx.enabled,
                                      description: [...base.description, ...ctx.description],
                                      hits: base.hits + ctx.hits,
                                  },
                        rejected: [...modelResult.rejected, ...(ctxResult?.rejected ?? [])],
                    };
                },
                off: async () => {
                    const base = devChaosOrThrow().off();
                    const ctx = contextChaos?.off();
                    return ctx === undefined ? base : { ...base, ...ctx };
                },
                presets: async () => ({ presets: [...CHAOS_PRESETS, ...CONTEXT_CHAOS_PRESETS] }),
                /**
                 * 模拟测试：造一条 notice（状态箱，Work #347 u3）。
                 *   · stateful = 状态式（condition_key=id；可设 resolveAfterSeconds → 写入 evidence.expiresAt 并定时 resolve）；
                 *   · once = 一次性事件（condition_key=NULL，只能 ack，永远不 resolved，留在历史）；
                 *   · level=os 时额外落一条 AlertLedger 提醒 → 触发前端 OS 通知（静默/站内只进状态箱）。
                 */
                simulateNotice: async ({ input }) => {
                    const at = Date.now();
                    const id = `sim:${crypto.randomUUID()}`;
                    const stateful = input.mode === 'stateful';
                    const channel = input.channel ?? (stateful ? 'sim' : 'system');
                    const kind = input.kind ?? (stateful ? 'sim-condition' : 'sim-event');
                    const level = input.level ?? 'inbox';
                    const expiresAt =
                        stateful && input.resolveAfterSeconds !== undefined
                            ? at + Math.max(0, input.resolveAfterSeconds) * 1000
                            : undefined;
                    const notice = await store.createNotice({
                        id,
                        channel,
                        kind,
                        conditionKey: stateful ? id : null,
                        subjectKind: null,
                        subjectId: '',
                        title: input.title,
                        body: input.body ?? '',
                        level,
                        evidence: {
                            ...(input.evidence ?? {}),
                            ...(stateful ? { stateful: true } : {}),
                            ...(expiresAt === undefined ? {} : { expiresAt }),
                        },
                        at,
                    });
                    if (level === 'os') {
                        const added = alertLedger.add({
                            id: `notice:${id}`,
                            kind: 'watch',
                            level: 'warn',
                            title: input.title,
                            body: input.body ?? '',
                            at,
                        });
                        if (added !== undefined) broadcastActivity();
                    }
                    if (expiresAt !== undefined) {
                        const delay = Math.max(0, expiresAt - at);
                        const timer = setTimeout(() => {
                            void store
                                .resolveNotice(id, Date.now())
                                .then((changed) => {
                                    if (changed) broadcastActivity();
                                })
                                .catch(() => undefined);
                        }, delay);
                        (timer as { unref?: () => void }).unref?.();
                    }
                    broadcastActivity();
                    return { notice };
                },
            },
            /*
             * 系统维护任务（#136）：状态是现算的（调度器内存 + 落盘运行记录），刷新 = 真相。
             * `run` / `stop` 是异步的：立即返回启动 / 停止后的快照，进度靠刷新 `list` 看。
             */
            maintenance: {
                list: async () => ({ tasks: maintenance.list() }),
                run: async ({ input }) => {
                    // 异步执行：立即返回快照 + opId（拿去 wait.op 等它跑完，带 lastRun 摘要）
                    const task = maintenance.run(input.id, 'manual');
                    const opId = `maintenance:${input.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                    ops.start({ opId, kind: 'maintenance.run', scope: `maintenance:${input.id}` });
                    followMaintenanceOp(input.id, opId);
                    return { task, opId };
                },
                stop: async ({ input }) => ({ task: maintenance.stopTask(input.id) }),
                config: async ({ input }) => ({
                    task: await maintenance.setConfig(input.id, {
                        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                        ...(input.intervalHours === undefined ? {} : { intervalHours: input.intervalHours }),
                        ...(input.params === undefined ? {} : { params: input.params }),
                    }),
                }),
            },
            jobs: {
                list: async () => ({ rows: jobs.list().map(jobRowOf) }),
                kill: async ({ input }) => ({ ok: jobs.kill(input.id) }),
                /** 输出尾巴：与 agent 的 `job output` 同一个 `registry.tail`（同一套截断 / 去色） */
                tail: async ({ input }) => {
                    const tail = await jobs.tail(input.id, input.lines ?? 40, MAX_TAIL_BYTES);
                    return tail === undefined ? { found: false } : { found: true, tail };
                },
            },
            /*
             * 启动恢复清单（2026-12-08）：把「上次还挂在半路的东西」列给人看，由人决定恢复哪些。
             *
             * 用户原话：「更好的方案是显示一个清单，让用户判断是否恢复启动前的运行中的对话」。
             * 两条来源（都是只读，不构造 actor、不发指令）：
             *   · 房间 —— `deliveries` 里还没投出去的（`pending` / `working`）；
             *   · 工作流 —— `flow_runs` 里还是 `running` 的（进程死了没人推它）。
             */
            recovery: {
                list: async () => {
                    // 同一实例内可重复读：算过一次就把结果缓存住（刷新 / 重连 / 另一标签页都拿同一份）
                    if (recoveryListCache !== null) return recoveryListCache;
                    /*
                     * 房间侧：**一条 SQL 问完全部**（`store.interruptedByChat`），判据是
                     * 「上一进程留下的账」—— 不是「现在还有多少未完结」，更不是「多久没产出」
                     * 的猜测（2026-12-13 用户：「我只需要重启后列出上次打断的」）。
                     *
                     * 为什么换掉 `pendingByChat` + `lastItemAt` 那套：它会把**历史脏行**一起数进来 ——
                     * `turns` 是 2026-12-11 才建的，那之前的轮没有行，于是那批 `working` 永远
                     * 被判成「孤儿」（生产库 9 条、lab 库 1 条，全是早就死掉的会话）。
                     * 新判据在 SQL 里一次排除：`pending` 看「本进程没动过」，`working` 看
                     * 「那一轮真的没收尾且开始于本进程之前」（见 `interruptedByChat`）。
                     */
                    const interrupted = await store.interruptedByChat(appBootAt);
                    const chatTitles = new Map(
                        (await store.listChats()).map((chat) => [chat.id, chatTitleOf(chat)] as const),
                    );
                    const lastItemAt = await store.lastItemAtByChat(Object.keys(interrupted));
                    const now = Date.now();
                    const chats = Object.entries(interrupted)
                        .map(([id, messages]) => {
                            const at = lastItemAt[id];
                            return {
                                id,
                                title: chatTitles.get(id) ?? id,
                                messages,
                                // 「多久没动静」只是给人判断的补充，已经**不是**判据
                                ...(at === undefined ? {} : { idleMs: now - at }),
                            };
                        })
                        // 消息多的排前面：人最先想恢复的通常是「积压最多」的那个
                        .sort((left, right) => right.messages - left.messages);
                    recoveryListCache = { bootAt: appBootAt, chats };
                    return recoveryListCache;
                },
                run: async ({ input }) => {
                    /*
                     * 房间：`recover()` 重投未投递消息（与自动续跑同一个入口，不存在第二份实现）。
                     * 只激活**被选中**的那几个 —— 没选中的房间继续懒着，一个会话文件都不读。
                     */
                    const resumedChats: string[] = [];
                    for (const chatId of input.chats ?? []) {
                        const actor = await chatOf(chatId);
                        if (actor === undefined) continue;
                        resumedChats.push(chatId);
                        void actor.recover().catch((error: unknown) => {
                            log.warn('恢复房间失败', { chatId, error: (error as Error).message });
                        });
                    }
                    return { chats: resumedChats };
                },
            },
        };
        // 包一层耗时记录（RPC 方法 p99）；方法名来自路径，不含 chatId / botId（无高基数）
        server.use({
            prefix: 'diy',
            api: diyApi,
            handlers: wrapHandlers(handlers, '', {
                /**
                 * RPC 失败**必须留一行日志**（2026-12-10 用户报「输入框上弹 database is locked，
                 * 但没有系统错误日志」）。原来只记耗时与 span，盘上一行都没有 —— 事后无从查起。
                 *
                 * SQLite 的 `database is locked` 额外说明怎么处置：它几乎总是「另一个写者」，
                 * 光这四个字既不说谁、也不说等多久。
                 */
                onError: (method, error) => {
                    const hint = dbLockHintOf(error);
                    log.error(
                        `[rpc] ${method} 失败${hint === undefined ? '' : ` —— ${hint}`}`,
                        { rpc: method, ...(hint === undefined ? {} : { hint }) },
                        error,
                    );
                },
            }),
        });
        // 模块自报的 UI RPC（`<namespace>.ui.*`）：逐个通用挂载，路径与 diyApi 已有方法不重叠
        for (const piece of uiRpcPieces) {
            const mount = uiRpcMountOf(piece);
            server.use({ prefix: 'diy', api: mount.api, handlers: mount.handlers as never });
        }
    };

    // ── 进程内的第二份命令面：给 `run_code` 用 ──
    // 为什么再绑一份而不是让模型自己拼 `createMemTransportPair`：
    //   · 调用方（模型代码）只该看到 `api.bots.update({…})` 这种强类型调用；
    //   · 换引擎（进程内 vm → worker / 子进程）时改的是这里传什么 client，模型代码不动。
    // 为什么走 mem 而不是裸调 handler：零序列化的好处拿到了，zod 校验与契约仍然生效。
    {
        const mem = createMemTransportPair();
        bindDiyApi(new ChannelServerBinding(mem.serverTx));
        // 一个 client binding 可以给多个 typed client 共用（typed client 不持有监听，只在调用时带 options）
        const clientBinding = new ChannelClientBinding(mem.clientTx);
        // 前缀 `diy` 会从 path 里剥掉：模型看到的是 `api.bots.list`，照抄才对得上
        // descOf：每个方法的用途在 protocol 包那张表里（38 条并排才看得出撞车/可合并），
        // 不写在各处 `RpcSchema.unary({desc})` —— 模型读 apiHelp 是为了判断该不该用
        const baseApiHelp = apiHelpOf(fullApi, {
            prefix: 'diy',
            descOf: (path) => METHOD_DESC[path],
            // 域摘要（vars.api 用）：与 API_DOMAIN_DESC 同一份表，域存在与否由单测钉住
            groupDescOf: (group) => API_DOMAIN_DESC[group],
        });
        // api / apiHelp 按 bot 封装（页面助手调用面 page.* 只给页面助手；
        // 操作者身份走 RPC wire context（header）—— 每个 bot 一个带 `actor:{kind:'bot', id:botId}`
        // + `via:'api'` 的 client，模型看不到也改不了；chat.send 的来源也由服务端从 ctx 派生）
        codeHostFor = (botId: string, allowPage = false) => {
            const botApi = createTypedClient(clientBinding, fullApi, {
                prefix: 'diy',
                context: () => ({ actor: { kind: 'bot' as const, id: botId }, via: 'api' as const }),
            });
            return {
                runtime: defaultCodeRuntime,
                api: botScopedApi(botApi, allowPage),
                apiHelp: botApiHelpOf(baseApiHelp, { allowPage, allowEval: allowPage }),
                timeoutMs: DEFAULT_RUN_CODE_TIMEOUT_MS,
            };
        };
    }

    // RPC 面：事件流（WS）+ 命令面。与 SSE 并存一段时间 —— 客户端切过去、验证稳定后再删 SSE。
    const rpc = createRpcSocket({
        path: RPC_PATH,
        attach,
        attachActivity,
        /*
         * 存在性检查**不激活房间**（2026-12-08 懒建）。
         *
         * `hasChat` 只是「订这个房间之前先确认它还在」—— 拿它去 `chatOf()` 会在**订阅那一刻**
         * 就把 actor 建出来，等于「打开侧栏里每个房间的流」= 全量构造，懒建白做。
         * 判据查库就行（一次主键点查）。
         */
        hasChat: async (chatId) =>
            chatId === PAGE_ASSISTANT_CHAT_ID ||
            (await store.listChats()).some((chat) => chat.id === chatId) ||
            (await store.workerChatOf(chatId)) !== undefined ||
            // Work（task id）没有聊天房，但可订事件流（ledger.changed / done）
            (await store.workOf(chatId)) !== undefined,
        bind: bindDiyApi,
    });

    info = (): DiyAppInfo => ({
        app: APP_ID,
        pid: process.pid,
        port: opts.port?.() ?? (config.port === 0 ? null : config.port),
        home: config.home,
        env: config.env,
        // `variant` 是老字段（读者还在用它）：现在 = 入口名（launch），两者不再各算一遍
        variant: config.launch,
        launch: config.launch,
        name: config.name,
        tools: config.tools,
    });

    const close = (): void => {
        maintenance.stop();
        dbQuery.dispose();
        stopSnapshotRefresh?.();
        stopSnapshotRefresh = undefined;
        lagMonitor?.stop();
        lagMonitor = undefined;
        void cpuProfileWatch?.stop();
        cpuProfileWatch = undefined;
        maintenanceScheduler = undefined;
        flowLoopSupervisor?.stop();
        flowLoopSupervisor = undefined;
        timerManager?.close();
        timerManager = undefined;
        if (workStepsTimer !== undefined) {
            clearInterval(workStepsTimer);
            workStepsTimer = undefined;
        }
        watchWiring?.stop();
        watchWiring = undefined;
        costNoticeWatch?.stop();
        costNoticeWatch = undefined;
        alertLedger.clear();
        if (cacheTtlTimer !== undefined) {
            clearInterval(cacheTtlTimer);
            cacheTtlTimer = undefined;
        }
        void mcpHub?.close();
        mcpHub = undefined;
        // 异步 Store 门面：isolated 时会让 worker 子进程退出（inline 时关连接）
        void store.close();
        rpc.close();
        closeSkillWatchers();
        subscribers.clear();
        for (const timer of streamFlushTimers.values()) clearTimeout(timer);
        streamFlushTimers.clear();
        streamPending.clear();
        activityFeed.reset();
        changeBus.reset();
        ops.reset();
        lastJobStates = new Map();
        cacheWasteMemo.clear();
    };

    // 装配汇总：一行说清各段耗时（以及总计）。卡顿排查第一眼就看这行。
    const totalMs = bootTimings.reduce((sum, item) => sum + item.ms, 0);
    const detail = bootTimings.map((item) => `${item.stage}=${Math.round(item.ms)}ms`).join(' ');
    log.warn(`[diy:boot] 装配完成 total=${Math.round(totalMs)}ms | ${detail}`);
    const slowest = bootTimings.reduce((a, b) => (a.ms >= b.ms ? a : b), { stage: 'none', ms: 0 });
    if (slowest.ms >= 500) {
        log.warn(`[diy:boot] 启动卡顿主因：${slowest.stage}（${Math.round(slowest.ms)}ms）`);
    }

    return {
        handle,
        resume,
        maintenance,
        handleUpgrade: rpc.handleUpgrade,
        rpcStreams: rpc.streams,
        info,
        warm: () => dbQuery.warm(),
        close,
    };
}
