// db.ts —— node:sqlite：实体身份 + 域表 + 记录表。
//
// 三层（设计见 ~/.diy/docs-archive/plans/2026-11-21-identity.md）：
//   entities  身份：一切可被引用的东西一行（id / type / created_at）。不做存储。
//   tasks     任务域：真源。标题、编号、正文、状态、工作目录都是真列。
//   projects  项目域：真源。项目只是任务的**字段**，不参与目录层级。
//   其余（entity_items / room_entries / journal_entries …）是**记录**：
//   属于某个实体、没有独立身份、不参与引用。
//
// 插件实体只在 entities 里有一行身份，payload 在插件自己的存储里 —— 我们不碰。

import { defaultBotTraitsOf } from './bot-defaults.js';
import { DEFAULT_SLOW_DB_MS } from './db-tracing.js';
import {
    eventScopeOf,
    isWorkItemPriority,
    workItemPriorityRank,
    type ApprovalMode,
    type FlowCatalog,
    type FlowEventRecord,
    type FlowMove,
    type WorkItemPriority,
} from '@diy-agent/protocol';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

/** 日志句柄：业务包只碰 OTel 接口（装配层装了 provider 才落地：jsonl + 终端行 + OTLP） */
const dbLog = logs.getLogger('entity-runtime:db');

/** 每个房间保留多少条**已收尾**的提问（与旧 `pruneAsks(id, 50)` 一致；pending 不计入） */
const ASK_KEEP_SETTLED = 50;
import {
    WORK_STORE_TABLES,
    LEGACY_WORK_STATUS,
    WORK_STATUS_SET,
    createWorkStore,
    createWorkItemStore,
    createWorkerLeaseStore,
} from '@diy-agent/work/store';
import type {
    ProjectInput,
    ProjectRecord,
    WorkInput,
    WorkRecord,
    WorkStatus,
    WorkItemInput,
    WorkItemRecord,
    WorkerLeaseAcquireInput,
    WorkerLeaseListFilter,
    WorkerLeaseRecord,
    WorkerLeaseWriteResult,
} from '@diy-agent/work/store';

// WorkItem 账本（workitem）的类型与常量真源在 @diy-agent/work/store；这里转手，老 import 不用改。
export type {
    ProjectInput,
    ProjectRecord,
    WorkInput,
    WorkRecord,
    WorkStatus,
    WorkItemInput,
    WorkItemRecord,
    WorkItemStatus,
    WorkItemTodo,
    WorkerLeaseAcquireInput,
    WorkerLeaseListFilter,
    WorkerLeaseRecord,
    WorkerLeaseStatus,
    WorkerLeaseWriteResult,
} from '@diy-agent/work/store';
export { WORKITEM_STATUSES } from '@diy-agent/work/store';
import { safeName } from '@diy-agent/agent/output-store';
import {
    collapseChatPrefixedJournal,
    forEachSessionSnapshot,
    renameSessionJournalFile,
    renameSessionJournalInChat,
} from '@diy-agent/agent/session-journal';
import { openDb, type DbWriter, type DbWriteStatement } from '@diy-agent/sqlite';

import { createSlowQueryObserver, type DbTracingOptions } from './db-tracing';

import { dirname, join, resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

import type { TokenUsage } from '@diy-agent/agent';
import {
    createTableSessionJournal,
    LEGACY_SESSION_TABLES,
    readBotSessionState,
    writeBotSessionState,
} from './session-journal-table';
import type { JournalSnapshot } from '@diy-agent/agent/session-journal';
import {
    attachArtifact as attachArtifactInDb,
    dropArtifact as dropArtifactInDb,
    listArtifacts as listArtifactsFromDb,
    updateArtifact as updateArtifactInDb,
    recordArtifacts,
    setArtifactStatus as setArtifactStatusInDb,
    type Artifact,
} from '@diy-agent/work';
import { newEntityId } from './id';
import { extractItemText, extractSessionText } from './history-text';
import { reindexHistorySearch } from './history';
import { entriesFromItems, type TimelineEntry } from '@diy-agent/agent/timeline-log';
import {
    cleanupLegacySnapshots,
    createSessionJournal,
    legacySessionCount,
    migrateLegacySessionState,
    removeSessionJournalsOfBot,
    renameSessionJournals,
    sessionJournalPath,
    verifySessionStorage,
    type SessionLog,
} from '@diy-agent/agent/session-journal';
import { appendJournalLine, sweepTaskDocs, taskDirOf as taskDirAt, trashTaskDir } from './task-dir';
import {
    PLACEHOLDER_MODEL_KEY,
    REHOUSE_PROJECT,
    applyMigrations,
    backupBeforeMigrate,
    missingMigrations,
    restoreBackup,
} from '@diy-agent/migration';

import { listAccountIdentities, resolveModelAccountId } from '@diy-agent/model-catalog';
import { offloadExistingToolOutputs } from './offload-existing';
import { removeChatOutputs } from '@diy-agent/agent/output-store';
import { describeFindings, verifyDatabase } from './verify-migrations';
import type { MigrationReporter, MigrationRuntime } from '@diy-agent/migration';

// 迁移体系对外的出口（实现全在 @diy-agent/migration，这里只转手）
export { appliedCount, MIGRATION_STEPS } from '@diy-agent/migration';
export type { MigrationReporter, MigrationStepEvent } from '@diy-agent/migration';
import type { AskAnswer, AskRequest, Delivery, Item, MessageKind, Chat, ChatStatus } from '@diy-agent/agent';

/**
 * 「一轮开了头、还没收尾」的标记（`turn_open`，一行一 bot）。
 *
 * 存在的理由：`completed` / `interrupted` 都不产条目，进程崩在那一段时磁盘上没留下
 * 任何「这轮开始过」的痕迹 —— 否则结局判据只能读成「正常结束」。
 * 轮开始写一行、收尾删一行；进程重启后还留着 = 上一轮没走到收尾。
 */
export interface OpenTurn {
    botId: string;
    turn: number;
    turnId: string;
    at: number;
}

/**
 * 一轮跑完后的结算事实（`turn_settlements` 表一行）。
 *
 * 与 `OpenTurn` 是**两件事**：那个是「开了没收尾」的临时标记（收尾即删），
 * 这个是「跑完了、结果如何」的永久账（一行一轮，随 chat 活到底）。
 * 存起来只为一件事：刷新后消息底下的结算行还能画出来。
 */
export interface TurnSettlementRow {
    botId: string;
    turnId: string;
    /** 轮号（房间内递增） */
    turn: number;
    /** 开始时刻（缺省 = 那一轮没报） */
    startedAt?: number;
    /** 结束时刻 —— 这一行存在的理由 */
    endedAt: number;
    /** 本轮实测用量（缺省 = 没拿到） */
    usage?: TokenUsage;
    /**
     * 本轮**实际生效**的模型键（例 `gh@commandcode/meta/muse-spark-1.3-contributor`）。
     *
     * 与 `pricing` 分开存：`pricing` 要求「有 usage + 模型有价目」，报错 / 被中断
     * 的轮次两样都没有 —— 那些轮次正是最需要看「用的什么模型」的。
     */
    modelKey?: string;
    /** 本轮花费（USD；缺省 = 模型无价目 / 没报用量，不写 0） */
    cost?: number;
    /**
     * 本轮计价快照（模型 / 价目 / 峰谷倍率）。
     *
     * 用 `unknown` 而不是 import 协议类型：db 只负责搬运（存 JSON、读出来还回去）。
     */
    pricing?: unknown;
    /** 本轮工具调用数（缺省 = 没报） */
    toolCalls?: number;
    /**
     * 本轮的重试记录（`TurnRetries` 整包；缺省 = 这一轮没重试）。
     *
     * 与 `reason` 同理用 `unknown`：db 只搬运（存 JSON），不解析次数与原因。
     */
    retries?: unknown;
    /**
     * 怎么结束的（`TurnEndReason` 整包）。
     *
     * 用 `unknown` 而不是 import 协议类型：db 层只负责搬运（存 JSON、读出来还回去），
     * 不解析、不依赖 `reason.type` 的联合 —— 让协议改枚举时这里一行都不用动。
     */
    reason?: unknown;
}

/** 一条草稿：某个容器里某个字段尚未提交的输入（value 由消费方解释） */
export interface Draft {
    field: string;
    value: unknown;
    updatedAt: number;
}

/** 任务日志的五种 kind（每种只回答一个问题；写错 kind = 以后查不到） */
export const JOURNAL_KINDS = ['decision', 'pitfall', 'review', 'progress', 'learn'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

/** bot 上下文条目的三种来路（2026-12-12，u256） */
export type BotMessageKind = 'in' | 'out' | 'note';

/** 写进 `bot_messages` 的一条（由 `TranscriptEntry` 投影而来） */
export interface BotMessageInput {
    message: unknown;
    turn?: number;
    /** 来源会话 + 会话内序号（今天是 `in` 条目的幂等键；去 chat 化之后换成上游 message id） */
    chat?: string;
    /** 旧数据的键（`chat ?? room`） */
    room?: string;
    seq?: number;
    /** 上游 item id（有了就优先用它做幂等键） */
    messageId?: string;
}

/** `bot_messages` 的一行 */
export interface BotMessageRow {
    seq: number;
    at: number;
    turn: number | null;
    kind: BotMessageKind;
    source: string | null;
    message: unknown;
}

/** 会话历史检索的一条命中（`chat.sessionHistory` 的返回项；含已折叠的退休行） */
export interface SessionMessageHit {
    seq: number;
    at: number;
    turn: number | null;
    kind: BotMessageKind;
    /** 已被压缩折叠（`retired_at IS NOT NULL`） */
    retired: boolean;
    /** 模型消息角色（user / assistant / tool） */
    role: string;
    /** 可读片段（按关键词取窗口；无关键词取开头） */
    snippet: string;
    /** 该条消息可读正文的总长度（字符） */
    chars: number;
}

/** 会话历史检索的条件（全部可选；全缺省 = 最近 20 条，含退休行） */
export interface SessionMessageQuery {
    /** 关键词（对 message 做 LIKE，大小写不敏感） */
    q?: string;
    turnFrom?: number;
    turnTo?: number;
    seqFrom?: number;
    seqTo?: number;
    limit?: number;
    /** 是否包含已折叠的退休行；缺省 true —— 压缩后的找回靠它 */
    includeRetired?: boolean;
}

/** 一条任务日志（append-only；房间级） */
export interface JournalEntry {
    seq: number;
    at: number;
    kind: JournalKind;
    text: string;
    /**
     * 这条日志讲的是**哪条账本条目**（`work_items.id`）；空/缺省 = 任务级。
     *
     * 为什么要它（2026-11-27 用户）：「决策」不该是第二本账 —— 一条决策天然属于某条WorkItem，
     * 记在 journal 上再按 workitem 过滤，就是那条WorkItem的「决策」列表；而 journal 本身还是 append-only，
     * 不需要维护「这条决策还有效吗」。
     */
    workitemId?: string;
}

/**
 * 一次提问的持久化记录。
 *
 * ask 不阻塞（工具立即返回、run 照常结束），所以「还在等回答」这个状态本来只在
 * `AskGate` 的内存里 —— 进程一重启卡片就消失，而模型那边早以为问过了。
 * 待答也必须落库。
 */
export interface AskRecord {
    askId: string;
    entityId: string;
    /** 提问时刻 */
    at: number;
    request: AskRequest;
    /**
     * `expired` = 过期（`cancelled` 的一种）：不是环境没了，是它依赖的状态翻篇了
     *（提问者开了新一轮 / 同一个人又提了一次问）。单独存一个值，是为了重启后
     * 卡片还能说清「为什么没答成」，而不是笼统的「已失效」。
     */
    state: 'pending' | 'answered' | 'cancelled' | 'expired';
    answer?: AskAnswer;
    reason?: string;
    settledAt?: number;
}

/** 实体身份（`entities` 一行）：可被引用的最小信息 */
export interface EntityRecord {
    id: string;
    type: string;
    /**
     * 创建时刻（域表自己的 `created_at`）。
     *
     * `bots` 分支**没有**这个数：`bots.created_at` 已在 099 删掉（零读端），
     * 而唯一的消费方只看 `type`（`app.ts` 的「这是哪种实体」标签）。
     */
    createdAt?: number;
}

/**
 * 任务状态：**只有两态**，就是 GitHub issue 的 open / closed
 * （用户 2026-11-28：closed 的从项目树藏起来）。
 *
 * 以前是三态 todo / doing / done，后来降成两态但只靠 UI 侧归一（`LEGACY_STATUS`）。
 * 2026-12-06 收口：**写入这一层就只认这两个词**。理由很实在 —— 「归一」放在读取侧，
 * 意味着库里可以有任意脏值而不报错，只是显示时被折一下；脏值一旦写进去就再也
 * 分不清「这是 todo 折过来的 open」还是「某个脚本手写的乱码」。
 *
 * 与 `workitem` 的三种状态（open / doing / done）别混：那是WorkItem账本自己的词，
 * 任务状态里的人手填结论没有「进行中」（真在跑没在跑看会话）。
 */
/** 投递时的入队信息：崩溃后据此重新投递 */
export interface DeliveryInput extends Omit<Delivery, 'updatedAt'> {
    /**
     * 这条投递要送出去的正文（2026-11-28）。
     *
     * 为什么记在这里：恢复投递时若还要回 `entity_items` 找正文，就存在「找不到 → 判失败」
     * 这条伪路径（曾经的 LIMIT 200 窗口让它真的误报过）。投递日志自己带着要投的东西，
     * 就不需要外部世界配合。
     */
    text?: string;
    /** 谁发的（db 列名沿用 `mode`，但值已从 `next-step/next-turn` 改成 `human/system`） */
    mode?: MessageKind;
    turn?: number;
    turnId?: string;
}

/** `bots` 表的一行：**领域实例**（一个任务/项目一个），profile 只是它的出生模板 */
export interface BotRow {
    readonly id: string;
    /** 模型（2026-12-09 起直接长在 bot 上：出生模板已删，这里是唯一一处） */
    readonly modelKey?: string;
    /** 界面标记色（2026-12-09 从出生模板搬来；「彻底去掉」是下一步） */
    readonly color?: string;
    /** 人格段（同上，从 `instructions` 搬来） */
    readonly instructions?: string;
    /** 推理强度（同上） */
    readonly reasoningEffort?: string;
    /** task / project / global */
    readonly domainType: string;
    /** global 没有领域 id */
    readonly domainId?: string;
    /**
     * 审批挡覆盖（2026-12-30 Work #276）：只对 project bot 有意义。
     * 缺省 = 跟随全局默认（`<home>/flow/settings.json`，缺省 auto）。
     */
    readonly approvalMode?: ApprovalMode;
}

/**
 * 核心（对话循环 / 会话 / 投递）真正用到的 Store 视图（2026-12-14 #73）。
 *
 * 为什么要有：`Store` 有 100+ 个方法（域表读写 / 迁移 / 工具落点全在里面），
 * 而核心只用到 31 个。用 `Pick` 显式列出来，把「核心到底依赖什么」变成**类型事实** ——
 * 这是「最小 agent 组」的判据：核心的 store 面越小，它越容易被 copy 出去当 lib。
 *
 * 新加方法时：只有核心真的要用才往这里加；域相关的一律用 `Store` 全量。
 */
export type CoreStore = Pick<
    Store,
    | 'appendItem'
    | 'appendJournal'
    | 'asksOf'
    | 'chatEntries'
    | 'chatStatusOf'
    | 'closeTurn'
    | 'countItemsOf'
    | 'heartbeatWorkerLease'
    | 'deleteDraft'
    | 'deleteInterruptedFacts'
    | 'itemOf'
    | 'itemsOf'
    | 'journalOf'
    | 'lastHumanChatAt'
    | 'lastItemsOf'
    | 'listChats'
    | 'listDeliveries'
    | 'listFlowEvents'
    | 'listWorkItems'
    | 'maxOrderTurnOf'
    | 'openTurn'
    | 'openTurns'
    | 'pendingDeliveries'
    | 'putAsk'
    | 'saveChat'
    | 'saveSettlement'
    | 'workOf'
    | 'seqOf'
    | 'sessionJournal'
    | 'setDelivery'
    | 'setChatStatus'
    | 'textOf'
    | 'turnSettlements'
    | 'workerLeaseBySession'
>;

// ── 委派记录 + 回执（批 25 / P0-2；迁移 145 建表；迁移 154 收为 C1 薄叠加）────────────
//
// C1（2026-12-29 u1）：`work_delegations` 挂在 `work_worker_leases` 上（Lease 1:N Delegation；
// 唯一键 `(lease_id, request_id)`）；评审态 `review_state` 不再与 lease 状态互抄。
// 父 Work / 子 session / 租约状态不落 work_delegations 列 —— 一律按 lease_id JOIN 投影出来。
export type DelegationReviewState = 'not_requested' | 'pending' | 'approved' | 'rejected' | 'merged' | 'abandoned';

export type DelegationLeaseStatus = 'active' | 'released' | 'expired' | 'revoked';

export interface DelegationRecord {
    id: string;
    /** 执行租约 id（`work_worker_leases.id`；NOT NULL） */
    leaseId: string;
    /** 只读投影：lease.work_id（父 Work） */
    parentWorkId: string;
    /** 只读投影：lease.session_id（worker session） */
    childWorkId: string | null;
    /** 只读投影：lease.status（执行事实） */
    leaseStatus: DelegationLeaseStatus | null;
    parentWorkItemId: string | null;
    requestId: string;
    revision: number;
    attempt: number;
    reviewState: DelegationReviewState;
    createdAt: number;
    updatedAt: number;
}

export interface DelegationEventRecord {
    seq: number;
    eventId: string;
    delegationId: string;
    parentWorkId: string;
    kind: string;
    replyTo: string | null;
    artifactVersion: number | null;
    attempt: number;
    at: number;
    data: Record<string, unknown> | null;
}

export interface DelegationInsertInput {
    id: string;
    /** 执行租约 id（必填；父 Work / 子 session 从租约投影） */
    leaseId: string;
    parentWorkItemId?: string | null;
    requestId: string;
    /** 默认 = 该租约的 fencing token（执行尝试号） */
    attempt?: number;
    createdAt?: number;
}

export interface DelegationEventInput {
    eventId: string;
    delegationId: string;
    parentWorkId: string;
    kind: string;
    replyTo?: string | null;
    artifactVersion?: number | null;
    attempt: number;
    at: number;
    data?: Record<string, unknown> | null;
    /** 本次事件要同事务落到的下一个评审态（created=false 时不改） */
    reviewState?: DelegationReviewState;
}

export interface DelegationFilter {
    /** 按 lease.work_id 筛（父 Work） */
    parentWorkId?: string;
    /** 按 lease.session_id 筛（子 session） */
    childWorkId?: string;
    leaseId?: string;
    reviewState?: DelegationReviewState;
}

export interface DelegationEventFilter {
    parentWorkId?: string;
    delegationId?: string;
    sinceSeq?: number;
    limit?: number;
}

/** work_delegations 行 + 按 lease JOIN 出来的投影列（lease_work_id / lease_session_id / lease_status） */
function delegationRowOf(row: Record<string, unknown>): DelegationRecord {
    const text = (key: string): string | null =>
        row[key] === null || row[key] === undefined ? null : String(row[key]);
    const leaseStatus = text('lease_status');
    return {
        id: String(row['id']),
        leaseId: String(row['lease_id']),
        parentWorkId: String(row['lease_work_id'] ?? ''),
        childWorkId: text('lease_session_id'),
        leaseStatus:
            leaseStatus === 'active' ||
            leaseStatus === 'released' ||
            leaseStatus === 'expired' ||
            leaseStatus === 'revoked'
                ? leaseStatus
                : null,
        parentWorkItemId: text('parent_workitem_id'),
        requestId: String(row['request_id']),
        revision: Number(row['revision']),
        attempt: Number(row['attempt']),
        reviewState: String(row['review_state']) as DelegationReviewState,
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
    };
}

function delegationEventRowOf(row: Record<string, unknown>): DelegationEventRecord {
    const text = (key: string): string | null =>
        row[key] === null || row[key] === undefined ? null : String(row[key]);
    let data: Record<string, unknown> | null = null;
    if (typeof row['data'] === 'string' && row['data'] !== '') {
        try {
            data = JSON.parse(row['data']) as Record<string, unknown>;
        } catch {
            data = null;
        }
    }
    return {
        seq: Number(row['seq']),
        eventId: String(row['event_id']),
        delegationId: String(row['delegation_id']),
        parentWorkId: String(row['parent_work_id']),
        kind: String(row['kind']),
        replyTo: text('reply_to'),
        artifactVersion:
            row['artifact_version'] === null || row['artifact_version'] === undefined
                ? null
                : Number(row['artifact_version']),
        attempt: Number(row['attempt']),
        at: Number(row['at']),
        data,
    };
}

export interface Store {
    readonly db: DbWriter;
    /**
     * 全部领域 bot（`bots` 表）。
     *
     * 与 `listBotProfiles` 是两层：profile 是**出生模板**（一类房间共用一份），
     * bot 是**领域实例**（一个 task/project 一个）。
     *
     * 以前这里写着「表不存在（老库还没跑 028）→ 空数组」。028 是启动迁移的一部分，
     * 走到这个调用时表一定在 —— 那个分支永远不可达，留着只会让人以为「还有没跑 028 的库」。
     */
    listBots(): BotRow[];
    /**
     * 写某个 bot 实例的模型覆盖（2026-12-04）：`null` = 清掉覆盖、回到继承出生模板。
     * 只改这一行；调用方负责让它生效（重建房间 actor，session 才会用新模型）。
     */
    setBotModel(botId: string, modelKey: string | null | undefined, reasoningEffort?: string | null): void;
    /**
     * project bot 的审批挡覆盖（2026-12-30 Work #276）：没有行 / 没设 / 无效值 → null（跟随全局）。
     * 只读 `type='project'` 且未软删的那一行。
     */
    projectApprovalModeOf(projectId: string): ApprovalMode | null;
    /** 写 project bot 的审批挡覆盖：null = 清掉（跟随全局）；返回是否改到了行（没有 project bot 行 = false） */
    setProjectApprovalMode(projectId: string, approvalMode: ApprovalMode | null): boolean;
    /**
     * 保证某个领域对象有自己的 bot：有就返回它，没有就按该类型模板建一个。
     *
     * 建房时调它 —— 否则新任务的成员只能退回「按类型取模板」的旧口径，
     * 于是同一台机器上老房间用实例 id、新房间用 profile id，两种语义并存。
     *
     * 2026-12-09 起**不再需要出生模板**：`bot_profiles` 已删，公共字段（颜色 / 人格 /
     * 模型 / 推理强度）就长在 `bots` 这一行上，名字仍从依附对象派生（`derivedName`）。
     */
    ensureBot(domainType: string, domainId: string): string;
    /**
     * 软删一个 bot（2026-12-06，059）：打 `deleted_at` 戳，记录留着。
     *
     * 为什么软删而不是硬删（用户 2026-12-06 原话）：「bot 应该被软删除，即不再 chat 里出现，
     * 也许恢复的时候还能用得上」—— spec 把某个阶段删了又要加回来时，同一个 bot 能接着用，
     * 它的 session 历史（按 botId 索引）也不断。
     *
     * 幂等：已删的再删一次不报错（不动原来的时间戳），返回 false 表示「本来就不存在或已删」。
     */
    softDeleteBot(botId: string): boolean;
    /**
     * 把软删的 bot 复活（清 `deleted_at`）。
     *
     * 返回 true = 真的从死变活；false = 没这个 bot 或它本来就活。
     * 成员关系不用恢复：成员是 `bots.domain_id` 派生的（2026-12-10 起没有 `room_members` 这份拷贝）。
     */
    restoreBot(botId: string): boolean;

    // ── 提问（ask 不阻塞，待答状态必须落库）──────────────────
    /** 写一条提问：新建 pending / 收尾时改成 answered | cancelled（幂等） */
    putAsk(record: AskRecord): void;
    /** 某个容器的提问（旧→新，含 pending 与已收尾） */
    asksOf(entityId: string): AskRecord[];

    // ── 实体身份 ───────────────────────────────────────────────
    /** 身份行（不含域数据）；插件实体的 payload 不在我们这儿 */
    entityOf(id: string): EntityRecord | undefined;

    // ── 任务域（真源）─────────────────────────────────────────
    listWorks(): WorkRecord[];
    workOf(id: string): WorkRecord | undefined;
    /** upsert；新任务分配一个永不回收的 number */
    saveWork(work: WorkInput): WorkRecord;
    /**
     * 任务的产物目录（`<数据根>/tasks/2026-11-21/<id>/`）：由创建日派生，**只算路径不创建**。
     * `:memory:` 库或不是任务时返回 undefined。
     */
    taskDirOf(id: string): string | undefined;

    // ── 项目域（真源）─────────────────────────────────────────
    listProjects(): ProjectRecord[];
    projectOf(id: string): ProjectRecord | undefined;
    saveProject(project: ProjectInput): ProjectRecord;

    // ── 任务的WorkItem账本（task 私有；2026-12-09 起只有一级：一个条目就是一条工作）──────
    /** 某任务的全部 workitem（创建序）。**不是实体**：没有 number / 不进侧栏 */
    listWorkItems(workId: string): WorkItemRecord[];
    /**
     * 一条 workitem 的**原始行**（`work_items` 的全部列，按列名给）。
     *
     * 为什么另开一个口而不是把 `WorkItemRecord` 序列化：详情页的「源码」要回答的是
     * 「数据库里到底存了什么」—— 投影（`WorkItemRecord`）会补缺省值、换算字段名，
     * 拿它当「原文」给用户看，等于让人以为库里就长这样。
     */
    workItemOf(workId: string, workItemId: string): WorkItemRecord | undefined;
    /** upsert；新 workitem 分配 `u<n>`（不回收），显式给的 id 必须已存在 */
    saveWorkItem(workitem: WorkItemInput): WorkItemRecord;
    /** 删一个 workitem；返回是否真删了（幂等） */
    removeWorkItem(workId: string, workItemId: string): boolean;

    // ── worker 租约（批 11 / u42；迁移 148 建表）──────────────────
    /**
     * owner bot 派活：建 worker bot（origin=worker · parent_bot_id）+ Session（1:1 该 WorkItem）
     * + lease 行（fencing token = 每 WorkItem 单调 +1）。
     * 事务内；同 WorkItem 已有 active 租约 → 报错（先 revoke 或等过期）。
     */
    acquireWorkerLease(input: WorkerLeaseAcquireInput): WorkerLeaseRecord;
    /** 续期（心跳）：worker 只能续自己的 + token 要匹配；人 / owner bot 不受持有者限制 */
    heartbeatWorkerLease(input: { leaseId: string; token: number; callerBotId?: string }): WorkerLeaseRecord;
    /** worker 干完 / owner 代收：active → released + 清 assignee */
    releaseWorkerLease(input: { leaseId: string; token?: number; callerBotId?: string }): WorkerLeaseRecord;
    /** owner / 人回收：active → revoked + 清 assignee（同 workitem 可再 acquire → 新 token） */
    revokeWorkerLease(input: { leaseId: string; reason?: string; callerBotId?: string }): WorkerLeaseRecord;
    /** 查租约（读路径先懒判过期） */
    listWorkerLeases(filter?: WorkerLeaseListFilter): WorkerLeaseRecord[];
    /** 显式跑一遍过期懒判（返回判掉了几条） */
    reclaimExpiredWorkerLeases(input?: { workId?: string }): { expired: number; leases: WorkerLeaseRecord[] };
    /** worker 写 deliverable / receipt（fencing token 校验；不匹配 → 拒） */
    writeWorkerOutput(input: {
        workId: string;
        workitemId: string;
        workerBotId: string;
        fencingToken: number;
        deliverable?: string;
        receipt?: string;
    }): WorkerLeaseWriteResult;

    /** 验收一条 WorkItem（done → closed；open 拒绝） */
    acceptWorkItem(workId: string, workItemId: string): WorkItemRecord;
    /** 打回一条 WorkItem（done → open） */
    rejectWorkItem(workId: string, workItemId: string): WorkItemRecord;
    /** 收掉这个 Work 下全部 done 的 WorkItem（flow-loop 自动挡用）—— 返回被收掉的 id */
    acceptDoneWorkItems(workId: string): string[];
    /** 追加一条执行事件（`work_flow_events`，Work 级；只追加历史，不作闸门） */
    appendFlowEvent(event: FlowEventRecord): void;
    /** 某个 Work 的执行事件（按时间正序） */
    listFlowEvents(workId: string): FlowEventRecord[];
    /**
     * 每个 Work 的**最后活动时刻**（毫秒；u81 只记录 / 只读展示，不做门禁）：
     * 取这个 Work 自己 / 它的 WorkItem / journal / 产物 / flow 事件 / worker 租约 中最晚的那个。
     * 缺省（没有任何活动）不含这个 key。
     */
    lastActivityAtByWork(workIds: readonly string[]): Record<string, number>;
    /** 单个 Work 的最后活动时刻；没有 → undefined */
    workActivityAt(workId: string): number | undefined;
    /**
     * 每个 Work 的**优先级投影**（2026-12-30 Work #278）：= 它全部 WorkItems 的最大优先级（P0 最高）。
     * 只读投影（不落列、不迁移）；一个 WorkItem 都没设 priority 的 Work 不出键。
     */
    priorityByWork(workIds: readonly string[]): Record<string, WorkItemPriority>;
    /** 阶段动作（advance / skip / reject / assess）：改 work_works.flow_current + 追加事件 */
    moveWorkFlow(
        workId: string,
        action: FlowMove,
        opts: { target?: string; reason?: string; by?: 'human' | 'bot' | 'system' },
        ctx: { catalog: FlowCatalog | null | undefined },
    ): { work: WorkRecord; flowCurrent: string | null };

    // ── 委派记录 + 回执（批 25 / P0-2；154 收为 C1 薄叠加）────────────
    /** 插入一行；唯一键 `(lease_id, request_id)` 冲突时返回已存在那行（created=false） */
    insertDelegation(input: DelegationInsertInput): { row: DelegationRecord; created: boolean };
    delegationOf(id: string): DelegationRecord | undefined;
    /** 按 (父 Work, requestId) 查最新一条（经 lease 关联） */
    delegationByRequest(parentWorkId: string, requestId: string): DelegationRecord | undefined;
    /** 按 created_at 正序 */
    listDelegations(filter?: DelegationFilter): DelegationRecord[];
    /** 追加回执（event_id 唯一：已存在返回已存在那行，created=false）；带 reviewState 时同事务改评审态 */
    appendDelegationEvent(input: DelegationEventInput): { row: DelegationEventRecord; created: boolean };
    /** 按 seq 正序 */
    listDelegationEvents(filter?: DelegationEventFilter): DelegationEventRecord[];

    /** worker 租约按 id 查（PR-B；委派收口/停止时按 delegation.leaseId 操作租约） */
    workerLeaseOf(leaseId: string): WorkerLeaseRecord | undefined;
    /** worker 租约按 Session（chat id）查最新一张（停止/回收时从 childWorkId 反查租约） */
    workerLeaseBySession(sessionId: string): WorkerLeaseRecord | undefined;
    /**
     * worker Session 的 Chat 投影（PR-B；u78 租约 = Work 级）：从租约 + 它的 Work 算出一个可运行的 Chat spec
     *（type='worker'，data 带 title / dir / projectId / workId / leaseId）。
     * 不进 listChats（不进侧栏）；chatOf 拿不到房间时回退到它。
     */
    workerChatOf(sessionId: string): Chat | undefined;

    /**
     * 旧容器接口（**兼容层**）：把 `Chat` 拆成/拼回 entities + tasks / projects。
     * 新代码请直接用 `saveWork` / `saveProject`；这里只为 UI 与服务端路由平滑迁移。
     * core 只有 project / task 两类容器 —— 其它类型走实体会话，不走 Chat。
     *
     * 批 11 / u43：`listChats()` **不再派生 task 房**（Work 没有自己的聊天房），
     * 只给 dir bot 房（`type='project'`）+ 内置房；`saveChat('task')` 仍保留写入兼容。
     */
    saveChat(chat: Chat): void;
    listChats(): Chat[];
    /** 房间的生命周期状态；没有行 = active（老库 / 普通房间） */
    chatStatusOf(chatId: string): ChatStatus;
    setChatStatus(chatId: string, status: ChatStatus): void;
    /**
     * 删除容器及其**全部从属数据**（消息 / 公共日志 / 成员 / 会话快照 / 投递 / 域行）。
     * 只删一个 id：项目下任务的级联由调用方（server）决定，库里不懂项目/任务。
     */
    deleteChat(chatId: string): void;
    /**
     * 这个房的产物清单（新→旧）。
     *
     * `workItemId` 给了就返回「挂在它名下的 + 房间级的（`workitem_id = ''`）」—— 房间级那些是
     * 「整个任务共用的东西」（任务文档、扫尾脚本），看哪条WorkItem时都该在。
     */
    listArtifacts(chatId: string, workItemId?: string): Artifact[];
    /** 标死 / 救活（lab 停了、文档被删了）；`checked_at` 记这次判断的时刻 */
    setArtifactStatus(chatId: string, url: string, status: 'live' | 'gone'): void;
    /**
     * 显式挂 / 改 / 删产物（模型用 `work_artifact` 工具调，见 tools/artifacts.ts）。
     *
     * 与落消息时的自动捕获是**两条路**：自动那条只认「当时有 doing 的WorkItem」，
     * 归属经常落不到具体WorkItem上；用户说「这条是 X 的产物」「把那个地址换掉」时走这条。
     */
    attachArtifact(
        chatId: string,
        input: { url: string; kind?: Artifact['kind']; label?: string; title?: string; workItemId?: string },
    ): Artifact;
    updateArtifact(
        chatId: string,
        input: {
            url: string;
            newUrl?: string;
            label?: string;
            title?: string;
            workItemId?: string;
            status?: 'live' | 'gone';
        },
    ): boolean;
    dropArtifact(chatId: string, url: string): boolean;
    /** 追加一条任务日志（append-only；回放用 `journalOf`） */
    appendJournal(
        chatId: string,
        input: { kind: JournalKind; text: string; at?: number; workitemId?: string },
    ): JournalEntry;
    /**
     * 追加一条**账本变更档案**（2026-12-12，u253：从事件流搬出来的子表）。
     *
     * 与 `appendEvent` 分开：这本档案只服务「这条WorkItem改过什么」（`workitem_history` 工具与
     * 账本页），语义上属于账本而不是「领域事件」。
     */
    /** 某任务最近的账本变更档案（新→旧） */
    /*
     * `eventsOf()` 已删（2026-12-12，u271）：事件流 u254 停写之后它是唯一读入口，而它**零调用方**
     * —— 历史行该看的地方分别是 `journal`（日志）、`workitem_events`（账本变更）、`entity_items`
     *（时间线），`events` 表本身随迁移 101 一起删了。
     */
    /** 最近 N 条任务日志（时间正序；缺省 24） */
    journalOf(chatId: string, limit: number): JournalEntry[];
    /**
     * 追加 bot 上下文条目（2026-12-12，u256）。
     *
     * 这是 **TurnEngine 的真源**：`in` = 它收到的（`source` 幂等，重启重投不会多一行）、
     * `out` = 它产出的（含 thinking / 工具往返）、`note` = 压缩占位。
     * 今天是**双写**（jsonl 还在写，等 u257 把 `load()` 改成读这张表再停）。
     */
    appendBotMessages(botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void;
    /** 某 bot 的上下文条目（新→旧；`limit` 缺省 = 全部） */
    botMessagesOf(botId: string, limit: number): BotMessageRow[];
    /**
     * 会话历史检索：按关键词 / 轮号 / seq 查这个 bot 的会话消息（**含已折叠的退休行**，
     * 按 seq 升序返回）。压缩只是把它们标 `retired_at`，原文一直在表里 —— 这是找回旧历史的入口。
     */
    searchBotMessages(botId: string, query?: SessionMessageQuery): SessionMessageHit[];
    /**
     * chatId → 成员。**派生**的：一个领域一个 bot（`bots.domain_id`），单 bot 私聊口径。
     *
     * 2026-12-10（u235 步 D）：`room_members` 这张拷贝表已删 —— 它存的东西
     * （谁在这个房里）本来就能从 `bots.domain_id` 算出来，而每多存一份就多一处「忘了同步」。
     */
    setDelivery(delivery: DeliveryInput): Delivery;
    listDeliveries(chatId: string): Delivery[];
    /** 崩溃恢复：还没送达的投递（queued / delivering） */
    pendingDeliveries(chatId: string): Array<DeliveryInput & { messageId: string }>;
    /**
     * **全实例**还没送达的投递，按房间分组（房间 id → 条数）。
     *
     * 为什么要有（2026-12-08「恢复清单」）：启动时该不该恢复某个房间，得先知道
     * 「谁还有活在排队」。以前只能逐房间 `pendingDeliveries`，那对一个 83 个房间的库
     * 就是 83 次查询 —— 而它正是我们刚花力气从启动路径上摘掉的那种 N+1。
     * 一条 GROUP BY 就够：这张表只留未完结的行，候选集本来就小。
     */
    pendingByChat(): Record<string, number>;
    /**
     * **上一进程留下的**投递数（按房间）——「因重启断掉」的那批。
     *
     * 与 `pendingByChat` 的区别：那个数「现在还有多少未完结」（含此刻正在跑的），
     * 这个只认「早于 `bootAt`、且还没有人把它跑完」的账：
     *   · `pending` —— 排上队、本进程起来后没再动过（`updated_at < bootAt`）；
     *   · `working` —— 已取走开始跑，**且那一轮还没收尾**（`turns.ended_at IS NULL`），
     *     轮也开始于本进程之前（`started_at < bootAt`）。
     *
     * 为什么它必须是唯一判据（2026-12-13 用户：「我只需要重启后列出上次打断的」）：
     * 以前用「房间 2 分钟没产出」猜，历史脏行（2026-12-11 之前 `turns` 还没有表）
     * 会被一起当成孤儿列出来。实现里用 `EXISTS turns` 把这类历史行排除。
     */
    interruptedByChat(bootAt: number): Record<string, number>;
    /**
     * 消息正文（按 messageId）。
     *
     * **只给老数据兜底**：2026-11-28 起投递自己带正文（`DeliveryInput.text`），恢复投递
     * 不再需要外部世界配合。这里留给迁移前写下的历史行（它们的 `text` 是 NULL）。
     */
    textOf(chatId: string, messageId: string): string | undefined;
    /**
     * 任意类型的条目原文（按 item id）。
     *
     * `textOf` 只认 `type === 'chat'`（重投人话用）；崩溃恢复**重投 step_next 排的下一轮**时
     * 要还原那条 notice（`type === 'notice'`、`data.kind === 'step-next'`）——恢复投递不能丢
     * 掉它的 `notify` 身份，否则下一轮模型会把它当成一条普通 chat 消息。故另开这个只按 id 查的入口。
     */
    itemOf(chatId: string, itemId: string): Item | undefined;
    /**
     * 清理已完结的投递（2026-11-28）。**未完成的永不删**。
     *
     * 两档：
     *   · 早于 `clearTextBefore` 的终态行 → 只清 `text`（保留 message_id / bot_id / state / 时间，
     *     排查仍然查得到「哪条、给谁、什么结局」）
     *   · 早于 `dropBefore` 的终态行 → 整行删
     */
    pruneDeliveries(options: { clearTextBefore: number; dropBefore: number }): {
        cleared: number;
        dropped: number;
    };
    /**
     * 某成员会话的**唯一持久化入口**：增量日志（append-only）。
     *
     * 旧格式（`session_state.entries` / `sessions/*.json`）在 `openStore` 时一次性迁成
     * `.jsonl` 并 DROP TABLE；运行时不再有第二条路径。
     */
    /** 会话日志：**一个 bot 一条**（跨房间连续；房间维度由 entry.source 与 cursors 记） */
    sessionJournal(botId: string): SessionLog;
    /** 记下「这个成员开始了第 turn 轮、还没收尾」（轮开始时写，收尾时删） */
    openTurn(chatId: string, record: OpenTurn): void;
    /** 这一轮走到收尾了，销掉标记 */
    closeTurn(chatId: string, botId: string): void;
    /** 还挂着没收尾的轮（重启后非空 = 上次没跑完的那几个） */
    openTurns(chatId: string): OpenTurn[];
    /**
     * 记下一轮的**结算事实**（收尾时写，一行一轮，永远不删）。
     *
     * 为什么要一张表：`turn.end` 只是广播，刷新后历史轮次的 `endedAt` / `usage` / step 数
     * 就全没了 —— 消息底下的结算行（`完成 · 3m12s · 12.4k tokens`）整行消失。
     * 原先的假设是「结算行靠持久条目（notice / error）说清了」，但那只对**出错 / 中断**
     * 的轮成立：正常完成的轮一条 notice 都不落（`endFooterOf(completed)` 返回 undefined）。
     */
    saveSettlement(chatId: string, fact: TurnSettlementRow): void;
    /** 这个房间所有轮的结算事实（按轮号升序）：`chat.history` 一并下发，结算行靠它 */
    turnSettlements(chatId: string): TurnSettlementRow[];
    /**
     * 撤掉某一轮的「中断」事实（那一轮其实还会续跑 / 续跑完了）。
     *
     * 误报的来路：重启时看到 `turn_open` 就报「没跑完」，但 diy 的恢复会**按原 turn 号重放投递**
     * （`deliveries.state='delivering'`），同一轮随即续跑 —— 于是磁盘上留下一条与后续内容
     * 自相矛盾的事实，且因为「续跑完成不产条目」它会永远是该轮的最后一条轮级事实（结局被误标）。
     *
     * 为什么是 DELETE 而不是补条目：items 没有「更新 / 撤回」通道（事件只有 append 型 `item`），
     * 补一条只会让消息流里多一条噪音。删库的代价是在线页面（只做增量）要刷新才消失 ——
     * 这个调用点全在重启后，页面对应的那次重连本来就会重拉。
     */
    deleteInterruptedFacts(chatId: string, turnId: string, botId: string): number;
    /**
     * 公共日志 = **从 items 派生**（2026-12-11，u240：一份日志、两种投影）。
     *
     * 以前它是 `room_entries` 表；那张表从今天起不再写、只作为历史快照留档
     * （迁移 085 改名 `room_entries_v0`）。派生规则见 `entriesFromItems`：
     * `u-*` / `c-*` 的 chat item，`u-*` 里 `scope: 'trace'` 的不进日志。
     *
     * 为什么读端也派生而不是定期回填表：两份数据必然漂（这正是 u240 要解的），
     * 而房间条目就是「读出来给谁看」的投影 —— 每次现算，唯一真源只有 items。
     */
    chatEntries(chatId: string): TimelineEntry[];
    /**
     * `ensureInit()` 要的两个最大值（`order` / `turn`）：走 SQL 聚合。
     *
     * 以前它把整房条目读进 JS 再循环取 max（生产最大一房 1.5 万条、每次造 actor 一遍）。
     */
    maxOrderTurnOf(chatId: string): { order: number; turn: number };
    appendItem(chatId: string, item: Item): Item;
    itemsOf(chatId: string, afterSeq: number): Item[];
    /**
     * 按**条目 id** 取若干条（`workitem.source_message_id` 指向它）。找不到的 id 静默缺席 ——
     * 消息可能已被剪 / 老数据没有来源，调用方按「不知道」处理，不要报错。
     *
     * 为什么不复用 `itemsOf(chatId)` 再过滤：那是把整个房间的消息全 `JSON.parse` 一遍
     * 就为拿 N 条原话；而这张表随历史线性涨（界面上 5 秒轮询一次）。一次 `IN` 查询只读命中的行。
     */
    itemsByIds(ids: readonly string[]): Item[];
    /**
     * 按**行号**取若干条（`chat_entries.seq`）—— 来源引用的可靠身份（`item.id` 历史上有重复）。
     */
    itemsBySeqs(seqs: readonly number[]): Item[];
    /**
     * 某个房间**最后 n 条**（仍按 seq 升序返回）。
     *
     * 为什么要有（2026-11-26 实测）：`chat.history` 一次回包 **5.7 MB** —— 6000+ 条 items
     * 全量发给浏览器，JSON.parse + 渲染就是那 2~5 秒的长任务（用户「切任务很慢」）。
     * 展示层只需要「最近的」；更早的历史由用户主动要（`limit<=0` 时仍走 `itemsOf` 全量）。
     *
     * 走 `items_entity(entity_id, seq)` 倒序取 n 行，只 JSON.parse 这 n 条 —— 服务端也省掉
     * 了把几千条解析出来的开销。
     */
    lastItemsOf(chatId: string, n: number): Item[];
    /** 条目总数（分页时要告诉界面“上面还有多少条”，别为了数它把全量都解析一遍） */
    countItemsOf(chatId: string): number;
    seqOf(chatId: string): number;
    /** 某个容器的全部草稿（composer / ask:<id> …） */
    listDrafts(chatId: string): Draft[];
    /** 写一条草稿；value 为空内容 = 删除（不存空行） */
    putDraft(chatId: string, field: string, value: unknown): Draft | undefined;
    deleteDraft(chatId: string, field: string): void;
    /**
     * 有草稿的容器 id，按种类分开：`input`（发言框 / 对话框表单）与 `ask`（提问卡半填答案）。
     * 一次扫描查完避免 N+1。
     *
     * 目前只有 `input` 有运行时消费者（侧栏 ✎）；`ask` 这一半没人读 —— 侧栏的 `?` 数的是
     * 提问本身的未决数（`Actor.pendingAsks`），不是「答了一半的草稿」：提问卡已经在时间线上
     * 摆着，再加个 `?` 只是噪音。留着这一半是为了让分类被测试钉住（见 db.test.ts），
     * 等真出现第二个消费者再用。
     *
     * 为什么不合成一个列表：合起来就分不出「发言框有字」和「提问答了一半」，而这两件事
     * 在侧栏该不该亮是相反的。
     */
    draftOwnersByKind(): { input: string[]; ask: string[] };
    /**
     * 容器 id → 最后一条 item 的时刻（毫秒）。侧栏「最后活动」用，一次查完避免 N+1。
     *
     * 这是**投影**不是事实：`chats` 表故意不存 updated_at —— 那条路径要改名 / 改状态 /
     * 加成员 / 发消息四个写点都记得盖章才不会漂。这里的 smell 就一条：只反映「聊过」，
     * 改个名字不算活动（见 ## 讨论）。没有 item 的容器不出现在结果里（由调用方显示「—」）。
     *
     * 实现是**逐房间** `ORDER BY at DESC LIMIT 1`（2026-11-28）：走 `items_entity_at` 的 seek，
     * 只读命中那一行。以前是 `GROUP BY entity_id` 取 `MAX(at)` —— 那条要扫完整条索引，
     * 随历史线性涨（真库 4 万条时 9ms 起步、生产日志里到过 162ms）。那条索引仍是 seek
     * 的前提，别删。
     *
     * `chatIds` = 要统计哪几个房间；不给 = `entities` ∪ `entity_items` 里出现过的房间。
     */
    lastItemAtByChat(chatIds?: readonly string[]): Record<string, number>;
    /**
     * 记下「这个房间我读到 seq 了」—— 只前进不后退（同一房间被旧客户端的迟到上报
     * 拉回去就永远有未读了）。
     *
     * 不给 `seq` = 推到这个房间**当前最后一条** —— 这正是 UI 要的语义（“我在看这个房间”，
     * 它不需要知道全局 seq 是多少；UI 从此不必订阅 items 只为了算一个数字）。
     */
    markRead(chatId: string, seq?: number): void;
    /** 这个房间当前读到哪一条了（没读过 = undefined，不是 0）。 */
    readSeqOf(chatId: string): number | undefined;
    /** 这个房间最后一条 item 的 seq（没有 = undefined） */
    maxSeqOf(chatId: string): number | undefined;
    /**
     * 每个房间的**未读结论数**：`seq > 已读水位` 且 `type = 'chat'` 且「不是我发的」。
     *
     * **没有水位记录的房间算 0**（不是“全未读”）：未读是 2026-11-26 才有的功能，
     * 若把历史全当未读，每个老房间一上来就是几百（实测 `99+`）—— 那是“历史上说过多少话”，
     * 不是“还有几条没看”。所以水位缺省取“这个房间当前最后一条”：从现在开始算。
     *
     * 只数**发言**（结论），不数事件 —— 用户 2026-11-26 的原话：“按 chat 的结论数统计，
     * 而不是事件数，不然几千的很多”。一个 turn 里几十条 tool 调用、几条 notice 都算进去，
     * 侧栏角标就不再是“还有几条没看”，而是“这个房间历史上跑过多少步”。
     *
     * 不算的还有我自己发的话（`author.role === 'human'`）—— 那是我刚打的，不必提醒我。
     * 没读过的房间从 0 起算（第一次打开前全是未读）。0 不占键。
     */
    unreadByChat(): Record<string, number>;
    /**
     * 房间 id → 「还在排队、没被开始处理」的投递条数（`state='pending'`）。0 不占键。
     *
     * 为什么要有（2026-12-08）：侧栏的「N 条消息等着」以前是读 `BotRuntime.queuedByBot()`
     * —— 而那要求**这个房间的 actor 已经建出来**。问题在于启动不再预建 actor（房间可能
     * 从没被打开过），于是「看起来没事、其实排着队」这件事就看不见了。
     *
     * 库里本来就是真源（`queuedByBot` 内部也只是数这张表），所以直接一条 SQL 全查，
     * 比「按房间逐个问 actor」还便宜。`working` 不算：那是「正在处理」，不是「还在排队」。
     */
    queuedByChat(): Record<string, number>;
    /**
     * 房间 id → 待答提问的题干（按提问先后）。没有待答的房间不占键。
     *
     * 与 `queuedByChat` 同一个理由（2026-12-08）：侧栏的 `?` 角标以前读
     * `actor.pendingAskRequests()`，绑定了「actor 已存在」。而待答状态本来就落在
     * `asks` 表里（`AskGate` 构造时正是从这张表恢复的），所以库侧直接可查。
     *
     * 只取题干（`questions[0].question`）：侧栏 tooltip 要说清「问的是什么」，
     * 说个数进房间还得自己翻。题目取不到时给空串（不丢这一条，只是没标题）。
     */
    pendingAsksByChat(): Record<string, string[]>;
    /**
     * 每个 bot 在给定房间里的**最后一条 item**（「上一轮怎么结束的」的唯一来源）。
     *
     * 一轮收尾时 `endItems()` 产出的 notice / error 就是该轮最后落盘的条目，
     * 所以这一条既是「谁最后说话」也是「怎么停的」；
     * 这里只负责把「每个 (房间, bot) 的最后一条」查出来（别在调用方循环 N 次读全量）。
     *
     * 不给 `chatIds` = 全实例一张表（三级面板用）；给了就只查这几个房间。
     * 注意这是**磁盘侧**的结论：正在跑的轮次最后一条还是中途产出，会读成「正常」——
     * 在跑 / 等回答由内存侧（`runningBots` / `pendingAsks`）覆盖。
     */
    lastItemPerBot(chatIds?: readonly string[]): Array<{ chatId: string; item: Item }>;
    /**
     * 每条**轮级事实**（不带 author 的 notice / error）的最后一条，按归属分组。
     *
     * `lastItemPerBot` 按 `author.id` 分组，恰好把结局事实排除了（结局事实不带 author）。
     * 它们只能单独认领，所以单独一条查询：调用方先拿到 bot 最后一轮，再从这里取那一轮的结局。
     *
     * `owner` = 事实自带的 `data.botId`，没有就退回 `turnId`：
     *   · 新数据带 botId —— `turnId` 是房间级的（@all 各 bot 共享），只按它归属会张冠李戴；
     *   · 老数据没有 botId，只能按轮认（实测历史数据里带结局的轮全部只有一个 bot，所以安全）。
     * 调用方先看 botId 命中、再看 turnId 命中，新数据自动优先。
     */
    lastFactPerTurn(chatIds?: readonly string[]): Array<{ chatId: string; owner: string; item: Item }>;
    /**
     * 某个 (房间, bot) 的最后一条带 author 的条目 —— `lastItemPerBot` 的**点查版**。
     *
     * 为什么要它（2026-11-28）：投影版的分组键是两个 json 表达式，SQLite 只能**全索引扫**
     * （`SCAN ... USING INDEX`，真库 4.3 万条时一次 272ms），而 `chat.list` 每隔几秒就要问一遍
     * 「每个成员上一轮的结局」。这里 `ORDER BY seq DESC LIMIT 1` 走 `items_author_seq` 的 seek，
     * 单次约 26µs（同样的 109 个查询：272ms → 2.8ms）。两者语义相同，**热路径用这个**。
     */
    lastItemOfBot(chatId: string, botId: string): Item | undefined;
    /** 某个房间里某个归属（`data.botId`，老数据退回 `turnId`）的最后一条轮级事实 —— 点查版 */
    lastFactOfOwner(chatId: string, owner: string): Item | undefined;
    /**
     * 房间里**人**说的最后一句话的时刻（毫秒）；一条都没有 = 0。
     *
     * 为什么单独一条点查（2026-11-29）：`workItemsRemindState` 只需要「上一轮之后有没有人发言」
     * 这一个布尔值，却用 `itemsOf(chatId)` 把整个房间的消息读出来 `JSON.parse` —— 真库实测
     * 启动装配 4 秒里 ~4.1 秒是它（19 个有账本的房间、31082 条条目）。
     *
     * 实现走 `items_chat_role` 的部分覆盖索引（`WHERE type='chat'`，表达式与索引定义**逐字一致**
     * 才命中），19 个房间合计 0.8ms。语义上等价：全库 human 作者的条目只有 `type='chat'` 一种。
     * 改这条 SQL 时别动那两个 `json_extract` 的写法，也别加别的条件 —— 一旦不匹配索引前缀
     * 就会退化成全表扫（真库 9.6 万行 / 96MB）。
     */
    lastHumanChatAt(chatId: string): number;
    /**
     * 清掉「已经没有结局可言」的 ask 草稿：`ask:<id>` 不在 keepAskIds 里（时间线上不再等回答）
     * 且早于 olderThan。返回清掉的条数。
     *
     * 为什么要有它：提问从时间线上彻底消失（房间重开、条目被裁）时没人替它清草稿，
     * 侧栏 ✎ 会为一个早就不存在的提问一直亮着。
     */
    pruneAskDrafts(chatId: string, keepAskIds: ReadonlySet<string>, olderThan: number): number;
    /** 清掉 owner 前缀匹配、且早于 olderThan 的草稿（synthetic scope 不随房间级联删） */
    pruneDraftOwners(ownerPrefix: string, olderThan: number): number;
}

/** LIKE 匹配用：把 % _ \ 转义掉（id 里出现也不能当通配符） */
function likeEscape(text: string): string {
    return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** LIKE 前缀匹配：escape + 结尾 % */
function likePrefix(prefix: string): string {
    return `${likeEscape(prefix)}%`;
}

/** ask 草稿的字段前缀：`ask:<askId>`（见 docs/drafts-design.md §5） */
export const ASK_DRAFT_PREFIX = 'ask:';

/** 草稿是否已经"没有内容"：空串 / 空数组 / 全空对象都算，避免 ✎ 永远亮着 */
function isEmptyDraft(value: unknown): boolean {
    if (value === null || value === undefined) return true;
    if (typeof value === 'string') return value.trim() === '';
    if (Array.isArray(value)) return value.every((item) => isEmptyDraft(item));
    if (typeof value === 'object')
        return Object.values(value as Record<string, unknown>).every((item) => isEmptyDraft(item));
    return false;
}

// ── Chat（旧线上形状）↔ 域记录 ─────────────────────────────────────
//
// `Chat` 曾经就是「一个 data 袋子」；现在它只是域记录给旧 UI / 路由看的投影。
// 只认下面这些键：其余键**不读也不写** —— 老库里可能残留 diy1 时代的字段，
// 但绝不能让它们再被存回去（core 不再有开放袋子）。

function dataText(chat: Chat, key: string): string {
    const value = chat.data[key];
    return typeof value === 'string' ? value : '';
}

/**
 * Chat.data → projectId。空串 / 缺失 / 非字符串一律是**错误**，不是「没有归属」——
 * 2026-12-02 起任务必须有项目，这一层就该拦住。
 */
function projectIdOf(chat: Chat): string {
    const value = dataText(chat, 'projectId');
    if (value === '') {
        throw new Error(
            `房间「${chat.id}」是任务但没有 data.projectId：任务必须有归属（见 039-task-project-required）`,
        );
    }
    return value;
}

function chatToWork(chat: Chat): WorkInput {
    const closedAt = chat.data['closedAt'];
    return {
        id: chat.id,
        title: dataText(chat, 'title'),
        // 缺 projectId 在这里就报：这一层知道是哪个 chat，报错能指名；
        // 传个 null 下去只会在 writeWork 里抛一句「任务『』没有所属项目」，看不出是谁。
        projectId: projectIdOf(chat),
        dir: dataText(chat, 'dir') || null,
        status: dataText(chat, 'status') || 'open',
        closedAt: typeof closedAt === 'number' ? closedAt : null,
        // 批 24：task 级工作流（null = 普通态；有值 = 工作流态）
        flowId: typeof chat.data['flowId'] === 'string' && chat.data['flowId'] !== '' ? chat.data['flowId'] : null,
        // 批 24 v3：审批挡覆写（null = 跟随全局默认）
        approvalMode:
            chat.data['approvalMode'] === 'auto' || chat.data['approvalMode'] === 'human'
                ? chat.data['approvalMode']
                : null,
    };
}

function chatToProject(chat: Chat): ProjectInput {
    return {
        id: chat.id,
        name: dataText(chat, 'name'),
        dir: dataText(chat, 'dir') || null,
        // 批 24 v3：项目选一个工作规范
        workSpecId:
            typeof chat.data['workSpecId'] === 'string' && chat.data['workSpecId'] !== ''
                ? chat.data['workSpecId']
                : null,
    };
}

function projectToChat(project: ProjectRecord, botId: string, approvalMode?: ApprovalMode | null): Chat {
    const data: Record<string, unknown> = { name: project.name };
    if (project.dir !== null) data['dir'] = project.dir;
    if (project.workSpecId !== undefined && project.workSpecId !== null) data['workSpecId'] = project.workSpecId;
    // project bot 审批挡覆盖（2026-12-30）：只有显式设了才投影（省略 = 跟随全局）
    if (approvalMode === 'auto' || approvalMode === 'human') data['approvalMode'] = approvalMode;
    return { id: project.id, type: 'project', data, botId };
}

export { PLACEHOLDER_MODEL_KEY };

/** 读模型键：占位值 / null 都当「没选」（空串 = 继承） */
function _cleanModelKey(value: unknown): string {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return text === PLACEHOLDER_MODEL_KEY ? '' : text;
}

export interface OpenStoreOptions {
    /** 迁移逐个上报（迁移页用）；不传 = 静默，启动路径不受影响 */
    onMigrationStep?: MigrationReporter;
    /**
     * 慢查询埋点的参数（u34）。不传 = 缺省 10ms 阈值。
     *
     * 为何有的测试要调：用**人为慢**的语句验「慢才开 span」时，不希望真等 10ms。
     */
    dbTracing?: DbTracingOptions;
    /**
     * 账本（WorkItem / 批次）写入后的回调（2026-12-20，u39）：宿主拿它往房间流广播 `ledger.changed`，
     * 界面改订阅、不再 5 秒轮询。任何写入路径（工具 / RPC / 测试）都走 store，所以挂在这一层。
     */
    onLedgerChange?: (workId: string) => void;
    /**
     * worker 租约真的变了（u84）：acquire / release / revoke / 过期懒判 / write。
     * 宿主拿它往项目房广播 `lease.changed`（侧栏蜂窝订阅即时刷新）。
     */
    onLeaseChange?: (workId: string) => void;
    /** worker 租约的非致命告警（#259 u3：expired 仍补写交付等）；不传 = console.warn */
    onLeaseWarn?: (message: string, meta?: Record<string, unknown>) => void;
    /**
     * 跑迁移前要不要先备份（缺省要）。
     *
     * 关掉只有一种场合：调用方**自己已经备份过**（`migrate-worker` 那条路：它按批次备份、
     * 失败回滚、还向页面报进度）。两处都备就白拷两份 1G 会话。
     */
    backupBeforeMigrate?: boolean;
}

/** 一条 item 里能被「认产物」的文本（chat / notice 的正文，tool 的入参与结果） */
function textOfItem(item: Item): string {
    if (item.type === 'chat') return item.data.text;
    if (item.type === 'notice') return item.data.text;
    if (item.type === 'tool') {
        // 工具的入参与结果里经常就是地址（`lab` 打印端口、`bash` 里 curl、`read` 的文件路径）
        const parts = [item.data.name];
        if (item.data.args !== undefined) parts.push(safeJson(item.data.args));
        if (item.data.result !== undefined) parts.push(safeJson(item.data.result));
        // 外置条目（2026-11-30 起 `> 120 字` 就外置）**没有 result**：用预览的头段兑底。
        // 不兑的话，工具里打印的 lab 地址 / 文件路径就再也不会被认成产物了。
        else if (item.data.output !== undefined) parts.push(item.data.output.preview.head);
        return parts.join(' ').slice(0, 8000);
    }
    return '';
}

function safeJson(value: unknown): string {
    try {
        return typeof value === 'string' ? value : JSON.stringify(value);
    } catch {
        return '';
    }
}

/** 一条会话消息 JSON → 可读正文（text / reasoning / tool-call 名 / tool-result 文本） */
function sessionMessageText(message: unknown): string {
    if (message === null || typeof message !== 'object') return typeof message === 'string' ? message : '';
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const out: string[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== 'object') continue;
        const part = raw as { type?: unknown; text?: unknown; toolName?: unknown; output?: unknown };
        if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
            out.push(part.text);
        } else if (part.type === 'tool-call') {
            out.push(`→ ${typeof part.toolName === 'string' ? part.toolName : 'tool'}`);
        } else if (part.type === 'tool-result') {
            const output = part.output;
            let value = '';
            if (output !== null && typeof output === 'object') {
                const shaped = output as { type?: unknown; value?: unknown };
                if (shaped.type === 'text' && typeof shaped.value === 'string') value = shaped.value;
                else if (shaped.type === 'content' && Array.isArray(shaped.value)) {
                    value = shaped.value
                        .map((block) =>
                            block !== null &&
                            typeof block === 'object' &&
                            typeof (block as { text?: unknown }).text === 'string'
                                ? (block as { text: string }).text
                                : '',
                        )
                        .join('\n');
                }
            }
            out.push(`[${typeof part.toolName === 'string' ? part.toolName : 'tool'}] ${value}`);
        }
    }
    return out.join('\n');
}

/** 检索命中片段：有 q 就以命中处为中心取窗口，否则取开头（压成单行，~240 字） */
function sessionSnippetOf(text: string, q: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    const LIMIT = 240;
    if (flat.length <= LIMIT) return flat;
    if (q !== '') {
        const idx = flat.toLowerCase().indexOf(q.toLowerCase());
        if (idx >= 0) {
            const start = Math.max(0, idx - 80);
            const end = Math.min(flat.length, start + LIMIT);
            return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
        }
    }
    return `${flat.slice(0, LIMIT)}…`;
}

/** agent_bots.type 的合法值域（与迁移 156 的 CHECK 同口径） */
const BOT_TYPES: readonly string[] = ['project', 'worker', 'assistant', 'global'];

/** 便利装配：`openDb`（唯一开库口：默认 busy_timeout/WAL + 慢查询埋点钩子）→ `createStore`。 */
export function openStore(file: string, options: OpenStoreOptions = {}): Store {
    const db = openDb(file, {
        onQuery: createSlowQueryObserver(options.dbTracing ?? { slowMs: DEFAULT_SLOW_DB_MS }),
    });
    return createStore(db, file, options);
}

/**
 * 装配一个 Store：**吃注入的 db 端口**（`DbWriter`），不再自己 `new DatabaseSync`。
 *
 * `file` 仍要传：备份 / 数据根（tasks 目录）/ 会话文件这些磁盘路径按它算（`openDb` 不知道路径）。
 * 装配点想换实现（异步 / worker 隔离 / 远端）时改的是 `openDb` 那一层，Store 这层不动。
 */
export function createStore(db: DbWriter, file: string, options: OpenStoreOptions = {}): Store {
    // WorkItem账本（workitem / batch）的读写已搬进 @diy-agent/work/store（2026-12-15 #73）：Store 只做委托。
    const workItemStore = createWorkItemStore(
        db,
        options.onLedgerChange === undefined ? {} : { onLedgerChange: options.onLedgerChange },
    );
    const { readWorkItem, writeWorkItem, dropWorkItem, acceptWorkItem, rejectWorkItem, acceptDoneWorkItems } =
        workItemStore;
    /**
     * 懒预编译的点查语句（见 `lastItemOfBot` / `lastFactOfOwner`）。
     * `db.prepare` 每次都会重新编译 SQL，而这两条在 `chat.list` 里每次上百次 —— 留个句柄复用。
     */
    /** 已经念过 warn 的事件类型（每个 kind 只念一次） */
    const stmts: {
        lastItemOfBot?: DbWriteStatement;
        lastFactOfOwner?: DbWriteStatement;
        lastHumanChatAt?: DbWriteStatement;
        domainIds?: DbWriteStatement;
        itemChatIds?: DbWriteStatement;
        lastAtOfChat?: DbWriteStatement;
        unreadOfChat?: DbWriteStatement;
        deliveriesOfChat?: DbWriteStatement;
        saySeqOfChat?: DbWriteStatement;
    } = {};
    /**
     * 「要统计哪几个房间」——逐房间点查的循环源（见 `lastItemAtByChat`）。
     *
     * 优先用调用方给的（`chat.list` 手里就有），没有才自己找：
     * **域表（tasks / projects / flow_runs）∪ `entity_items` 里出现过的房间**。
     * 为什么要并上 items：历史上有 items 却没有域行的房间（迁移自检的 `orphan-entity-items`
     * 就是这个），只按域表循环会把它们静默漏掉。
     */
    const chatIdsOf = (hint?: readonly string[]): string[] => {
        if (hint !== undefined) return [...hint];
        // 房间全集 = 域表（任务 / 项目 / 工作流 run）∪ items 里出现过的房
        // （2026-12-11，u249：以前还有一张 `entities` 身份表，删掉之后域表就是全集）
        stmts.domainIds ??= db.prepare('SELECT id FROM work_works UNION SELECT id FROM work_projects');
        stmts.itemChatIds ??= db.prepare('SELECT DISTINCT chat_id FROM chat_entries');
        const ids = new Set<string>();
        for (const row of stmts.domainIds.all() as Array<{ id: string }>) ids.add(String(row.id));
        for (const row of stmts.itemChatIds.all() as Array<{ chat_id: string }>) ids.add(String(row.chat_id));
        return [...ids];
    };
    /** 一行 `{ seq, item }` → `Item`（坏行当没有：与 `itemsOf` / `lastItemPerBot` 同策） */
    const itemOfRow = (row: unknown): Item | undefined => {
        if (row === undefined) return undefined;
        const record = row as Record<string, unknown>;
        try {
            return { ...(JSON.parse(String(record['item'])) as Item), seq: Number(record['seq']) };
        } catch {
            return undefined;
        }
    };
    // 数据根 = 数据库所在目录（`<home>/diy.db` → `<home>/tasks/...`）；内存库没有磁盘产物
    const dataRoot = file === ':memory:' ? undefined : dirname(resolve(file));
    // 模型配置目录（catalog 的 `home` 参数）= `<数据根>/model`（2026-12-29 起；config.yaml + sources/）
    const modelDir = dataRoot === undefined ? undefined : join(dataRoot, 'model');
    /**
     * 模型账号稳定身份（B1，Work #256 u2）：model_key（`account@provider/model`）→
     * model.yaml 账号的 `account_id`。
     *
     * 解析不了（内存库 / 没配 model.yaml / 账号不在配置里 / 格式不对）⇒ null（不猜）。
     * 写库路径不能因为 model.yaml 坏了而失败 —— 这里吞掉异常（catalog 读侧另有自己的报错出口）。
     */
    const modelAccountIdOf = (modelKey: string | null | undefined): string | null => {
        if (modelDir === undefined || typeof modelKey !== 'string' || modelKey.trim() === '') return null;
        try {
            return resolveModelAccountId(modelDir, modelKey.trim()) ?? null;
        } catch {
            return null;
        }
    };
    // 2026-11-30：会话键从「房间 + bot」变成 **bot 一个**（跨房间连续），内存表也跟着单键
    const _journalKey = (botId: string): string => botId;
    /**
     * 删房间：收拾**这个房间自己的那个 bot** 的会话。
     *
     * 注意语义：删的是「属于这个房间的 bot」（`bots.domain_id = chatId`）。
     * 会议室那种「把别人的 bot 拉进来」的房间不该删人家的会话 —— 那些 bot 的 domain 在别处。
     */
    /** 表 journal 的句柄缓存（见 `sessionJournal`；无状态，只保「同一 bot 同一对象」） */
    const tableJournals = new Map<string, SessionLog>();
    /**
     * 把 `sessions/*.jsonl` 的活条目与旁证导进表（2026-12-12，u258）。
     *
     * 只剩两个调用点：迁移 097/098（升级时一次）与旧格式迁移收尾（`session_state` / `.json`
     * 刚被转成 `.jsonl` 的那一刻）。运行时读上下文**不**经过这里。
     */
    const importSessionFiles = (): { files: number; rows: number; bots: number } => {
        if (dataRoot === undefined) return { files: 0, rows: 0, bots: 0 };
        /*
         * 早期迁移（旧格式会话 `session_state` / `.json` 那一趟）跑在 097 之前，那时表还没有 ——
         * 直接返回，等 097/098 再导（它们读的是刚转出来的 `.jsonl`，不丢数据）。
         */
        const hasTable = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
        // 096 之前一张都没有（097 建 `bot_messages`、098 建 `bot_session_state`）
        if (!hasTable('bot_messages') || !hasTable('bot_session_state')) return { files: 0, rows: 0, bots: 0 };
        /*
         * 文件名是 `safeName(botId)`（`bot:1` → `bot_1`），反解不出真 id。旧格式迁移那一刻
         * 手上正好有真 id，于是写一份 `sessions/.bot-ids.json`（`safeName → 真 id`）留给这里。
         */
        const aliases = (() => {
            try {
                return JSON.parse(readFileSync(join(dataRoot, 'sessions', '.bot-ids.json'), 'utf8')) as Record<
                    string,
                    string
                >;
            } catch {
                return {};
            }
        })();
        let files = 0;
        let rows = 0;
        let bots = 0;
        forEachSessionSnapshot(dataRoot, (fileBotId, snapshot) => {
            files += 1;
            const botId = aliases[fileBotId] ?? fileBotId;
            // 已经有状态行 ⇒ 这个 bot 导过了，别再导一遍（`in` 行有唯一索引兜底，`out` 会重复）
            if (readBotSessionState(db, botId, LEGACY_SESSION_TABLES) !== undefined) return;
            rows += insertSnapshotRows(botId, snapshot);
            bots += 1;
        });
        return { files, rows, bots };
    };
    /** 一份快照按顺序写成行（`in` / `out` / `note` 各归各的 kind） */
    const insertSnapshotRows = (botId: string, snapshot: JournalSnapshot): number => {
        let n = 0;
        for (const entry of snapshot.entries) {
            insertBotMessages(botId, entry.origin === 'public' ? 'in' : entry.origin === 'self' ? 'out' : 'note', [
                entry,
            ]);
            n += 1;
        }
        writeBotSessionState(
            db,
            botId,
            {
                turn: snapshot.turn,
                collapsed: snapshot.collapsed,
                ...(snapshot.closedTurnId === undefined ? {} : { closedTurnId: snapshot.closedTurnId }),
                logSeqs: snapshot.logSeqs,
                ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
                ...(snapshot.openTurnUsage === undefined ? {} : { openUsage: snapshot.openTurnUsage }),
            },
            LEGACY_SESSION_TABLES,
        );
        return n;
    };
    /**
     * 按**真 id** 导一个 bot 的会话文件（旧格式迁移刚写完 `.jsonl` 时用）。
     *
     * 为什么需要它：文件名是 `safeName(botId)`（`bot:1` → `bot_1`），从文件名反解不出真 id；
     * 而旧格式迁移手上正好有真 id（`session_state.bot_profile_id`）—— 那一刻导最可靠。
     */
    const importSessionOf = (botId: string): void => {
        if (dataRoot === undefined) return;
        // 024 跑在 097/098 之前：表还没有就跳过（等它们自己导）
        const hasTable = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
        if (!hasTable('bot_messages') || !hasTable('bot_session_state')) return;
        if (readBotSessionState(db, botId, LEGACY_SESSION_TABLES) !== undefined) return;
        const snapshot = createSessionJournal(sessionJournalPath(dataRoot, botId), { readOnly: true }).load();
        if (snapshot === undefined) return;
        insertSnapshotRows(botId, snapshot);
    };
    const removeJournalsOfChat = (chatId: string): void => {
        // 「这个房间自己的 bot」= `bots.domain_id = 本房间`。
        // 会议室那种「把别人的 bot 拉进来」的房间不该删人家的会话 —— 那些 bot 的 domain 在别处。
        const own = db.prepare('SELECT id FROM agent_bots WHERE domain_id = ?').all(chatId) as Array<{ id: string }>;
        for (const row of own) removeJournalsOfBot(row.id);
    };
    const removeJournalsOfBot = (botId: string): void => {
        db.prepare('DELETE FROM agent_session_messages WHERE bot_id = ?').run(botId);
        db.prepare('DELETE FROM agent_session_state WHERE bot_id = ?').run(botId);
        // 历史文件是「升级前留下的」，删房间顺手清掉（磁盘卫生；运行时早已不读它）
        if (dataRoot !== undefined) removeSessionJournalsOfBot(dataRoot, botId);
    };
    const renameJournalsOfBot = (from: string, to: string): void => {
        moveBotMessages(from, to);
        // 历史文件同样顺手改名（同上：只为磁盘整齐，不参与运行时）
        if (dataRoot !== undefined) renameSessionJournals(dataRoot, from, to);
    };
    /**
     * bot 换 id（角色合并 / 领域 id 迁移）时，把上下文行与状态行跟着搬（2026-12-12，u257）。
     *
     * 不搬的后果与当年「只改库不改文件」的反面一样：换个名字就找不到自己说过的话。
     * 撞键（两个 bot 都已有行）时按 seq 先后并存 —— `bot_messages` 没有唯一约束卡这个，
     * 状态行则保留 turn 大的那份（与文件版 `a > b ? journal : existing` 同口径）。
     */
    const moveBotMessages = (from: string, to: string): void => {
        if (from === to) return;
        // 早期迁移（bots 折叠）跑在 097 之前：那时表还不存在，别让改名把迁移打断
        const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get('bot_messages');
        if (exists === undefined) return;
        db.prepare('UPDATE OR IGNORE bot_messages SET bot_id = ? WHERE bot_id = ?').run(to, from);
        const fromState = db.prepare('SELECT turn FROM bot_session_state WHERE bot_id = ?').get(from) as
            | { turn: number }
            | undefined;
        if (fromState === undefined) return;
        const toState = db.prepare('SELECT turn FROM bot_session_state WHERE bot_id = ?').get(to) as
            | { turn: number }
            | undefined;
        if (toState === undefined || fromState.turn > toState.turn) {
            db.prepare('DELETE FROM bot_session_state WHERE bot_id = ?').run(to);
            db.prepare('UPDATE bot_session_state SET bot_id = ? WHERE bot_id = ?').run(to, from);
        } else {
            db.prepare('DELETE FROM bot_session_state WHERE bot_id = ?').run(from);
        }
    };
    /**
     * 写导出物是**尽力而为**：磁盘满 / 权限不对只记日志，不该让任务存不下去
     * （DB 才是真源，文件和它不一致时以 DB 为准）。
     */
    const mirror = (fn: () => void): void => {
        try {
            fn();
        } catch (error) {
            dbLog.emit({
                severityNumber: SeverityNumber.ERROR,
                body: '任务目录镜像写盘失败',
                exception: error,
            });
        }
    };
    // 域表用 ON DELETE CASCADE 挂在 entities 上；不打开这个 pragma 就只是注释
    db.exec('PRAGMA foreign_keys = ON');

    /**
     * 事务，**可重入**。
     *
     * 迁移器会给每个迁移包一层（保证「执行 + 记账」同进同退），而里面的写入路径
     * （writeWork / writeProject）平时自己也开事务 —— 已在事务里就直接跑，不撞 BEGIN。
     */
    let txDepth = 0;
    const transaction = <T>(fn: () => T): T => {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        } finally {
            txDepth -= 1;
        }
    };

    // ── worker 租约（批 11 / u42；迁移 148）：建 worker bot / Session 的端口由本层实现 ──
    // worker bot：type='worker'、parent_bot_id=派活者；domain_id 指它自己的 Session
    // （session_id = 新 chat id；一次执行实例，与 work_worker_leases 1:1）。
    const createWorkerBotForLease = (input: { parentBotId: string }): { botId: string; sessionId: string } => {
        const sessionId = newEntityId(Date.now());
        const botId = newEntityId(Date.now());
        const traits = defaultBotTraitsOf('worker');
        db.prepare(
            'INSERT INTO agent_bots (id, type, domain_id, color, instructions, parent_bot_id) VALUES (?,?,?,?,?,?)',
        ).run(botId, 'worker', sessionId, traits.color, traits.instructions, input.parentBotId);
        return { botId, sessionId };
    };
    const workerLeaseStore = createWorkerLeaseStore(db, {
        createWorker: ({ parentBotId }) => createWorkerBotForLease({ parentBotId }),
        // 这个 bot 的 type（agent_bots.type：project / worker / assistant / global）；undefined = 查无此 bot
        botTypeOf: (botId) => {
            const row = db
                .prepare('SELECT type FROM agent_bots WHERE id = ? AND deleted_at IS NULL')
                .get(botId) as { type?: string | null } | undefined;
            if (row === undefined) return undefined;
            return row.type ?? null;
        },
        transaction,
        ...(options.onLedgerChange === undefined ? {} : { onLedgerChange: options.onLedgerChange }),
        ...(options.onLeaseChange === undefined ? {} : { onLeaseChange: options.onLeaseChange }),
        ...(options.onLeaseWarn === undefined ? {} : { onWarn: options.onLeaseWarn }),
    });

    const report: MigrationReporter = options.onMigrationStep ?? ((): void => undefined);

    /**
     * 当前 schema 的落地（`CREATE TABLE IF NOT EXISTS` 一整套）。
     *
     * 它作为第 3 号迁移（`003-create-tables`）执行 —— 为什么必须排在那之后：
     * 两条表改名（bot_roles / role_config）得赶在建表前面，否则新表先被建出来，
     * 老表就再也改不了名，旧数据全成孤儿（2026-11-27 的教训）。
     */
    const createSchema = (): void => {
        db.exec(`
        -- 角色：一种工作对象类型上的固定席位（见 ~/.diy/docs-archive/plans/2026-11-24-bot-role.md）。
        -- 旧的 bots 表按「每个容器一个同名 bot」建，35 行里 27 行 persona 一模一样；
        -- 角色改成类型级：新建任务自动出现在任务房间里，一个房间一份会话。
        CREATE TABLE IF NOT EXISTS bot_profiles (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            name TEXT NOT NULL,
            color TEXT NOT NULL,
            instructions TEXT NOT NULL DEFAULT '',
            model_key TEXT,
            reasoning_effort TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bot_profiles_type ON bot_profiles(type, created_at);
        -- 类型默认配置（2026-11-26）：几百个任务 bot 共享一套 model / effort，
        -- 只有个别 bot 需要 override 时才在 bot_profiles 上填（model_key / reasoning_effort 为 null = 走类型默认）。
        CREATE TABLE IF NOT EXISTS bot_profile_defaults (
            type TEXT PRIMARY KEY,
            model_key TEXT,
            reasoning_effort TEXT,
            updated_at INTEGER NOT NULL
        );
        -- 旧 bots 表不在这里建：新库不该有它。只在老库里存在，且迁移后改名为 bots_v0。
        CREATE TABLE IF NOT EXISTS entity_items (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_id TEXT NOT NULL,
            item TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS items_entity ON entity_items(entity_id, seq);
        -- 「每个容器最后一条 item 的时间」要 GROUP BY entity_id 取 MAX(at)：
        -- 没有这条覆盖索引就是全表扫（6409 条实测 15.6ms，随历史线性涨），有了是 0.7ms。
        CREATE INDEX IF NOT EXISTS items_entity_at ON entity_items(entity_id, at);
        -- 「每个 bot 最后一条 item」与「每轮最后一条结局事实」都在 json 里分组：
        -- author.id、归属 = COALESCE(data.botId, turnId)。没有下面两条表达式索引就是
        -- 全表扫 118MB 的 json（实测 2.7 万行：8.4s / 3.5s），有了是 25ms / 54ms。
        -- 部分索引让体积停在 1.3MB / 0.02MB；WHERE 必须与查询里的过滤条件逐字一致才命中。
        CREATE INDEX IF NOT EXISTS items_author_seq ON entity_items(
            entity_id, json_extract(item, '$.author.id'), seq
        ) WHERE json_extract(item, '$.author.id') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS items_fact_owner_seq ON entity_items(
            entity_id,
            COALESCE(json_extract(item, '$.data.botId'), json_extract(item, '$.turnId')),
            seq
        ) WHERE json_extract(item, '$.author.id') IS NULL
            AND json_extract(item, '$.type') IN ('notice', 'error');
        -- 未读计数（unreadByChat）：按 (entity_id, type, role) 筛出 chat 再 GROUP BY。
        -- 没有这条索引 = 全表 3.5 万行逐行 json_extract（**实测 926ms**），而 chat.list
        -- 首屏必经、每 30s 一次 —— 用户 2026-11-26 报“页面很慢”就是它。建完走覆盖索引
        -- **2.2ms**（420 倍）。部分索引只收 chat 行（体积小）；
        -- WHERE 必须与查询里的 json_extract(i.item, '$.type') = 'chat' 逐字一致才命中。
        CREATE INDEX IF NOT EXISTS items_chat_role ON entity_items(
            entity_id,
            json_extract(item, '$.type'),
            json_extract(item, '$.author.role'),
            seq
        ) WHERE json_extract(item, '$.type') = 'chat';
        -- 「这一轮报过中断吗」与「续跑时要撤掉哪条」都按 (kind, turnId, botId) 定位。
        -- 表里 kind='interrupted' 的行通常只有个位数，部分索引因此极小；
        -- WHERE 必须与 deleteInterruptedFacts 的过滤条件逐字一致才命中。
        CREATE INDEX IF NOT EXISTS items_interrupted ON entity_items(
            entity_id,
            json_extract(item, '$.turnId'),
            json_extract(item, '$.data.botId')
        ) WHERE json_extract(item, '$.data.kind') = 'interrupted';
        -- 按条目 id 批量取（itemsByIds：WHERE json_extract(item,'$.id') IN (…)）。
        -- WorkItem板每次轮询都要把 source（「来自哪句人话」）解回原话，而 item 的 id 只在 json 里 ——
        -- 没有这条索引就是**全表扫 43,933 行 / 150MB**：真库实测 50 个 id 0.86~1.18s，
        -- 建完 0.01s（~100 倍）。部分索引只收有 id 的行（全表都是），体积 ~1.5MB。
        -- WHERE 必须与 itemsByIds 的过滤条件一致；查询不加 entity_id 条件（来源可能跨房间）。
        CREATE INDEX IF NOT EXISTS items_item_id ON entity_items(
            json_extract(item, '$.id')
        ) WHERE json_extract(item, '$.id') IS NOT NULL;
        -- 提问：ask 不阻塞，待答状态只在内存里的话重启即丢（见 AskRecord）
        CREATE TABLE IF NOT EXISTS asks (
            ask_id     TEXT PRIMARY KEY,
            entity_id  TEXT NOT NULL,
            at         INTEGER NOT NULL,
            request    TEXT NOT NULL,
            state      TEXT NOT NULL,
            answer     TEXT,
            reason     TEXT,
            settled_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS asks_entity ON asks(entity_id, at);
        -- 开了头没收尾的轮（一 bot 一行）：崩溃/被杀后重启靠它认出「那一轮没跑完」
        CREATE TABLE IF NOT EXISTS turn_open (
            entity_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            turn_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (entity_id, bot_id)
        );
        -- 每一轮的结算事实（一行一轮，收尾时写、永不删）：刷新后消息底下的
        -- 结算行（耗时 / tokens / 步数 / 工具次数）靠它，没它历史轮次整行消失
        CREATE TABLE IF NOT EXISTS turn_settlements (
            entity_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            started_at INTEGER,
            ended_at INTEGER NOT NULL,
            usage TEXT,
            -- 实际生效的模型（与有没有 usage 无关；老库由迁移 054 补列）
            model_key TEXT,
            cost REAL,
            pricing TEXT,
            tool_calls INTEGER,
            reason TEXT,
            PRIMARY KEY (entity_id, turn_id, bot_id)
        );
        CREATE INDEX IF NOT EXISTS turn_settlements_entity ON turn_settlements(entity_id, turn);
        -- 「一轮」一张表（2026-12-11，u242 ③）：turn_open 与 turn_settlements 合成它。
        --   · ended_at IS NULL = 这一轮还开着（崩溃后靠它认出「哪一轮没跑完」）
        --   · 收尾时同一行走 saveSettlement 的 UPSERT 补齐 usage / cost / 结论
        -- 为什么能合：两张表的键说的是同一件事（entity + bot + turn），而「没收尾」只是
        -- 「这一轮还没有结算」—— 拆成两张表就变成「哪一轮没收尾」要跨表问。
        -- 部分唯一索引保证「一个 bot 同时只有一轮没收尾」（与旧 turn_open 的主键同义）。
        CREATE TABLE IF NOT EXISTS turns (
            entity_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            started_at INTEGER,
            ended_at INTEGER,
            usage TEXT,
            model_key TEXT,
            cost REAL,
            pricing TEXT,
            tool_calls INTEGER,
            reason TEXT,
            retries TEXT,
            PRIMARY KEY (entity_id, turn_id, bot_id)
        );
        CREATE INDEX IF NOT EXISTS turns_entity ON turns(entity_id, turn);
        CREATE UNIQUE INDEX IF NOT EXISTS turns_open_one ON turns(entity_id, bot_id) WHERE ended_at IS NULL;
        -- 历史表（兼容老库的 006/007 迁移）：新库建出来也没关系，openStore 末尾的
        -- migrateLegacySessionState 会把正文迁到 .jsonl 后立刻 DROP 它。
        CREATE TABLE IF NOT EXISTS session_state (
            entity_id TEXT NOT NULL,
            bot_profile_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            collapsed INTEGER NOT NULL,
            entries TEXT NOT NULL,
            usage TEXT,
            log_seq INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (entity_id, bot_profile_id)
        );
        -- 身份：一切可被引用的东西一行。不做存储，只有「是谁」。
        CREATE TABLE IF NOT EXISTS entities (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS entities_type ON entities(type);
        -- 项目域（1:1 挂在 entities 上）
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            -- 旧名 workspace：137（task-dir）改名成 dir；003 是给老迁移用的，不能改
            workspace TEXT,
            created_at INTEGER NOT NULL
        );
        -- 任务域（1:1 挂在 entities 上）。项目**不是可选字段**（2026-12-02 改）：
        -- 归属缺失以前会悄悄落成 NULL，侧栏只能拿「未归属」分组兜底显示 —— 那是把数据
        -- 错误做成了常态。现在 NOT NULL + 外键一起上：没有项目就不成一个任务。
        -- 老库的表约束靠 039-task-project-required 重建，这里管的是全新的库。
        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
            number INTEGER NOT NULL UNIQUE,
            title TEXT NOT NULL,
            -- 两列在 134（drop-task-fields）删：003 是「当前 schema 落地」但更早的迁移（093）
            -- 重建 tasks 时要拷它们，所以建表语句里留着；跑完 134 后任何库都没有这两列。
            summary TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            -- 旧名 workspace：137（task-dir）改名成 dir，理由同上
            workspace TEXT,
            -- 只有两态（2026-12-06）：CHECK 与写入校验一起，让脏值根本落不了库
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
            closed_at INTEGER,
            pinned_at INTEGER,
            -- 现在聚焦的那条WorkItem（task_units.id）；NULL = 没聚焦（2026-12-09）
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, status, id);
        -- 编号分配：next = 下一个要发的号。独立于任务行，所以删任务不会回收号码
        CREATE TABLE IF NOT EXISTS counters (
            scope TEXT PRIMARY KEY,
            next INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO counters (scope, next) VALUES ('task', 1);
        -- 任务的WorkItem账本树（**不是实体**：不占 #号、不进侧栏、不进 entity_links）。
        -- 主键 (work_id, id)：id 只在同一 task 内唯一，人读短、agent 引用短。
        -- 2026-11-25 裁：只记「要做什么」，执行规划不落库（见 UnitRecord 注释）
        -- 2026-12-09 裁：**只有一级**（父子退役，parent_id 留作死列）；kind 列同样已退役
        --（代码不再读写，只保留 DEFAULT 'need' 以免老库写入报错，见 migration 019）
        CREATE TABLE IF NOT EXISTS task_units (
            task_id    TEXT NOT NULL,
            id         TEXT NOT NULL,
            /*
             * 下面这 8 列是**退役列**（2026-12-13 起代码不读）：
             * parent_id / kind（一级账本前）、accept / plan / todos（批级内容）、
             * review_notes（修改要求归批次）、owner（暂时删掉）、batch（批次成实体）。
             *
             * 为什么还留在建表语句里：老迁移（065 / 067 / 073 / 081）在**新库**上也会跑，
             * 它们仍然读这些列；建表少一列，那些迁移就会 no such column。
             * 真正的删除在迁移 108-drop-unit-dead-columns（先留档再 DROP）—— 建完即删，
             * 最终 schema 里没有它们。
             */
            parent_id  TEXT NOT NULL DEFAULT '',
            kind       TEXT NOT NULL DEFAULT 'need',
            accept     TEXT NOT NULL DEFAULT '',
            plan       TEXT NOT NULL DEFAULT '',
            todos      TEXT NOT NULL DEFAULT '[]',
            review_notes TEXT NOT NULL DEFAULT '[]',
            batch      TEXT NOT NULL DEFAULT '',
            owner      TEXT NOT NULL DEFAULT '',
            -- 用户需求全文（2026-12-09）：卡片正面两行、展开看全 —— 也是这条唯一的名字
            requirement TEXT NOT NULL DEFAULT '', -- 基线 DDL 保持 003 时的名字（迁移 125/147 顺着改）
            -- 来自哪句人话（entity_items.id）：宿主按「本轮触发的那条消息」自动盖章
            source_message_id TEXT NOT NULL DEFAULT '',
            status     TEXT NOT NULL DEFAULT 'open',
            seq        INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (task_id, id)
        );
        CREATE INDEX IF NOT EXISTS task_units_task ON task_units(task_id, seq);
        -- 当前工作包（2026-12-12 用户定：批次升级成独立实体，迁移 102）。
        -- 为什么要一张表：批级内容（这批怎么做 / 统一的勾 / 一次验完的场景 / 跨条不变量 /
        -- worktree 与 PR）只能落在批上 —— 塞进某一条 unit 就是同一句话抄几份，改一处漏一处。
        -- 引用**单向**：批次持有 requirements（unit id，有序 = 做的顺序），unit 不存 batch。
        -- 一个任务同时只有一批：下面那条部分唯一索引是最后一道闸。
        CREATE TABLE IF NOT EXISTS task_batches (
            task_id      TEXT NOT NULL,
            id           TEXT NOT NULL,
            title        TEXT NOT NULL DEFAULT '',
            requirements TEXT NOT NULL DEFAULT '[]', -- 基线 DDL 保持 003 时的名字（迁移 147 改名）
            plan         TEXT NOT NULL DEFAULT '',
            todos        TEXT NOT NULL DEFAULT '[]',
            -- 旧列：138（merge-batch-fields）并入 plan 后删；003 建表留着给 103/119/120 老迁移用
            accept       TEXT NOT NULL DEFAULT '',
            invariant    TEXT NOT NULL DEFAULT '',
            git          TEXT NOT NULL DEFAULT '{}',
            -- bot 记事本（2026-12-16，迁移 117）—— 2026-12-22 退役，由迁移 141 删掉（建表保留它给 119/120 用）
            memo         TEXT NOT NULL DEFAULT '',
            -- 人的修改要求（2026-12-13）：一批一份，三态一条（todo 等 bot 改 / check 等人复查 / done 收掉）
            notes        TEXT NOT NULL DEFAULT '[]',
            status       TEXT NOT NULL DEFAULT 'active',
            created_at   INTEGER NOT NULL,
            closed_at    INTEGER,
            PRIMARY KEY (task_id, id)
        );
        CREATE INDEX IF NOT EXISTS task_batches_task ON task_batches(task_id, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS task_batches_one_active ON task_batches(task_id) WHERE status = 'active';
        -- 产物（2026-11-28）：一条能被点开、做完还在的东西 —— lab 地址 / 阶段文档 / PR / 截图。
        -- 为什么单独一张表而不是塞进消息：消息是流水（压缩会吞、翻页会走），产物是**清单**
        -- （要按名字找、要知道它还活着没）。寿命不同，存一处才谈得上「这个 lab 现在还在跑吗」。
        -- unit_id 空串 = 房间级；(entity_id, url) 唯一 = 同一个地址在一个房里只留一行。
        CREATE TABLE IF NOT EXISTS artifacts (
            id                TEXT PRIMARY KEY,
            entity_id         TEXT NOT NULL,
            unit_id           TEXT NOT NULL DEFAULT '',
            kind              TEXT NOT NULL,
            url               TEXT NOT NULL,
            label             TEXT NOT NULL DEFAULT '',
            status            TEXT NOT NULL DEFAULT 'live',
            source_message_id TEXT NOT NULL DEFAULT '',
            created_at        INTEGER NOT NULL,
            checked_at        INTEGER,
            UNIQUE (entity_id, url)
        );
        CREATE INDEX IF NOT EXISTS artifacts_unit ON artifacts(entity_id, unit_id);
        CREATE TABLE IF NOT EXISTS deliveries (
            entity_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            state TEXT NOT NULL,
            -- 正文随投递一起存（2026-11-28）：恢复时不再回 items 里找。
            -- 老库由迁移 022 补列，历史行为 NULL（recover 会回落一次并写回）。
            text TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (entity_id, message_id, bot_id)
        );
        CREATE TABLE IF NOT EXISTS drafts (
            owner_id TEXT NOT NULL,
            field TEXT NOT NULL,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (owner_id, field)
        );
        -- 已读水位：「这个房间我看到哪一条了」（2026-11-26）。
        --
        -- 键是**领域 id**（2026-12-10 起表名 entity_read，原来叫 room_read：同一个东西，
        -- 只是「房间」这个词退休了）。按领域记而不是按 bot 记：人是唯一读者 —— 谁发的都无所谓，
        -- 只要「我」没看过就是未读。企业的多人场景不在当前模型内（没有身份）。
        -- seq 取自 entity_items.seq（全局自增，单调可比）：跨房间的绝对值不重要，
        -- 只要同一条流里单调就能「比大小」。—— 只前进不后退（markRead 里取 MAX）。
        CREATE TABLE IF NOT EXISTS entity_read (
            entity_id TEXT PRIMARY KEY,
            last_read_seq INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        -- 生命周期状态在 bots.state（2026-12-10，u239）：room_status 已退役（迁移 080）。
        -- 实体关系：core kind（related / blocks / duplicate）或插件 kind（<plugin_id>/<kind>）
        CREATE TABLE IF NOT EXISTS entity_links (
            from_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
            to_id   TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
            kind    TEXT NOT NULL,
            PRIMARY KEY (from_id, to_id, kind)
        );
        CREATE INDEX IF NOT EXISTS entity_links_to ON entity_links(to_id, kind);
        -- 事件流：subject = 事情发生在谁身上，actor = 谁干的（可空）。
        -- 任务日志（journal）是它的一个投影：event = <type>.journal，data = {kind, text}
        CREATE TABLE IF NOT EXISTS events (
            seq     INTEGER PRIMARY KEY AUTOINCREMENT,
            at      INTEGER NOT NULL,
            event   TEXT NOT NULL,
            subject TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
            actor   TEXT REFERENCES entities(id) ON DELETE SET NULL,
            data    TEXT NOT NULL,
            -- 房内序号（2026-12-10，重构步 A）：seq 是全局 rowid，「这间房里谁先谁后」只能按房算
            room_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS events_subject ON events(subject, seq);
        CREATE INDEX IF NOT EXISTS events_event ON events(event, seq);
        CREATE INDEX IF NOT EXISTS events_subject_room_seq ON events(subject, room_seq);
        -- 房间日志（2026-12-12，u252）：append-only 的**内容表**。
        --
        -- 以前它只是 events 的一个投影（event = 'journal'，正文裹在 data 的 JSON 里）：
        -- 读端只按 subject 取、写端只 append —— 事件流这一层只多了一次 JSON 包 + 一次过滤。
        -- 用户 2026-12-11 定「只存 UI 要的」之后，它就成了一张普通的列表（迁移 094 搬历史行）。
        CREATE TABLE IF NOT EXISTS journal (
            seq     INTEGER PRIMARY KEY AUTOINCREMENT,
            -- 老列名：迁移 100 会把它改成 bot_id（这个 bot 的日志）。新库也照老名字建，
            -- 因为 094（搬历史日志）跑在 100 之前、写的就是这一列（2026-12-12）。
            room_id TEXT NOT NULL,
            at      INTEGER NOT NULL,
            kind    TEXT NOT NULL,
            text    TEXT NOT NULL,
            -- 这条日志讲的是哪条账本条目（task_units.id）；空 = 任务级
            unit    TEXT
        );
        CREATE INDEX IF NOT EXISTS journal_room ON journal(room_id, seq);
    `);
    };

    /*
     * `events` 这张表**已经不存在**（2026-12-12，u271，迁移 101）。
     *
     * 它的写入口先下线（u254）：停写之后事件流里没有一件事是「只有它才存得住」的 ——
     *   · 日志 → `journal` 表（u252，迁移 094）
     *   · 账本变更档案 → `workitem_events` 表（u253，迁移 095）
     *   · 提问 → `asks` 表（u242，迁移 090）
     *   · 投递终态 → `deliveries.state` 本来就是真源，事件只是它的第二份
     * 停写后它唯一的读入口 `eventsOf()` 零调用方，于是表与读入口一起去掉；
     * `createSchema()` 里的建表语句还得留着 —— 更早的迁移（072 / 094）要往上写行。
     * 判据（用户 2026-12-11）：「这条记录被删掉，哪个页面会坏？」——答不出来就不该留着。
     */

    /**
     * `bots` 表全部实例（一个领域对象一个）。
     *
     * 抽成局部函数是因为两个读路径都要它：`listBots()` 对外、`readChatBotIds()` 给 `listChats()` 投影
     * 回填 `profileId`（实例 id 本身不带人名 / 模型，UI 靠 profileId 反查）。
     *
     * 不再查 `sqlite_master` 确认表在不在（2026-12-06）：本函数只被返回的 store 方法调用，
     * 而 store 是「迁移跑完才交出去」的 —— 那个分支不可达。
     */
    const readBots = (opts?: { includeDeleted?: boolean }): BotRow[] => {
        /*
         * 软删除（059，2026-12-06）：默认只看活的。
         *
         * 为什么要默认过滤而不是让调用方自己挑：spec 删掉一个阶段后，那个 bot 必须从
         * 「房间成员 / @ 列表 / 能派活的对象」里消失 —— 默认读存活才是安全的那一边，
         * 忘记过滤的代价远比多写一个 includeDeleted 参数大（反面：它仍会被叫醒并作答）。
         *
         * 原来这里还有一段 `sqlite_master` 探表（「表还不存在就返回 []」）：本函数只被
         * 返回的 store 方法调用，而 store 是「迁移跑完才交出去」的 —— 那段不可达，删掉
         * （与 `readChatBotIds` 同一处理，见上面那段注释）。
         */
        const where = opts?.includeDeleted === true ? '' : ' WHERE deleted_at IS NULL';
        const rows = db
            .prepare(
                `SELECT id, type, domain_id, model_key, color, instructions, reasoning_effort, approval_mode
                 FROM agent_bots${where} ORDER BY type ASC, id ASC`,
            )
            .all() as Record<string, unknown>[];
        const text = (value: unknown): string | undefined =>
            typeof value === 'string' && value.trim() !== '' ? value : undefined;
        return rows.map((row) => {
            const modelKey = text(row['model_key']);
            const color = text(row['color']);
            const instructions = text(row['instructions']);
            const reasoningEffort = text(row['reasoning_effort']);
            const approvalMode = row['approval_mode'];
            const domainId = row['domain_id'];
            return {
                id: String(row['id']),
                // 2026-12-16（#11）：`bots.id` 与领域 id 脱钩 —— 归属看 `domain_id`
                // （全局 bot 没有领域；旧数据里旧 id 与领域 id 同值）
                domainType: String(row['type']),
                ...(domainId === null || domainId === undefined ? {} : { domainId: String(domainId) }),
                ...(modelKey === undefined ? {} : { modelKey }),
                ...(color === undefined ? {} : { color }),
                ...(instructions === undefined ? {} : { instructions }),
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
                ...(approvalMode === 'auto' || approvalMode === 'human' ? { approvalMode } : {}),
            };
        });
    };

    /**
     * chatId → 这个对话那个 bot 的 id（`listChats()` 投影 `Chat.botId` 用的内部辅助）。
     *
     * **从 `bots.domain_id` 派生**：一个领域一个 bot、单 bot 私聊。没有「成员表」这回事
     * （2026-12-16：#73 之后一个对话只有一个 bot，`Chat.botId` 是单值）。
     */
    const readChatBotIds = (): Record<string, string> => {
        // 2026-12-16（#11）：bot id 与领域 id 脱钩后，「这个对话的 bot」= 「domain_id 指它的 bot」
        // 没有领域的行（global）不进表
        const rows = db.prepare('SELECT id, domain_id FROM agent_bots WHERE domain_id IS NOT NULL').all() as Array<{
            id: string;
            domain_id: string;
        }>;
        const out: Record<string, string> = {};
        for (const row of rows) out[row.domain_id] = row.id;
        return out;
    };

    // ── 域表读写（saveWork / saveProject 与老库迁移共用）─────────────────

    /**
     * 老库搬家期补一行**身份**（`entities`）—— 只在「那张表此刻还在」时做。
     *
     * 为什么还留着这一手（2026-12-11，u249 删掉身份表之后）：老库的 `projects` / `works`
     * 身上还带着 `REFERENCES entities(id)` 外键，而搬家（003 之后的那一趟）跑在
     * `093-drop-entities` **之前** —— 不补身份行，外键直接报 `FOREIGN KEY constraint failed`，
     * 整个老库搬不动。093 跑完表就没了，这些行跟着消失，所以它只服务「搬家的那几百毫秒」。
     *
     * 新库没有这张表（`createSchema` 建了它，但 093 会删）—— 判据就问 sqlite_master，
     * 不猜。
     */
    const writeLegacyIdentity = (id: string, type: string, createdAt: number): void => {
        const exists =
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='entities'").get() !== undefined;
        if (!exists) return;
        db.prepare('INSERT OR IGNORE INTO entities (id, type, created_at) VALUES (?,?,?)').run(id, type, createdAt);
    };

    /**
     * 「这个 id 是什么东西」—— **由域表自己回答**（2026-12-11，u249 删掉 `entities` 之后）。
     *
     * 以前这里查那张身份表；现在一个 id 只可能落在三个地方，按它们各自的真源问一遍：
     * `works` → task、`projects` → project、`bots` → bot（用它的 type）。
     * 三张表都不认 ⇒ 这个实体不存在（调用方原来也是这么用 `readEntity` 的）。
     *
     * 为什么不再维护一张「身份登记处」：它记的 `type` 与域表逐行相同（生产不一致 0 条），
     * 等于换个名字把同一张表重造一遍（见 093-drop-entities）。
     */
    const readEntity = (id: string): EntityRecord | undefined => {
        const work = db.prepare('SELECT created_at FROM work_works WHERE id = ?').get(id) as
            | { created_at: number }
            | undefined;
        if (work !== undefined) return { id, type: 'task', createdAt: Number(work.created_at) };
        const project = db.prepare('SELECT created_at FROM work_projects WHERE id = ?').get(id) as
            | { created_at: number }
            | undefined;
        if (project !== undefined) return { id, type: 'project', createdAt: Number(project.created_at) };
        // 2026-12-16（#11）：bot id 不再是实体 id（脱钩后 bot 拿自己的 UUIDv7）——
        // 实体只有 task / project 两种（chat 容器）；bots 表不再参与身份判定
        return undefined;
    };

    /** 事件名 = `<type>.<verb>`：插件事件因此自动带上自己的命名空间 */

    /**
     * 投递状态 → 事件名（2026-12-10，u234）。
     *
     * **只有异常终态才落事件**（`failed` / `cancelled`）。用户 2026-12-10 的判据：
     * 「投递 session 的意思就是持久化参与会话，你只是个中间状态，为啥要参与会话的持久事件？」——
     * 即「要不要进事件流」看的是**需不需要投递到会话**，不是「它是不是临时态」。
     *
     *   · `queued` / `working` / `delivered` 不落 —— 「排上了 / 正在读 / 读到了」是投递自己的账
     *     （`deliveries` 表照旧记，8 个状态想记就记），会话里不需要看见；
     *   · 成功的事实在别处有更真的真源：它已经进了 items / 会话 transcript；
     *   · 只有「没送到」要被人看见，所以只留这两个终态。
     *
     * ⚠️ 历史库里 072 回填过的 `delivery.queued` / `.working` / `.delivered` 事件**不动**：
     * 事件流 append-only，删历史等于抹掉当时发生过的事。
     */

    /**
     * 重命名成备份表（`rooms` → `rooms_v0`）。迁移完成后才调，
     * 目的只是「数据还在磁盘上」而不是继续被读写。
     */
    const renameToBackup = (table: string, base: string): void => {
        let backup = base;
        for (let i = 1; ; i += 1) {
            const taken = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(backup) as
                | { x: number }
                | undefined;
            if (taken === undefined) break;
            backup = `${base}_${i}`;
        }
        db.exec(`ALTER TABLE ${table} RENAME TO ${backup}`);
    };

    /**
     * 分配任务号：`next` 是「下一个要发的号」，独立于任务行。
     * 一条语句原子完成（counters 不存在就种 1，否则 +1 并返回旧值），所以删掉最大号也不会被回收。
     */
    // 任务 / 项目域的读写已搬进 @diy-agent/work/store（2026-12-15 #73）：Store 只做委托。
    const workStoreDeps = {
        transaction,
        writeLegacyIdentity,
    };
    const workStore = createWorkStore(db, workStoreDeps, WORK_STORE_TABLES);
    // 迁移期的老库搬家（013/014 等）跑在表名迁移 116 与目录列改名 137 之前：
    // 表还叫 tasks / projects / counters，目录列还叫 workspace
    const legacyWorkStore = createWorkStore(db, workStoreDeps, {
        works: 'tasks',
        projects: 'projects',
        counters: 'counters',
        dirColumn: 'workspace',
        numberScope: 'task',
    });
    const { readWork, writeWork, writeProject } = workStore;
    /**
     * 写 `bot_messages` 行（`out` / `note` 与 `in` 共用；`in` 靠 `(bot_id, source)` 幂等）。
     */
    /**
     * `message` 之外的字段（`envelope` / `attachments` / `summary` …）整份存成 JSON。
     *
     * 为什么不「按需挑几个列」：这些字段是 `TranscriptEntry` 的形状，以后还会长；挑列就意味着
     * 每加一个字段就要一次迁移，而丢一个字段的后果是静默的（信封重建不出 `from`，
     * 2026-12-12 的真事：`from` 变成了 `system:legacy`）。整份 JSON 只有 `message` 单独一列，
     * 因为它是唯一要 grep / 体积占大头的东西。
     */
    /**
     * `journal` 里「这条日志属于哪个 bot」那一列，在迁移 100 前后不同名（`room_id` → `bot_id`）。
     *
     * 为什么不能写死新名字：**库侧的写入口在迁移之间就会被调到**（`migrateJournal()` 折
     * `journal_entries`、`appendJournal()` 写任务日志），而那些迁移（041 / 094）都跑在 100 **之前**，
     * 那一刻表还是老列名。写死新名字会让「老库第一次打开」当场报 `no such column`。
     * 100 跑完之后这条永远命中新名字；两个分支各自都是对的。
     *
     * **不缓存**：迁移 100 会在同一个 store 的生命周期里把列改名，缓存下来就永远停在老名字上
     *（实测：老库打开 → 100 改名 → 后续 `journalOf` 报 `no such column: room_id`）。
     */
    const journalTable = (): string =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'work_journal'").get() !==
        undefined
            ? 'work_journal'
            : 'journal';

    const journalBotColumn = (): string => {
        const cols = (db.prepare(`PRAGMA table_info(${journalTable()})`).all() as Array<{ name: string }>).map(
            (column) => column.name,
        );
        if (cols.includes('chat_id')) return 'chat_id';
        return cols.includes('bot_id') ? 'bot_id' : 'room_id';
    };

    const metaOf = (entry: BotMessageInput): string | null => {
        const meta: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entry)) {
            if (key === 'message' || key === 'messageId' || value === undefined) continue;
            meta[key] = value;
        }
        return Object.keys(meta).length === 0 ? null : JSON.stringify(meta);
    };

    /**
     * `bot_messages` 里「这条消息原文来自哪个 bot 的日志」的两列，在迁移 100 前后不同名：
     * `chat / room_seq` → `from_bot_id / from_bot_seq`（`bot_id` 那一列是「谁的日志」，两回事）。
     *
     * 为什么不能写死新名字：迁移 **098**（把旧会话文件导进 `bot_messages`）跑在 100 **之前**，
     * 那一刻表还是老列名 —— 写死新名字会让「老库第一次打开」当场报
     * `no column named from_bot_id`（实测 `bot-messages.test.ts` 的 097/098 用例）。
     * 100 跑完之后这里永远命中新名字，两条分支各自都是对的。
     */
    /** 会话消息表名（2026-12-16 表名迁移：116 之前叫 bot_messages，之后叫 agent_session_messages） */
    const botMessageTable = (): string =>
        db
            .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_messages'")
            .get() !== undefined
            ? 'agent_session_messages'
            : 'bot_messages';

    const botMessageColumns = (table: string): { conversation: string; seq: string; searchText: boolean } => {
        const names = new Set(
            (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
        );
        const base = names.has('from_bot_id')
            ? { conversation: 'from_bot_id', seq: 'from_bot_seq' }
            : { conversation: 'room', seq: 'room_seq' };
        // 128（历史索引）之后的表才有 search_text；老库迁移重放期（bot_messages）还没有它就别写
        return { ...base, searchText: names.has('search_text') };
    };

    const insertBotMessages = (botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void => {
        if (entries.length === 0) return;
        /*
         * `INSERT OR IGNORE` + `(bot_id, source)` 的部分唯一索引 = **幂等**：
         * 崩溃重投 / 重启回放会把同一条 `in` 再喂一次，靠 source 挡住第二行。
         * `out` / `note` 的 source 是 NULL（部分索引不覆盖 NULL），所以不受影响。
         */
        const table = botMessageTable();
        const columns = botMessageColumns(table);
        const insert = db.prepare(
            `INSERT OR IGNORE INTO ${table} (bot_id, at, turn, kind, source, ${columns.conversation}, ${columns.seq}, meta, message` +
                `${columns.searchText ? ', search_text' : ''}) ` +
                `VALUES (?,?,?,?,?,?,?,?,?${columns.searchText ? ',?' : ''})`,
        );
        const at = Date.now();
        for (const entry of entries) {
            const source =
                kind !== 'in'
                    ? null
                    : (entry.messageId ??
                      ((entry.chat ?? entry.room) === undefined || entry.seq === undefined
                          ? null
                          : `${entry.chat ?? entry.room}:${entry.seq}`));
            insert.run(
                botId,
                at,
                entry.turn ?? null,
                kind,
                source,
                entry.chat ?? entry.room ?? null,
                entry.seq ?? null,
                metaOf(entry),
                JSON.stringify(entry.message ?? null),
                // 写路径现抽 search_text（FTS 触发器会同步）；老行由迁移 130 一次性重算
                ...(columns.searchText ? [extractSessionText(entry.message ?? null, true)] : []),
            );
        }
    };

    /**
     * 老库搬家：`rooms.data.status` → 两态。
     *
     * 这一趟是**归一唯一的地方**（写入路径只认两态，见 `writeWork`）：历史三态按
     * `LEGACY_WORK_STATUS` 折，空值当 open —— 这两种都是「有明确答案的转换」。
     * 折不动的是真脏值（手改库 / 别的脚本写进来的），落 open 但**念出来**：
     * 静默把一个不认识的词变成 open，等于把数据问题做成常态。
     */
    const normalizeLegacyStatus = (id: string, raw: string, name: string): WorkStatus => {
        if (raw === '') return 'open';
        const mapped = LEGACY_WORK_STATUS[raw];
        if (mapped !== undefined) return mapped;
        if (WORK_STATUS_SET.has(raw)) return raw as WorkStatus;
        dbLog.emit({
            severityNumber: SeverityNumber.ERROR,
            body: '任务 status 不是合法值 → 按 open 处理',
            attributes: { workId: id, name, raw },
        });
        return 'open';
    };

    /**
     * 收容项目（`proj:unsorted`）：只在老数据没有归属时临时落脚，不是日常兑底。
     * 常量定义在 @diy-agent/migration —— 迁移 039 也用同一个 id，两处不能各拼一份。
     */
    const ensureRehouseProject = (): string => {
        if (db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(REHOUSE_PROJECT.id) === undefined) {
            legacyWorkStore.writeProject({
                id: REHOUSE_PROJECT.id,
                name: REHOUSE_PROJECT.name,
                dir: null,
                createdAt: Date.now(),
            });
        }
        return REHOUSE_PROJECT.id;
    };

    /**
     * 老库迁移：rooms（一个 data JSON 袋子）→ entities + tasks / projects。
     *
     * 幂等：逐行 upsert，编号沿用已有行；全部成功后才把 rooms 改名成备份表。
     * 中途抛错则 chats 原样留着，下次启动重试 —— 不会出现「一半搬完、入口全丢」。
     */
    const migrateLegacyChats = (): void => {
        const rows = db.prepare('SELECT * FROM rooms ORDER BY created_at ASC, rowid ASC').all() as Array<
            Record<string, unknown>
        >;
        const dataOf = (row: Record<string, unknown>): Record<string, unknown> => {
            try {
                const parsed: unknown = JSON.parse(String(row['data']));
                if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
            } catch {
                /* 坏 data 不该拦住整库迁移：当成空对象，至少保住身份与名字 */
            }
            return {};
        };

        // 两趟而不是一趟：`writeWork` 现在要求 projectId 指向一个**已存在**的项目，
        // 而老库按 created_at 排队时任务可能排在它的项目前面（历史数据没这个顺序保证）。
        // 先把项目全部落地，再搬任务 —— 否则一次顺序不合就整库搬不动。
        for (const row of rows) {
            if (String(row['type']) !== 'project') continue;
            const data = dataOf(row);
            legacyWorkStore.writeProject({
                id: String(row['id']),
                name: String(row['name']),
                dir: typeof data['dir'] === 'string' ? data['dir'] : null,
                createdAt: Number(row['created_at']) || Date.now(),
            });
        }

        for (const row of rows) {
            const id = String(row['id']);
            const type = String(row['type']);
            if (type === 'project') continue; // 第一趟已经落地
            const createdAt = Number(row['created_at']) || Date.now();
            const data = dataOf(row);
            const text = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');
            const rawStatus = text('status').trim().toLowerCase();

            if (type === 'task') {
                // 归属缺失 / 指向已删项目：老库搬家不能丢任务，也不能留空（留空正是要
                // 消灭的状态）—— 先落到收容项目，逐条念出来，等人认领。
                const declared = text('projectId');
                const alive =
                    declared !== '' &&
                    db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(declared) !== undefined;
                if (!alive && declared !== '') {
                    dbLog.emit({
                        severityNumber: SeverityNumber.ERROR,
                        body: '任务的 projectId 不存在 → 改挂默认项目',
                        attributes: {
                            workId: id,
                            name: String(row['name']),
                            projectId: declared,
                            fallback: REHOUSE_PROJECT.name,
                        },
                    });
                }
                legacyWorkStore.writeWork({
                    id,
                    title: String(row['name']),
                    projectId: alive ? declared : ensureRehouseProject(),
                    dir: text('dir') || null,
                    // 老库的 data.status 可能是三态 / 脏值：搬家的这一趟负责归一，
                    // 归不了就落 open 并**念出来**（写入路径已经只认两态，脏值进不去）
                    status: normalizeLegacyStatus(id, rawStatus, String(row['name'])),
                    closedAt: typeof data['closedAt'] === 'number' ? data['closedAt'] : null,
                    // 老 chats 没有聚焦这一维（2026-12-13：单条焦点已退役）
                    createdAt,
                    // 历史任务没有「最后改动」概念：用创建时刻兜，别让迁移当天变成全员更新
                    updatedAt: createdAt,
                });
            } else {
                /*
                 * 历史上有过其它类型（stock / 插件容器）：**不进任何域表，也不再留身份行**
                 * （2026-12-11，u249：`entities` 已删）。这类房间今天没有任何读端 ——
                 * `listChats()` 只从 projects / tasks / flow_runs 拼 —— 所以留一行身份
                 * 唯一的作用是让「它存在」这件事有个地方可查，而那件事已经没人问。
                 */
                dbLog.emit({
                    severityNumber: SeverityNumber.ERROR,
                    body: '跳过非任务 / 项目的老房间：没有域表可落',
                    attributes: { entityId: id, type },
                });
            }
        }

        const max = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM tasks').get() as { n: number };
        db.prepare("UPDATE counters SET next = ? WHERE scope = 'task'").run(Number(max.n) + 1);

        renameToBackup('rooms', 'rooms_v0');
    };

    /**
     * 老库迁移：`journal_entries` → `journal` 表。
     *
     * 2026-12-12（u254）：原先是写成 `events`（`event = <type>.journal`）再由迁移 087/094 归一，
     * 现在日志有自己的表、事件流也不再写 —— 直接落表。`createSchema` 在 003 就建好了 `journal`，
     * 而这条要跑说明库还停在 003 之前，表一定在。
     *
     * subject 已经不存在（理论上删房间时就清干净了）的行不硬造身份，留在 `journal_entries_v0` 里。
     */
    const migrateJournal = (): void => {
        const exists = db
            .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='journal_entries'")
            .get();
        if (exists === undefined) return;

        const rows = db
            .prepare(
                'SELECT j.at, j.entity_id, j.kind, j.text, e.type AS type FROM journal_entries j ' +
                    'LEFT JOIN entities e ON e.id = j.entity_id ORDER BY j.seq ASC',
            )
            .all() as Array<Record<string, unknown>>;

        transaction(() => {
            const insert = db.prepare(
                `INSERT INTO journal (${journalBotColumn()}, at, kind, text, unit) VALUES (?,?,?,?,NULL)`,
            );
            for (const row of rows) {
                const type = row['type'];
                if (type === null || type === undefined) continue;
                insert.run(String(row['entity_id']), Number(row['at']), String(row['kind']), String(row['text']));
            }
            renameToBackup('journal_entries', 'journal_entries_v0');
        });
    };

    /**
     * 老库迁移：`bots`（每个容器一个同名 bot）→ `bot_profiles`（类型级角色）。
     *
     * 合并规则 = `(type, persona)` 相同即同一个角色：
     *   · type 取 bot 归属容器的实体类型（project / task / …）；归属容器已不在时按 task 处理
     *   · 角色 id 复用组内**最早那行**的 bot id —— 单行组（几个项目 bot）的会话键因此一字不动，
     *     只有被合并掉的 26 个 task bot 需要改键
     *   · 角色名：单行组用 bot 名；合并组用类型名（「任务助手」）—— 否则 27 个任务会有一个
     *     叫「UI Workbench 架构对齐」的角色
     *   · primary：该类型里「组内在 room_members 当过 primary」次数最多的那组，平手取最早
     *
     * 会话 / 投递按新旧 id 映射重写；同一容器里两行撞到同一个角色时留 turn 大的那条并打日志。
     * 迁移完把旧表改名 `bots_v0` 留档（跟 `rooms_v0` 一个路数，不删人数据）。
     */
    const migrateBots = (): void => {
        const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='bots'").get();
        if (exists === undefined) return;
        // ⚠️ 只处理**老** bots 表：028 建的领域实例表也叫 bots，但它有 profile_id 而没有 persona。
        // 认错的话会把领域实例当老 bot 再折一遍，并在新库上查已被删的 primary_flag
        // （2026-11-30 实测：所有新建库的测试直接报 no such column: primary_flag）。
        const legacy = db
            .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('bots') WHERE name = 'persona'")
            .get() as { n: number };
        if (legacy.n === 0) return;
        const rows = db
            .prepare(
                `SELECT b.id AS id, b.name AS name, b.color AS color, b.persona AS persona, b.model_key AS model_key,
                        COALESCE(e.type, 'task') AS type,
                        0 AS primaries
                   FROM bots b LEFT JOIN entities e ON e.id = b.home_entity_id
                  ORDER BY b.rowid ASC`,
            )
            .all() as Array<Record<string, unknown>>;
        if (rows.length === 0) return;

        const now = Date.now();
        interface Group {
            type: string;
            persona: string;
            ids: string[];
            first: Record<string, unknown>;
            primaries: number;
        }
        const groups = new Map<string, Group>();
        for (const row of rows) {
            const type = String(row['type']);
            const persona = String(row['persona']);
            const key = `${type}\u0000${persona}`;
            const group = groups.get(key);
            if (group === undefined) {
                groups.set(key, {
                    type,
                    persona,
                    ids: [String(row['id'])],
                    first: row,
                    primaries: Number(row['primaries']),
                });
            } else {
                group.ids.push(String(row['id']));
                group.primaries += Number(row['primaries']);
            }
        }

        const remap = new Map<string, string>();
        /*
         * 2026-12-09：`bot_profiles` 删了，老 bots 折进的去处改成 `bots` 本身
         * （只剩一张身份表）。
         *
         * ⚠️ 这一步跑在 014，**早于** 028（028 才建新 `bots` 表）—— 所以必须先把老表
         * 改名留档，再自己把新表建出来，否则插进去的列老表没有（`no column named domain_type`）。
         * 028 那边 `CREATE TABLE IF NOT EXISTS` 见到表已在就跳过，不会打架。
         *
         * `domain_id` 留空：这一层搬的是**身份**，归属由 `ensureBot` 按需补上。
         */
        renameToBackup('bots', 'bots_v0');
        db.exec(`
            CREATE TABLE IF NOT EXISTS bots (
                id               TEXT PRIMARY KEY,
                -- 028 会在这张表上建 profile_id 索引（它跑在 014 之后）；064 再把它去掉。
                -- 留着这一列只为让中间那几步过得去，不是「模板还在」。
                profile_id       TEXT,
                domain_type      TEXT NOT NULL,
                domain_id        TEXT,
                created_at       INTEGER NOT NULL,
                model_key        TEXT,
                deleted_at       INTEGER,
                color            TEXT,
                instructions     TEXT,
                reasoning_effort TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS bots_domain ON bots(domain_type, domain_id);
        `);
        const insert = db.prepare(
            'INSERT OR REPLACE INTO bots (id, profile_id, domain_type, domain_id, color, instructions, model_key, reasoning_effort, created_at) VALUES (?,NULL,?,NULL,?,?,?,?,?)',
        );
        // primary 每类型一个：先按组算胜出者
        const primaryOf = new Map<string, Group>();
        for (const group of groups.values()) {
            const best = primaryOf.get(group.type);
            if (best === undefined || group.primaries > best.primaries) primaryOf.set(group.type, group);
        }
        let seq = 0;
        for (const group of groups.values()) {
            const id = group.ids[0]!;
            const modelKey = group.first['model_key'];
            insert.run(
                id,
                group.type,
                String(group.first['color']),
                group.persona,
                // 老库里有 `none@none/none` 这种占位值（当年拿它表示「没配」）：迁移时落成 null，
                // 空串 / 占位都不该进角色列 —— 角色没选模型 = 继续继承（房间 → 全局默认）
                modelKey === null || String(modelKey) === '' || String(modelKey) === PLACEHOLDER_MODEL_KEY
                    ? null
                    : String(modelKey),
                null,
                // 组内相对次序要稳定：主选按「建得早」排，这里就得给出单调的 createdAt
                now - (rows.length - seq) * 60_000,
            );
            seq += 1;
            for (const oldId of group.ids) remap.set(oldId, id);
        }

        const moved = [...remap.entries()].filter(([from, to]) => from !== to);
        // 会话文件（`.jsonl` / 旧 `.json`）不在事务里：先记下映射，事务提交后再改名。
        // 放在事务里一旦回滚，文件已经挪走而库没改，反而更难修。
        const fileRenames: Array<[string, string]> = [];
        transaction(() => {
            // 映射先落临时表：下面两张 JSON 大表的 author.id / owner 要**一次扫完**。
            // 以前是「每个映射都全表扫一遍」—— 真库 37 个映射 × 2274 条大 JSON ≈ 两分半，
            // 全都卡在这一段，迁移页上一行 running 一动不动（2026-11-27 实测）。
            db.exec('CREATE TEMP TABLE IF NOT EXISTS _bot_remap (from_id TEXT PRIMARY KEY, to_id TEXT NOT NULL)');
            db.exec('DELETE FROM _bot_remap');
            const addRemap = db.prepare('INSERT OR REPLACE INTO _bot_remap (from_id, to_id) VALUES (?,?)');

            let done = 0;
            const hasSessionState = runtime.hasTable('session_state');
            for (const [from, to] of moved) {
                addRemap.run(from, to);
                if (hasSessionState) {
                    // 撞键：同一容器里两个 bot 合并成一个角色 ⇒ 留 turn 大的那份会话
                    const dropped = db
                        .prepare(
                            'DELETE FROM session_state WHERE bot_profile_id = ? AND entity_id IN (SELECT entity_id FROM session_state WHERE bot_profile_id = ?)',
                        )
                        .run(from, to).changes;
                    if (Number(dropped) > 0) {
                        dbLog.emit({
                            severityNumber: SeverityNumber.ERROR,
                            body: '合并会话：丢掉重复的旧快照',
                            attributes: { from, to, dropped: Number(dropped) },
                        });
                    }
                    db.prepare('UPDATE session_state SET bot_profile_id = ? WHERE bot_profile_id = ?').run(to, from);
                }
                fileRenames.push([from, to]);
                db.prepare(
                    'DELETE FROM deliveries WHERE bot_id = ? AND entity_id IN (SELECT entity_id FROM deliveries WHERE bot_id = ?)',
                ).run(from, to);
                db.prepare('UPDATE deliveries SET bot_id = ? WHERE bot_id = ?').run(to, from);
                done += 1;
                if (done % 10 === 0 || done === moved.length) runtime.progress?.(done, moved.length);
            }

            if (moved.length > 0) {
                // 历史消息里的作者 id 也要跟着换：界面按「消息 author.id ∈ 当前成员」决定
                // 归属与是否显示 —— 不改的话，被合并掉的那批旧 bot 的消息会因对不上新角色 id
                // 而在界面上整段消失（数据在库里、只是看不见）。2026-11-26 实测发现。
                db.prepare(
                    "UPDATE entity_items SET item = json_set(item, '$.author.id', (SELECT to_id FROM _bot_remap WHERE from_id = json_extract(item, '$.author.id'))) " +
                        "WHERE json_extract(item, '$.author.id') IN (SELECT from_id FROM _bot_remap)",
                ).run();
                runtime.progress?.(moved.length, moved.length);
                // 提问的 owner 同理：ask 卡片的归属 /「谁问的」也按角色 id 认。
                db.prepare(
                    "UPDATE asks SET request = json_set(request, '$.owner', (SELECT to_id FROM _bot_remap WHERE from_id = json_extract(request, '$.owner'))) " +
                        "WHERE json_extract(request, '$.owner') IN (SELECT from_id FROM _bot_remap)",
                ).run();
            }
            // 老表已经在函数开头改名留档了（那时还没建新表），这里不再动
        });
        // 事务提交后再动文件：库是回滚得回来的，文件挪走就回不来了。
        for (const [from, to] of fileRenames) renameJournalsOfBot(from, to);
    };

    /**
     * 退役：房间级 `model_key`（2026-11-27 用户裁「模型真源 = 人设」）。
     *
     * `works` / `projects` 的 model_key 曾是「建容器时把默认模型写死一份」，于是角色级改动
     * 永远被它盖住（UI 显示角色级、执行读房间级）。这里把列直接删掉（SQLite ≥ 3.35）；
     * 删不动（老版本 / 被索引引用）就清空 —— 代码已经不再读写它，留着只是噪音。
     */
    // ── 跑迁移（2026-11-27 重构）───────────────────────────────────────
    // 编排全在 `./migrations/`：一个迁移一个文件、顺序 = 数组顺序、记账表 = schema_migrations。
    // 这里只提供「迁移允许用到的能力面」—— 纯库操作 + 三个必须走 store 语义的搬家
    // （老房间搬迁要分配任务编号、折 bots 要重写会话 / 消息、老日志要落事件流）。
    const runtime: MigrationRuntime = {
        // 迁移包的类型仍是 node:sqlite 的 DatabaseSync（改迁移文件会动 checksum 漂移）；
        // 端口就是 DatabaseSync 的 Proxy，结构上运行时等价，这里只作类型桥
        db: db as unknown as MigrationRuntime['db'],
        transaction,
        hasTable: (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name) !== undefined,
        columns: (table: string): Set<string> => {
            const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(table);
            if (exists === undefined) return new Set();
            return new Set(
                (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            );
        },
        // 模型账号稳定身份（B1，迁移 155）：model.yaml 的 (providerId, name) → account_id；
        // 缺失的 account_id 由 catalog 生成并原子回写 model.yaml（读时兼容）。内存库 / 没配置 = 空。
        modelAccountIdentities: () => {
            if (modelDir === undefined) return [];
            try {
                return listAccountIdentities(modelDir).map((item) => ({
                    providerId: item.providerId,
                    name: item.name,
                    accountId: item.accountId,
                }));
            } catch (error) {
                dbLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: 'model.yaml 账号身份读取失败：迁移 155 回填跳过（缺口保持 NULL）',
                    exception: error,
                });
                return [];
            }
        },
        // 留档名 = `<表>_v0`（2026-12-11 修：以前传的是 `'v0'`，迁移里一旦调用就把表改名成一个叫
        // `v0` 的表 —— `types.ts` 的契约本来就是「改名成 `<table>_v0`」，这里补齐）
        renameToBackup: (table: string): void => renameToBackup(table, `${table}_v0`),
        createSchema,
        legacyRooms: (): void => migrateLegacyChats(),
        foldBots: (): void => migrateBots(),
        legacyJournal: (): void => migrateJournal(),
        // 历史检索索引的迁移期重算（130 / 批 21 u36）：只在迁移事务里补 `search_text IS NULL` 的行（老库升级用；新库零行零成本）
        reindexHistorySearch: (): { chat: number; session: number; journal: number } => reindexHistorySearch(db),
        importSessionsState: () => {
            if (dataRoot === undefined) return { bots: 0 };
            const { bots } = importSessionFiles();
            return { bots };
        },
        importSessions: () => {
            if (dataRoot === undefined) return { files: 0, rows: 0 };
            const { files, rows } = importSessionFiles();
            return { files, rows };
        },
        // 存量工具输出外置：迁移器已开着事务（执行 + 记账同进同退），实现只复用它的写入路径。
        // 内存库（`:memory:`）没有数据根 → 无处放文件，什么都不做（也就永远不会「迁完」）。
        offloadToolOutputs: (report) => {
            if (dataRoot === undefined) return { offloaded: 0, bytesMoved: 0, failed: 0 };
            const stats = offloadExistingToolOutputs(db, {
                dataRoot,
                inTransaction: true,
                ...(report === undefined ? {} : { onProgress: report }),
            });
            return { offloaded: stats.offloaded, bytesMoved: stats.bytesMoved, failed: stats.failed };
        },
        // 会话存储退役：024 迁移调用；内存库没有文件，直接报「已完成」。
        sessionStorage: {
            collapseRoomKey: (chatId, botId) =>
                dataRoot === undefined
                    ? { renamed: 0, dropped: 0 }
                    : collapseChatPrefixedJournal(dataRoot, chatId, botId),
            renameBotKeyInRoom: (chatId, fromBotId, toBotId) => {
                moveBotMessages(fromBotId, toBotId);
                return dataRoot === undefined
                    ? { renamed: 0, dropped: 0 }
                    : renameSessionJournalInChat(dataRoot, chatId, fromBotId, toBotId);
            },
            // u238：bot 本身换了 id（`bots.id` 换成领域 id）→ 会话文件改名，正文不动
            renameBotId: (fromBotId, toBotId) => {
                moveBotMessages(fromBotId, toBotId);
                return dataRoot === undefined ? { renamed: 0 } : renameSessionJournalFile(dataRoot, fromBotId, toBotId);
            },
            legacyCount: () => (dataRoot === undefined ? { rows: 0, files: 0 } : legacySessionCount(db, dataRoot)),
            migrate: () => {
                if (dataRoot === undefined) return { migrated: 0, skipped: 0, dropped: false };
                // 旧表里的 bot 真 id：文件名反解不出来，只能趁表还在先记下来
                const legacyBots = (() => {
                    try {
                        return (
                            db.prepare('SELECT DISTINCT bot_profile_id AS id FROM session_state').all() as Array<{
                                id: string;
                            }>
                        ).map((row) => row.id);
                    } catch {
                        return [];
                    }
                })();
                const stats = migrateLegacySessionState(db, dataRoot);
                // 全部写成功后才清旧 .json（失败时 migrate 会抛，走不到这里）
                cleanupLegacySnapshots(dataRoot);
                /*
                 * 刚迁出来的 `.jsonl` 立刻导进表：运行时已不读文件（u258）。
                 * 此刻表可能还没建（024 远早于 097/098）—— 那就把「safeName → 真 id」写下来，
                 * 让 097/098 导入时按真 id 落库（否则 `bot:1` 会变成 `bot_1`）。
                 */
                if (legacyBots.length > 0) {
                    // sync-io-ok: 迁移一次性写（与 migrateLegacySessionState 同处）
                    writeFileSync(
                        join(dataRoot, 'sessions', '.bot-ids.json'),
                        JSON.stringify(Object.fromEntries(legacyBots.map((botId) => [safeName(botId), botId]))),
                        'utf8',
                    );
                }
                for (const botId of legacyBots) importSessionOf(botId);
                return stats;
            },
            verify: () =>
                dataRoot === undefined ? { ok: '内存库无会话文件', problems: [] } : verifySessionStorage(db, dataRoot),
        },
        log: (message: string): void => {
            dbLog.emit({ severityNumber: SeverityNumber.ERROR, body: message });
        },
    };
    /*
     * **迁移前自动备份**（2026-12-10，u241）。
     *
     * 启动路径以前是裸着跑的：`applyMigrations()` 同步执行完就完事，没有备份也没有回滚 ——
     * 而 079/080/081/082 这类「改 bot id、删表、改会话文件名」的迁移就是在这里跑的。
     * 迁移页那条路（`migrate-worker`）一直有备份，差别只是「谁在用」，没有道理：
     * 破坏性迁移不论从哪触发都该先备份。
     *
     * 三条判据：
     *   · 内存库（测试）没有可备份的东西 → 跳过；
     *   · 全新库（连 entities 都没有）→ 跳过（还没数据可毁）；
     *   · 没有待跑的迁移 → 跳过（不白白拷 1G 会话）。
     */
    let backupDir: string | undefined;
    if (file !== ':memory:' && options.backupBeforeMigrate !== false) {
        const pending = missingMigrations(db);
        /*
         * 全新库的判据：**任务表在不在**。
         *
         * 以前看 `entities` —— 那张身份表 2026-12-11（u249）删掉了，任何库都没有它；
         * 继续用它当判据会把**每个老库都当成新的**（于是破坏性迁移不备份，正好反了）。
         * 取 `works`：它是最早由 003 建出来的域表之一，老库一定有。
         * 2026-12-16 表名迁移之后它叫 `work_works` —— 两个名字都认，别把已迁库当新库。
         */
        const fresh = !runtime.hasTable('tasks') && !runtime.hasTable('work_tasks') && !runtime.hasTable('work_works');
        if (pending.length > 0 && !fresh) {
            try {
                const backup = backupBeforeMigrate(file);
                backupDir = backup?.dir;
                if (backup !== undefined) {
                    dbLog.emit({
                        severityNumber: SeverityNumber.ERROR,
                        body: '跑迁移前已备份',
                        attributes: {
                            pending: pending.length,
                            dir: backup.dir,
                            dbMB: (backup.dbBytes / 1048576).toFixed(1),
                            ...(backup.sessionsBytes > 0
                                ? { sessionsMB: (backup.sessionsBytes / 1048576).toFixed(1) }
                                : {}),
                        },
                    });
                }
            } catch (error) {
                // 备份做不成 → **不开始迁移**（宁可不动，也不要留下半迁移的库）
                throw Object.assign(
                    new Error(`迁移前备份失败，已中止迁移：${error instanceof Error ? error.message : String(error)}`),
                    { code: 'migration/backup-failed' },
                );
            }
        }
    }
    let migrationRun;
    try {
        migrationRun = applyMigrations(runtime, report);
    } catch (error) {
        /*
         * **先关连接再回滚**：回滚是「把备份文件拷回原路径」，而这条连接还开着的话，
         * SQLite 的页缓存 / WAL 会跟着写回去 —— 拷出来的库就成了「file is not a database」
         * （2026-12-10 migrate-worker 的回滚用例直接红）。关掉再拷，谁都不持有它。
         */
        try {
            db.close();
        } catch {
            /* 已经关过 */
        }
        // 失败就地回滚（只在「本次真的跑过迁移 + 有备份」时）—— 半迁移的库比不迁更糟
        if (backupDir !== undefined) {
            try {
                restoreBackup(file, backupDir);
                dbLog.emit({
                    severityNumber: SeverityNumber.ERROR,
                    body: '迁移失败，已回滚到备份',
                    attributes: { dir: backupDir },
                });
            } catch (restoreError) {
                dbLog.emit({
                    severityNumber: SeverityNumber.ERROR,
                    body: '迁移失败且回滚失败',
                    attributes: { dir: backupDir },
                    exception: restoreError,
                });
            }
        }
        throw error;
    }
    // 启动日志报一句「库版本」：出问题时第一眼看的就是它（没跑东西就不啰嗦）
    if (migrationRun.ran.length > 0) {
        dbLog.emit({
            severityNumber: SeverityNumber.ERROR,
            body: '库版本已就位',
            attributes: { total: migrationRun.total, ran: migrationRun.ran.length, ids: migrationRun.ran.join(', ') },
        });
    }
    // 迁移跑完**自检**（2026-11-27）：步骤 done ≠ 库是对的。孤儿引用 / 行数对不上在这里爆，
    // 而不是等某个读路径撞上变成 500。判据见 ./verify-migrations.ts（error 拦启动，warn 只报）。
    //
    // 2026-12-20：自检口径按「本次启动是否真动过库」分两档 —— 没跑迁移的普通启动只跑走索引的
    // 廉价项；全表扫描项（FTS 行数对齐、orphan-entity-items，生产库 2.1GB 上扫 1~2GB）只在
    // `ran / baselined / converged` 非空时跑。根据：当天两次启动 `openStore` 12.3s / 13.2s（日志
    // `[diy:boot] 装配完成 total=12353ms … openStore=12298ms`、`[diy:lag] … 12181ms`，
    // `cpuRatio=23%` 说明在等 IO）—— 刚加的 FTS 行数自检冷缓存全扫把磁盘打满。
    const migrated =
        migrationRun.ran.length > 0 || migrationRun.baselined.length > 0 || migrationRun.converged.length > 0;
    const findings = verifyDatabase(runtime, { fullScan: migrated });
    if (findings.length > 0) {
        const hard = findings.filter((item) => item.level === 'error');
        const detail = describeFindings(findings);
        dbLog.emit({
            severityNumber: SeverityNumber.ERROR,
            body: '迁移后自检',
            attributes: { detail, hard: hard.length },
        });
        report({ id: 'verify', title: '迁移后自检', state: hard.length > 0 ? 'failed' : 'done', note: detail });
        if (hard.length > 0) {
            throw Object.assign(new Error(`迁移后自检未通过：${detail}`), { code: 'migration/verify-failed' });
        }
    }

    // 会话存储迁移（024）在 applyMigrations 里跑：文件 IO 由本 runtime 提供。
    // 这里**不再**隐式迁移 —— 迁移页负责备份 / 校验 / 失败回滚，启动路径不再偷跑。
    // 磁盘卫生：一次性清掉存量 `task.md` 导出物（2026-12-21 用户裁：值全在库里，文件没用）。
    if (dataRoot !== undefined) mirror(() => sweepTaskDocs(dataRoot));

    /** 委派行 + lease 投影列（父 Work / 子 session / 租约状态全按 lease_id JOIN 出来，不在 work_delegations 落列） */
    const DELEGATION_SELECT =
        'SELECT d.*, l.work_id AS lease_work_id, l.session_id AS lease_session_id, l.status AS lease_status ' +
        'FROM work_delegations d JOIN work_worker_leases l ON l.id = d.lease_id';
    const delegationOfDb = (id: string): DelegationRecord | undefined => {
        const row = db.prepare(`${DELEGATION_SELECT} WHERE d.id = ?`).get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : delegationRowOf(row);
    };

    /**
     * Work 级活动时间的唯一算法（u81）：取这个 Work 自己 / WorkItem / journal / 产物 / flow 事件 / 租约
     * 这些表里最晚的时刻。只读投影（不落列、不迁移、不做门禁）。
     */
    const lastActivityAtByWork = (workIds: readonly string[]): Record<string, number> => {
        const ids = [...new Set(workIds.filter((id) => typeof id === 'string' && id !== ''))];
        const out: Record<string, number> = {};
        if (ids.length === 0) return out;
        const marks = ids.map(() => '?').join(',');
        const bump = (key: unknown, at: unknown): void => {
            if (typeof key !== 'string' || key === '') return;
            const n = typeof at === 'number' ? at : Number(at);
            if (!Number.isFinite(n) || n <= 0) return;
            if ((out[key] ?? 0) < n) out[key] = n;
        };
        const scan = (sql: string): void => {
            try {
                const rows = db.prepare(sql).all(...ids) as Array<Record<string, unknown>>;
                for (const row of rows) bump(row['id'], row['at']);
            } catch {
                /* 单表缺失（剪裁过的测试库）不影响其余来源；活动时间是只读投影，不该让它炸 */
            }
        };
        scan(`SELECT id, updated_at AS at FROM work_works WHERE id IN (${marks})`);
        scan(
            `SELECT work_id AS id, MAX(updated_at) AS at FROM work_items WHERE work_id IN (${marks}) GROUP BY work_id`,
        );
        scan(
            `SELECT ${journalBotColumn()} AS id, MAX(at) AS at FROM work_journal WHERE ${journalBotColumn()} IN (${marks}) GROUP BY ${journalBotColumn()}`,
        );
        scan(
            `SELECT chat_id AS id, MAX(COALESCE(checked_at, created_at)) AS at FROM work_artifacts ` +
                `WHERE chat_id IN (${marks}) GROUP BY chat_id`,
        );
        scan(`SELECT work_id AS id, MAX(at) AS at FROM work_flow_events WHERE work_id IN (${marks}) GROUP BY work_id`);
        scan(
            `SELECT work_id AS id, MAX(updated_at) AS at FROM work_worker_leases WHERE work_id IN (${marks}) GROUP BY work_id`,
        );
        return out;
    };

    /**
     * Work 级优先级投影（2026-12-30 Work #278）：= 该 Work 全部 WorkItems 的最大优先级（P0 最高）。
     * 只读投影，不落列；没有任何 WorkItem 设了 priority 的 Work 不出键。
     */
    const priorityByWork = (workIds: readonly string[]): Record<string, WorkItemPriority> => {
        const ids = [...new Set(workIds.filter((id) => typeof id === 'string' && id !== ''))];
        const out: Record<string, WorkItemPriority> = {};
        if (ids.length === 0) return out;
        const marks = ids.map(() => '?').join(',');
        try {
            const rows = db
                .prepare(`SELECT work_id, priority FROM work_items WHERE work_id IN (${marks}) AND priority IS NOT NULL`)
                .all(...ids) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const workId = row['work_id'];
                const p = row['priority'];
                if (typeof workId !== 'string' || !isWorkItemPriority(p)) continue;
                const best = out[workId];
                if (best === undefined || workItemPriorityRank(p) < workItemPriorityRank(best)) out[workId] = p;
            }
        } catch {
            /* 剪裁过的测试库（没有 work_items 表）当没优先级：只读投影不该炸 */
        }
        return out;
    };

    return {
        db,
        ensureBot(domainType: string, domainId: string): string {
            /*
             * 2026-12-16（#11）：bot id 与领域 id **脱钩** —— 一个领域最多一行 bot（`bots_domain`
             * 唯一索引，一房一 bot 的硬约束），按 `domain_id` 找，而不是拿领域 id 当主键。
             */
            const found = db
                .prepare('SELECT id, deleted_at FROM agent_bots WHERE domain_id = ? LIMIT 1')
                .get(domainId) as { id: string; deleted_at: number | null } | undefined;
            if (found !== undefined) {
                /*
                 * 软删过的**就地复活**（清 deleted_at，id 不变）：接回它的会话历史（按 botId 索引）；
                 * 不新建行是因为 `bots_domain` 唯一索引保证一房只有一行。
                 */
                if (found.deleted_at !== null) {
                    db.prepare('UPDATE agent_bots SET deleted_at = NULL WHERE id = ?').run(found.id);
                }
                return found.id;
            }
            /*
             * 新 bot 拿自己的 **UUIDv7**（与实体 id 同形，无前缀；用户 2026-12-16 定）；
             * 出厂值（颜色 / 人格）在建这一刻就写进本行 —— 没有模板可继承了。
             */
            if (!BOT_TYPES.includes(domainType)) {
                throw new Error(
                    `不支持的 bot 类型：${domainType}（只允许 ${BOT_TYPES.join(' / ')}）`,
                    { cause: { code: 'bot/invalid-type' } },
                );
            }
            const botId = newEntityId(Date.now());
            const traits = defaultBotTraitsOf(domainType);
            if (domainType === 'project') {
                /*
                 * project bot 必须绑定目录（迁移 156）：root_dir 取所属项目的 dir（非空）。
                 * 调用方（建项目 / 种子）必须先落 work_projects 行，再 ensureBot。
                 */
                const ref =
                    (
                        db.prepare('SELECT dir FROM work_projects WHERE id = ?').get(domainId) as
                            | { dir?: string | null }
                            | undefined
                    )?.dir?.trim() ?? '';
                if (ref === '') {
                    throw new Error(`project bot 必须绑定目录：项目 ${domainId} 没有 dir`, {
                        cause: { code: 'bot/project-root-dir-required' },
                    });
                }
                db.prepare(
                    'INSERT INTO agent_bots (id, type, domain_id, color, instructions, root_dir) VALUES (?,?,?,?,?,?)',
                ).run(botId, domainType, domainId, traits.color, traits.instructions, ref);
            } else {
                db.prepare('INSERT INTO agent_bots (id, type, domain_id, color, instructions) VALUES (?,?,?,?,?)').run(
                    botId,
                    domainType,
                    domainId,
                    traits.color,
                    traits.instructions,
                );
            }
            return botId;
        },
        listBots(): BotRow[] {
            return readBots();
        },
        projectApprovalModeOf(projectId: string): ApprovalMode | null {
            const row = db
                .prepare(
                    "SELECT approval_mode FROM agent_bots WHERE domain_id = ? AND type = 'project' AND deleted_at IS NULL ORDER BY rowid ASC LIMIT 1",
                )
                .get(projectId) as { approval_mode?: unknown } | undefined;
            return row?.approval_mode === 'auto' || row?.approval_mode === 'human' ? row.approval_mode : null;
        },
        setProjectApprovalMode(projectId: string, approvalMode: ApprovalMode | null): boolean {
            const result = db
                .prepare("UPDATE agent_bots SET approval_mode = ? WHERE domain_id = ? AND type = 'project'")
                .run(approvalMode === 'auto' || approvalMode === 'human' ? approvalMode : null, projectId);
            return Number(result.changes) > 0;
        },
        softDeleteBot(botId: string): boolean {
            const result = db
                .prepare('UPDATE agent_bots SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
                .run(Date.now(), botId);
            /*
             * 不用再同步成员表（2026-12-10，u235 步 D）：成员是 `bots.domain_id` 派生的，
             * 且 `readBots()` 默认只读存活行 —— 打了 `deleted_at` 就从 @ 列表里消失了。
             * 以前这里还得 `DELETE FROM room_members`，正是「两份真源要手动对齐」的现场。
             */
            return result.changes > 0;
        },
        restoreBot(botId: string): boolean {
            const result = db
                .prepare('UPDATE agent_bots SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL')
                .run(botId);
            return result.changes > 0;
        },
        setBotModel(botId: string, modelKey: string | null | undefined, reasoningEffort?: string | null): void {
            // `undefined` = 不动这一列（只改 effort 时用）；`null` / 空串 = 清掉
            if (modelKey !== undefined) {
                const key = modelKey === null || modelKey.trim() === '' ? null : modelKey.trim();
                // 双写（B1）：model_key 是展示快照，account_id 是稳定身份（同一条 UPDATE 落）
                db.prepare('UPDATE agent_bots SET model_key = ?, account_id = ? WHERE id = ?').run(
                    key,
                    key === null ? null : modelAccountIdOf(key),
                    botId,
                );
            }
            // effort 不传 = 不动（模型 chip 与 effort chip 各自只改自己那个）
            if (reasoningEffort !== undefined) {
                db.prepare('UPDATE agent_bots SET reasoning_effort = ? WHERE id = ?').run(
                    reasoningEffort === null || reasoningEffort.trim() === '' ? null : reasoningEffort.trim(),
                    botId,
                );
            }
        },
        appendItem(chatId: string, item: Item): Item {
            // 2026-12-16（#16）：查询用字段写成列（与 item JSON 同刻镜像；JSON 仍是完整载荷）
            const result = db
                .prepare(
                    'INSERT INTO chat_entries (chat_id, item_id, type, scope, status, turn, turn_id, author_id, author_role, at, item, search_text) ' +
                        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                )
                .run(
                    chatId,
                    item.id,
                    item.type,
                    eventScopeOf(item),
                    item.status,
                    item.turn ?? null,
                    item.turnId ?? null,
                    item.author?.id ?? null,
                    item.author?.role ?? null,
                    item.at,
                    JSON.stringify(item),
                    extractItemText(item, true),
                );
            const saved = { ...item, seq: Number(result.lastInsertRowid) };
            // 产物识别：人与 agent 说的话里出现的地址 / 文档路径，自动挂到「这一轮在做的那条WorkItem」名下。
            // **必须 best-effort** —— 识别只值一条附注，绝不能因为它把消息本身弄丢。
            try {
                const text = textOfItem(item);
                // 归属：单条焦点退役（2026-12-13）之后没有「这一轮在做哪条」，所以**不再猜** ——
                // 自动识别的地址只按任务记（`workItemId = ''`，任务级产物）。
                // 要挂到具体条目上，agent 显式用 `work_artifact`（判据没变：定不出归属就不假装定得出）。
                if (text !== '') {
                    recordArtifacts(db, {
                        entityId: chatId,
                        workItemId: '',
                        messageId: item.id,
                        sourceSeq: saved.seq,
                        text,
                        at: item.at,
                        newId: newEntityId,
                    });
                }
            } catch {
                // 忽略：产物是附加信息，失败静默（下次同一条地址还会被再认一次）
            }
            return saved;
        },
        listArtifacts(chatId: string, workItemId?: string): Artifact[] {
            return listArtifactsFromDb(db, {
                entityId: chatId,
                ...(workItemId === undefined ? {} : { workItemId }),
            });
        },
        attachArtifact(chatId, input) {
            return attachArtifactInDb(db, {
                entityId: chatId,
                url: input.url,
                ...(input.kind === undefined ? {} : { kind: input.kind }),
                ...(input.label === undefined ? {} : { label: input.label }),
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.workItemId === undefined ? {} : { workItemId: input.workItemId }),
                newId: newEntityId,
            });
        },
        updateArtifact(chatId, input) {
            return updateArtifactInDb(db, { entityId: chatId, ...input }) > 0;
        },
        dropArtifact(chatId, url) {
            return dropArtifactInDb(db, { entityId: chatId, url }) > 0;
        },
        setArtifactStatus(chatId: string, url: string, status: 'live' | 'gone'): void {
            setArtifactStatusInDb(db, { entityId: chatId, url, status });
        },
        appendJournal(
            chatId: string,
            input: { kind: JournalKind; text: string; at?: number; workitemId?: string },
        ): JournalEntry {
            const at = input.at ?? Date.now();
            const workitemId = input.workitemId === undefined || input.workitemId === '' ? undefined : input.workitemId;
            /*
             * 直接写 `journal` 表（2026-12-12，u252）。以前这一步是 `insertEvent({event:'journal'})`，
             * 而读端要的只是「这个房记过哪几条」—— 让内容走一遍事件流的形状（JSON data +
             * 房内序号）没有任何人受益（`room_seq` 只服务会话水位，日志不参与）。
             */
            const result = db
                .prepare(
                    `INSERT INTO work_journal (${journalBotColumn()}, at, kind, text, workitem_id, search_text) VALUES (?,?,?,?,?,?)`,
                )
                .run(
                    chatId,
                    at,
                    input.kind,
                    input.text,
                    workitemId ?? null,
                    extractItemText({ type: 'chat', data: { text: input.text } }, true),
                );
            const seq = Number(result.lastInsertRowid);
            const entry: JournalEntry = {
                seq,
                at,
                kind: input.kind,
                text: input.text,
                ...(workitemId === undefined ? {} : { workitemId }),
            };
            // 任务的日志同时追加到 <任务目录>/journal.jsonl（append-only 的天然形状）
            const work = dataRoot === undefined ? undefined : readWork(chatId);
            if (dataRoot !== undefined && work !== undefined) mirror(() => appendJournalLine(dataRoot, work, entry));
            return entry;
        },
        journalOf(chatId: string, limit: number): JournalEntry[] {
            /*
             * 读 `journal` 表（2026-12-12，u252）。历史行由迁移 094 从 `events` 搬过来
             *（含更早的 `task.journal` / `project.journal` / `workflow.journal` 三种名字）。
             */
            const rows = db
                .prepare(
                    `SELECT seq, at, kind, text, workitem_id FROM work_journal WHERE ${journalBotColumn()} = ? ORDER BY seq DESC LIMIT ?`,
                )
                .all(chatId, limit) as Array<Record<string, unknown>>;
            return rows
                .map((row) => {
                    // 未知 kind 归位成 progress：journal 的 kind 由 schema 硬校验（context 里
                    // `journal.entries[].kind` 是枚举），一条脏数据会让**整轮上下文装配崩掉**。
                    // 2026-11-27 实测：lab 里 bot 把步骤写成 `kind: "step"` → 启动即 ZodError。
                    const kind: JournalKind = JOURNAL_KINDS.includes(row['kind'] as JournalKind)
                        ? (row['kind'] as JournalKind)
                        : 'progress';
                    const workitemId = row['workitem_id'];
                    return {
                        seq: Number(row['seq']),
                        at: Number(row['at']),
                        kind,
                        text: String(row['text'] ?? ''),
                        ...(typeof workitemId === 'string' && workitemId !== '' ? { workitemId } : {}),
                    };
                })
                .reverse();
        },
        appendBotMessages(botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void {
            insertBotMessages(botId, kind, entries);
        },
        botMessagesOf(botId: string, limit: number): BotMessageRow[] {
            const rows = db
                .prepare(
                    'SELECT seq, at, turn, kind, source, message FROM agent_session_messages WHERE bot_id = ? ' +
                        'ORDER BY seq DESC LIMIT ?',
                )
                .all(botId, limit) as Array<Record<string, unknown>>;
            return rows.map((row) => {
                let message: unknown = null;
                try {
                    message = JSON.parse(String(row['message']));
                } catch {
                    /* 坏行不该让整段上下文读不出来 */
                }
                return {
                    seq: Number(row['seq']),
                    at: Number(row['at']),
                    turn: row['turn'] === null ? null : Number(row['turn']),
                    kind: String(row['kind']) as BotMessageKind,
                    source: row['source'] === null ? null : String(row['source']),
                    message,
                };
            });
        },
        searchBotMessages(botId: string, query: SessionMessageQuery = {}): SessionMessageHit[] {
            const table = botMessageTable();
            const where = ['bot_id = ?'];
            const args: Array<string | number> = [botId];
            if (query.includeRetired === false) where.push('retired_at IS NULL');
            if (query.turnFrom !== undefined) {
                where.push('turn >= ?');
                args.push(query.turnFrom);
            }
            if (query.turnTo !== undefined) {
                where.push('turn <= ?');
                args.push(query.turnTo);
            }
            if (query.seqFrom !== undefined) {
                where.push('seq >= ?');
                args.push(query.seqFrom);
            }
            if (query.seqTo !== undefined) {
                where.push('seq <= ?');
                args.push(query.seqTo);
            }
            const q = query.q?.trim() ?? '';
            if (q !== '') {
                // 转义 LIKE 通配符 —— 用户搜的是字面量（比如 100% 或 a_b）
                where.push("message LIKE ? ESCAPE '\\'");
                args.push(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
            }
            const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 20)));
            args.push(limit);
            const rows = db
                .prepare(
                    `SELECT seq, at, turn, kind, retired_at, message FROM ${table} WHERE ${where.join(' AND ')} ` +
                        'ORDER BY seq DESC LIMIT ?',
                )
                .all(...args) as Array<Record<string, unknown>>;
            // 查的是最近 N 条（DESC 才截得对），回去按时间正序给
            return rows.reverse().map((row) => {
                let message: unknown = null;
                try {
                    message = JSON.parse(String(row['message']));
                } catch {
                    /* 坏行跳过正文，不影响其他命中 */
                }
                const text = sessionMessageText(message);
                const role =
                    message !== null &&
                    typeof message === 'object' &&
                    typeof (message as { role?: unknown }).role === 'string'
                        ? (message as { role: string }).role
                        : '';
                return {
                    seq: Number(row['seq']),
                    at: Number(row['at']),
                    turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
                    kind: String(row['kind']) as BotMessageKind,
                    retired: row['retired_at'] !== null && row['retired_at'] !== undefined,
                    role,
                    snippet: sessionSnippetOf(text, q),
                    chars: text.length,
                };
            });
        },
        /*
         * 提问是**状态**，不是事件流（2026-12-11，u242「不重放」口径）。
         *
         * 2026-12-09（u233）曾把它合进 `ask.*` 事件流，理由是「少一张表」；
         * 但页面要的是「这张卡现在怎么样」—— 状态表一次读就够，事件流还要折。
         * 迁移 090 把历史 `ask.*` 事件折回这张表，之后不再写这些事件。
         *
         * 幂等：同一 askId 重复写同一个状态不会多出第二行（UPSERT）。
         */
        putAsk(record: AskRecord): void {
            /*
             * `chat_id` 在老库上是裸列（没有外键约束），但没有实体时写进去只会让人以为
             * 「这个房有提问」—— 保持旧行为：实体不存在就不写。
             */
            // 存在性由域表回答（2026-12-11，u249：身份表已删）
            if (readEntity(record.entityId) === undefined) return;
            db.prepare(
                `INSERT INTO chat_asks (ask_id, chat_id, at, request, state, answer, reason, settled_at)
                 VALUES (?,?,?,?,?,?,?,?)
                 ON CONFLICT(ask_id) DO UPDATE SET
                     state=excluded.state,
                     answer=COALESCE(excluded.answer, chat_asks.answer),
                     reason=COALESCE(excluded.reason, chat_asks.reason),
                     settled_at=COALESCE(excluded.settled_at, chat_asks.settled_at)`,
            ).run(
                record.askId,
                record.entityId,
                record.at,
                JSON.stringify(record.request),
                record.state,
                record.answer === undefined ? null : JSON.stringify(record.answer),
                record.reason ?? null,
                record.settledAt ?? null,
            );
        },
        asksOf(entityId: string): AskRecord[] {
            const rows = db
                .prepare(
                    'SELECT ask_id, chat_id, at, request, state, answer, reason, settled_at FROM chat_asks ' +
                        'WHERE chat_id = ? ORDER BY at ASC, ask_id ASC',
                )
                .all(entityId) as Array<Record<string, unknown>>;
            const records = rows.map((row) => {
                const base = {
                    askId: String(row['ask_id']),
                    entityId: String(row['chat_id']),
                    at: Number(row['at']),
                    request: JSON.parse(String(row['request'])) as AskRecord['request'],
                    state: String(row['state']) as AskRecord['state'],
                };
                return {
                    ...base,
                    ...(row['answer'] === null
                        ? {}
                        : { answer: JSON.parse(String(row['answer'])) as AskRecord['answer'] }),
                    ...(row['reason'] === null ? {} : { reason: String(row['reason']) }),
                    ...(row['settled_at'] === null ? {} : { settledAt: Number(row['settled_at']) }),
                } as AskRecord;
            });
            /*
             * 只留最近 `ASK_KEEP_SETTLED` 条**已收尾**的（pending 永不截）。
             *
             * 旧实现是真删（`pruneAsks`），事件流时代改成读时截断；现在回到表也保持「读时截断」——
             * 行照留，只是不都显示，行为与这几年一致而数据不丢。
             */
            const settled = records.filter((record) => record.state !== 'pending');
            const dropped = new Set(
                settled.slice(0, Math.max(0, settled.length - ASK_KEEP_SETTLED)).map((record) => record.askId),
            );
            return records.filter((record) => !dropped.has(record.askId));
        },
        deleteChat(chatId: string): void {
            // 删之前记下任务（目录要按创建日挪进 _trash），删之后就读不到了
            const work = dataRoot === undefined ? undefined : readWork(chatId);
            // 顺序不重要（没有外键），但都按 chat_id 走索引或主键
            db.prepare('DELETE FROM chat_entries WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM agent_turns WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM agent_turn_requests WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM agent_context_compactions WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM chat_asks WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM chat_deliveries WHERE chat_id = ?').run(chatId);
            /*
             * 这个领域自己的 bot：**先收拾会话，再删行**。
             *
             * `removeJournalsOfChat` 是按 `bots` 里这一行的 id 找人的 —— 反过来的话它查不到人，
             * 会话文件就留在磁盘上（组合验证里踩到过）。
             *
             * 以前这两件事靠 `DELETE FROM entities`（身份行）级联完成；身份表删掉之后
             * （2026-12-11，u249）**每一行都得自己点名删**，顺序保持「先文件、后行」。
             */
            const botRows = db.prepare('SELECT id FROM agent_bots WHERE domain_id = ?').all(chatId) as Array<{
                id: string;
            }>;
            removeJournalsOfChat(chatId);
            /*
             * 一个 id 贯穿（领域行 → 消息 / 事件），所以这里是「按 id 逐张点名」：
             * 没有身份行可以级联，漏一张就会留下孤儿（这正是删掉身份表要付的代价）。
             * bot 那一行现在按 `domain_id` 找（bot id 与领域 id 脱钩，#11）。
             */
            db.prepare('DELETE FROM agent_bots WHERE domain_id = ?').run(chatId);
            db.prepare('DELETE FROM work_works WHERE id = ?').run(chatId);
            db.prepare('DELETE FROM work_projects WHERE id = ?').run(chatId);
            // 日志是自己的表（2026-12-12，u252）：以前随 `events.subject` 的级联 / 显式删一起没了，
            // 现在得单独点名 —— 漏掉就是删了房间还留着一串日志。（`events` 表本身已在迁移 101 删掉，
            // 这里不再有它的清理行。）
            db.prepare(`DELETE FROM work_journal WHERE ${journalBotColumn()} = ?`).run(chatId);
            // bot 上下文（2026-12-12，u256）：按这个房自己的 bot id 清（#11 起 bot id ≠ 房 id）
            for (const botRow of botRows) {
                db.prepare('DELETE FROM agent_session_messages WHERE bot_id = ?').run(botRow.id);
                db.prepare('DELETE FROM agent_session_state WHERE bot_id = ?').run(botRow.id);
            }
            // 2026-12-17（#1025 review）：产物表同样靠点名删 —— 漏了会留孤儿（无 FK）
            db.prepare('DELETE FROM work_artifacts WHERE chat_id = ?').run(chatId);
            db.prepare('DELETE FROM chat_drafts WHERE owner_id = ?').run(chatId);
            // workitem 不是实体（没有外键可跟），删房间时**得自己清**：否则整张分解图留在库里当孤儿，
            // 而它没有任何其他入口能被发现（侧栏看不见、任务没了、RPC 也不会再查它）。
            // 发号游标一起清 —— 「号不回收」说的是同一个任务内，任务本身没了就没有「同任务内」了
            db.prepare('DELETE FROM work_items WHERE work_id = ?').run(chatId);
            db.prepare('DELETE FROM work_counters WHERE scope = ?').run(`workitem:${chatId}`);
            // 号游标（`workitemnum:<work>`）同样要清：房间都没了，号留着只会在重建同名任务时接着往上跳
            db.prepare('DELETE FROM work_counters WHERE scope = ?').run(`workitemnum:${chatId}`);
            // worker 租约（批 11 / u42）：work 没了租约行与续期游标一起清（否则 orphan 且会挡住重名）；
            // worker 的 Session 房（聊天条目 / bot / 会话快照）也一起点名清（它们没有自己的 task 行，没别处能发现）
            const workerLeasesOf = db
                .prepare('SELECT worker_bot_id, session_id FROM work_worker_leases WHERE work_id = ?')
                .all(chatId) as Array<{ worker_bot_id: string; session_id: string }>;
            for (const leaseRow of workerLeasesOf) {
                db.prepare('DELETE FROM chat_entries WHERE chat_id = ?').run(leaseRow.session_id);
                db.prepare('DELETE FROM agent_bots WHERE id = ?').run(leaseRow.worker_bot_id);
                db.prepare('DELETE FROM agent_session_messages WHERE bot_id = ?').run(leaseRow.worker_bot_id);
                db.prepare('DELETE FROM agent_session_state WHERE bot_id = ?').run(leaseRow.worker_bot_id);
            }
            // 委派（C1 薄叠加）：挂在租约上 —— 租约删了委派行 / 事件一起清（否则孤儿，且 JOIN 查不到）
            const delegationsOfWork = db
                .prepare(
                    'SELECT d.id FROM work_delegations d JOIN work_worker_leases l ON l.id = d.lease_id ' +
                        'WHERE l.work_id = ?',
                )
                .all(chatId) as Array<{ id: string }>;
            for (const delegationRow of delegationsOfWork) {
                db.prepare('DELETE FROM work_delegation_events WHERE delegation_id = ?').run(delegationRow.id);
                db.prepare('DELETE FROM work_delegations WHERE id = ?').run(delegationRow.id);
            }
            db.prepare('DELETE FROM work_worker_leases WHERE work_id = ?').run(chatId);
            db.prepare('DELETE FROM work_counters WHERE scope LIKE ?').run(`lease:${chatId}:%`);
            // 对话框草稿（synthetic scope，见 docs/drafts-design.md）挂在房间后面：
            // `dlg:<用途>:<chatId>`。删房间时一起清，不等 TTL
            db.prepare("DELETE FROM chat_drafts WHERE owner_id LIKE ? ESCAPE '\\'").run(`dlg:%:${likeEscape(chatId)}`);
            // 产物目录不删，挪进 _trash（截图 / 日志是排查材料，删任务通常只是不想再看到它）
            if (dataRoot !== undefined && work !== undefined) mirror(() => trashTaskDir(dataRoot, work));
            // 外置的工具输出正文**真删**（不是挪 _trash）：它是可重建的中间产物，
            // 而且按房间分目录，房间没了它就再没有入口能发现（账本 read-path 的验收之一）。
            // 不用 mirror 包：removeChatOutputs 自己吞掉所有失败（删不掉不让删房间失败）
            if (dataRoot !== undefined) removeChatOutputs(dataRoot, chatId);
        },
        entityOf(id: string): EntityRecord | undefined {
            return readEntity(id);
        },
        listWorks(): WorkRecord[] {
            return workStore.listWorks();
        },
        workOf(id: string): WorkRecord | undefined {
            return readWork(id);
        },
        saveWork(work: WorkInput): WorkRecord {
            return writeWork(work);
        },
        taskDirOf(id: string): string | undefined {
            if (dataRoot === undefined) return undefined;
            const work = readWork(id);
            return work === undefined ? undefined : taskDirAt(dataRoot, work);
        },
        listProjects(): ProjectRecord[] {
            return workStore.listProjects();
        },
        projectOf(id: string): ProjectRecord | undefined {
            return workStore.readProject(id);
        },
        saveProject(project: ProjectInput): ProjectRecord {
            return writeProject(project);
        },
        insertDelegation(input: DelegationInsertInput): { row: DelegationRecord; created: boolean } {
            const at = input.createdAt ?? Date.now();
            return transaction(() => {
                const lease = db
                    .prepare('SELECT id, fencing_token FROM work_worker_leases WHERE id = ?')
                    .get(input.leaseId) as { id: string; fencing_token: number } | undefined;
                if (lease === undefined) {
                    throw new Error(`委派挂的租约不存在：${input.leaseId}`, {
                        cause: { code: 'delegation/lease-not-found' },
                    });
                }
                // 幂等键 (lease_id, request_id)；attempt 缺省 = 该 Work 租约的 fencing token（执行尝试号）
                const attempt = input.attempt ?? Number(lease.fencing_token);
                const result = db
                    .prepare(
                        'INSERT OR IGNORE INTO work_delegations ' +
                            '(id, lease_id, parent_workitem_id, request_id, revision, attempt, review_state, created_at, updated_at) ' +
                            "VALUES (?,?,?,?,1,?,'not_requested',?,?)",
                    )
                    .run(input.id, input.leaseId, input.parentWorkItemId ?? null, input.requestId, attempt, at, at);
                if (Number(result.changes) === 0) {
                    const existing = db
                        .prepare('SELECT id FROM work_delegations WHERE lease_id = ? AND request_id = ?')
                        .get(input.leaseId, input.requestId) as { id: string } | undefined;
                    if (existing === undefined) throw new Error(`委派记录已存在但查不到：${input.id}`);
                    const row = delegationOfDb(existing.id);
                    if (row === undefined) throw new Error(`委派记录已存在但查不到：${existing.id}`);
                    return { row, created: false };
                }
                const inserted = delegationOfDb(input.id);
                if (inserted === undefined) throw new Error(`委派记录刚写入却查不到：${input.id}`);
                return { row: inserted, created: true };
            });
        },
        delegationOf(id: string): DelegationRecord | undefined {
            return delegationOfDb(id);
        },
        delegationByRequest(parentWorkId: string, requestId: string): DelegationRecord | undefined {
            const row = db
                .prepare(
                    `${DELEGATION_SELECT} WHERE l.work_id = ? AND d.request_id = ? ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1`,
                )
                .get(parentWorkId, requestId) as Record<string, unknown> | undefined;
            return row === undefined ? undefined : delegationRowOf(row);
        },
        listDelegations(filter?: DelegationFilter): DelegationRecord[] {
            const where: string[] = [];
            const args: Array<string> = [];
            if (filter?.parentWorkId !== undefined) {
                where.push('l.work_id = ?');
                args.push(filter.parentWorkId);
            }
            if (filter?.childWorkId !== undefined) {
                where.push('l.session_id = ?');
                args.push(filter.childWorkId);
            }
            if (filter?.leaseId !== undefined) {
                where.push('d.lease_id = ?');
                args.push(filter.leaseId);
            }
            if (filter?.reviewState !== undefined) {
                where.push('d.review_state = ?');
                args.push(filter.reviewState);
            }
            const sql =
                DELEGATION_SELECT +
                (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
                ' ORDER BY d.created_at ASC, d.rowid ASC';
            const rows = db.prepare(sql).all(...args) as Record<string, unknown>[];
            return rows.map(delegationRowOf);
        },
        appendDelegationEvent(input: DelegationEventInput): { row: DelegationEventRecord; created: boolean } {
            const data = input.data === undefined || input.data === null ? null : JSON.stringify(input.data);
            return transaction(() => {
                const result = db
                    .prepare(
                        'INSERT OR IGNORE INTO work_delegation_events ' +
                            '(event_id, delegation_id, parent_work_id, kind, reply_to, artifact_version, attempt, at, data) ' +
                            'VALUES (?,?,?,?,?,?,?,?,?)',
                    )
                    .run(
                        input.eventId,
                        input.delegationId,
                        input.parentWorkId,
                        input.kind,
                        input.replyTo ?? null,
                        input.artifactVersion ?? null,
                        input.attempt,
                        input.at,
                        data,
                    );
                if (Number(result.changes) === 0) {
                    const existing = db
                        .prepare('SELECT * FROM work_delegation_events WHERE event_id = ?')
                        .get(input.eventId) as Record<string, unknown> | undefined;
                    if (existing === undefined) throw new Error(`回执已存在但查不到：${input.eventId}`);
                    return { row: delegationEventRowOf(existing), created: false };
                }
                // 评审态与事件同事务落库（events 是审计历史，review_state 是当前投影）
                if (input.reviewState !== undefined) {
                    db.prepare(
                        'UPDATE work_delegations SET review_state = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
                    ).run(input.reviewState, input.at, input.delegationId);
                }
                const inserted = db
                    .prepare('SELECT * FROM work_delegation_events WHERE event_id = ?')
                    .get(input.eventId) as Record<string, unknown> | undefined;
                if (inserted === undefined) throw new Error(`回执刚写入却查不到：${input.eventId}`);
                return { row: delegationEventRowOf(inserted), created: true };
            });
        },
        listDelegationEvents(filter?: DelegationEventFilter): DelegationEventRecord[] {
            const where: string[] = [];
            const args: Array<string | number> = [];
            if (filter?.parentWorkId !== undefined) {
                where.push('parent_work_id = ?');
                args.push(filter.parentWorkId);
            }
            if (filter?.delegationId !== undefined) {
                where.push('delegation_id = ?');
                args.push(filter.delegationId);
            }
            if (filter?.sinceSeq !== undefined) {
                where.push('seq > ?');
                args.push(filter.sinceSeq);
            }
            const sql =
                'SELECT * FROM work_delegation_events' +
                (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
                ' ORDER BY seq ASC' +
                (filter?.limit !== undefined ? ` LIMIT ${String(Math.max(0, Math.floor(filter.limit)))}` : '');
            const rows = db.prepare(sql).all(...args) as Record<string, unknown>[];
            return rows.map(delegationEventRowOf);
        },
        listWorkItems(workId: string): WorkItemRecord[] {
            return workItemStore.listWorkItems(workId);
        },
        workItemOf(workId: string, workItemId: string): WorkItemRecord | undefined {
            return readWorkItem(workId, workItemId);
        },
        saveWorkItem(input: WorkItemInput): WorkItemRecord {
            return writeWorkItem(input);
        },
        removeWorkItem(workId: string, workItemId: string): boolean {
            return dropWorkItem(workId, workItemId);
        },
        workerLeaseOf(leaseId: string): WorkerLeaseRecord | undefined {
            return workerLeaseStore.of(leaseId);
        },
        workerLeaseBySession(sessionId: string): WorkerLeaseRecord | undefined {
            return workerLeaseStore.ofSession(sessionId);
        },
        workerChatOf(sessionId: string): Chat | undefined {
            const row = db
                .prepare(
                    'SELECT * FROM work_worker_leases WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
                )
                .get(sessionId) as Record<string, unknown> | undefined;
            if (row === undefined) return undefined;
            const workId = String(row['work_id']);
            // u78：租约是 Work 级（没有 workitem_id）—— worker 会话标题用 Work 标题
            const work = readWork(workId);
            const project = work === undefined ? undefined : workStore.readProject(work.projectId);
            const workTitle = (work?.title ?? '').trim();
            const title = workTitle === '' ? 'worker' : workTitle;
            const dir = work?.dir ?? project?.dir ?? null;
            return {
                id: sessionId,
                type: 'worker',
                data: {
                    title,
                    ...(dir === null || dir === '' ? {} : { dir }),
                    ...(work === undefined ? {} : { projectId: work.projectId }),
                    workId,
                    leaseId: String(row['id']),
                },
                botId: String(row['worker_bot_id']),
            };
        },
        acquireWorkerLease(input: WorkerLeaseAcquireInput): WorkerLeaseRecord {
            return workerLeaseStore.acquire(input);
        },
        heartbeatWorkerLease(input: { leaseId: string; token: number; callerBotId?: string }): WorkerLeaseRecord {
            return workerLeaseStore.heartbeat(input);
        },
        releaseWorkerLease(input: { leaseId: string; token?: number; callerBotId?: string }): WorkerLeaseRecord {
            return workerLeaseStore.release(input);
        },
        revokeWorkerLease(input: { leaseId: string; reason?: string; callerBotId?: string }): WorkerLeaseRecord {
            return workerLeaseStore.revoke(input);
        },
        listWorkerLeases(filter?: WorkerLeaseListFilter): WorkerLeaseRecord[] {
            return workerLeaseStore.list(filter);
        },
        reclaimExpiredWorkerLeases(input?: { workId?: string }): { expired: number; leases: WorkerLeaseRecord[] } {
            return workerLeaseStore.reclaimExpired(input);
        },
        writeWorkerOutput(input: {
            workId: string;
            workitemId: string;
            workerBotId: string;
            fencingToken: number;
            deliverable?: string;
            receipt?: string;
        }): WorkerLeaseWriteResult {
            return workerLeaseStore.write(input);
        },
        acceptWorkItem(workId: string, workItemId: string): WorkItemRecord {
            return acceptWorkItem(workId, workItemId);
        },
        rejectWorkItem(workId: string, workItemId: string): WorkItemRecord {
            return rejectWorkItem(workId, workItemId);
        },
        acceptDoneWorkItems(workId: string): string[] {
            return acceptDoneWorkItems(workId);
        },
        appendFlowEvent(event: FlowEventRecord): void {
            workStore.appendFlowEvent(event);
        },
        listFlowEvents(workId: string): FlowEventRecord[] {
            return workStore.listFlowEvents(workId);
        },
        lastActivityAtByWork(workIds: readonly string[]): Record<string, number> {
            return lastActivityAtByWork(workIds);
        },
        workActivityAt(workId: string): number | undefined {
            return lastActivityAtByWork([workId])[workId];
        },
        priorityByWork(workIds: readonly string[]): Record<string, WorkItemPriority> {
            return priorityByWork(workIds);
        },
        moveWorkFlow(
            workId: string,
            action: FlowMove,
            opts: { target?: string; reason?: string; by?: 'human' | 'bot' | 'system' },
            ctx: { catalog: FlowCatalog | null | undefined },
        ): { work: WorkRecord; flowCurrent: string | null } {
            return workStore.moveWorkFlow(workId, action, opts, ctx);
        },
        /*
         * 生命周期状态在 **bot 行**上（2026-12-10，u239：`room_status` 退役）。
         *
         * 「这一摊停没停」本来就是 bot 的事：领域就是 bot，房间状态与 bot 状态是同一个人。
         * 读接口沿用旧名（调用方只有 `BotRuntime.recover`），语义从「房间状态」变成「这个 bot 的状态」。
         * 没有 bot 行（还没建）⇒ active：没起过的东西谈不上停。
         */
        chatStatusOf(chatId: string): ChatStatus {
            const row = db.prepare('SELECT state FROM agent_bots WHERE domain_id = ?').get(chatId) as
                | { state?: string }
                | undefined;
            const value = row?.state;
            return value === 'paused' || value === 'stopped' ? value : 'active';
        },
        setChatStatus(chatId: string, status: ChatStatus): void {
            // 只改已存在的 bot 行：没起过的房间没有状态可存（调用方自己该先 ensureBot）
            db.prepare('UPDATE agent_bots SET state = ? WHERE domain_id = ?').run(status, chatId);
        },
        saveChat(chat: Chat): void {
            if (chat.type === 'project') {
                const project = chatToProject(chat);
                let dir = project.dir?.trim() ?? '';
                const botRow = db
                    .prepare("SELECT root_dir FROM agent_bots WHERE domain_id = ? AND type = 'project'")
                    .get(project.id) as { root_dir?: string | null } | undefined;
                if (botRow !== undefined && dir === '') {
                    /*
                     * project bot 必须绑定目录（迁移 156）：调用方没带 dir（部分更新 / 夹具）时沿用已有目录，
                     * 不能把绑定抹掉；两者都空才是真的没目录 → 报错。
                     */
                    const existing = db.prepare('SELECT dir FROM work_projects WHERE id = ?').get(project.id) as
                        | { dir?: string | null }
                        | undefined;
                    const fallback = (existing?.dir?.trim() ?? '') || (botRow.root_dir?.trim() ?? '');
                    if (fallback === '') {
                        throw new Error(`project bot 必须绑定目录：不能清空项目 ${project.id} 的 dir`, {
                            cause: { code: 'bot/project-root-dir-required' },
                        });
                    }
                    dir = fallback;
                }
                writeProject({ ...project, dir: dir === '' ? null : dir });
                // 项目改目录 → 同步 project bot 的 root_dir（迁移 156 前 entity_ref 的同一份事实）
                if (botRow !== undefined && (botRow.root_dir ?? null) !== dir) {
                    db.prepare("UPDATE agent_bots SET root_dir = ? WHERE domain_id = ? AND type = 'project'").run(
                        dir,
                        project.id,
                    );
                }
                return;
            }
            if (chat.type === 'task') {
                // 2026-12-13 合并 main（第二次）：main 那段是「聚焦指针续着走」的修补，而本分支已把单条焦点
                // 退役（u6：工作范围就是当前批），`works.focus_workitem` 连同这个修补一起没了 —— 取本分支。
                writeWork(chatToWork(chat));
                return;
            }
            throw new Error(
                `Chat 只承载 project / task；${chat.type} 是实体类型，payload 应放插件自己的存储（见 ~/.diy/docs-archive/plans/2026-11-21-identity.md）`,
            );
        },
        listChats(): Chat[] {
            const chatBots = readChatBotIds();
            // project bot 审批挡覆盖（一次查全，避免每项目一次点查）
            const approvalByProject = new Map<string, ApprovalMode>();
            {
                const rows = db
                    .prepare(
                        "SELECT domain_id, approval_mode FROM agent_bots WHERE type = 'project' AND deleted_at IS NULL AND approval_mode IS NOT NULL",
                    )
                    .all() as Array<{ domain_id?: unknown; approval_mode?: unknown }>;
                for (const row of rows) {
                    if (
                        typeof row.domain_id === 'string' &&
                        (row.approval_mode === 'auto' || row.approval_mode === 'human')
                    ) {
                        approvalByProject.set(row.domain_id, row.approval_mode);
                    }
                }
            }
            const out: Array<{ createdAt: number; chat: Chat }> = [];
            const known = new Set<string>();
            for (const project of workStore.listProjects()) {
                known.add(project.id);
                out.push({
                    createdAt: project.createdAt,
                    chat: projectToChat(
                        project,
                        chatBots[project.id] ?? project.id,
                        approvalByProject.get(project.id) ?? null,
                    ),
                });
            }
            // 批 11 / u43：**不再派生 task 房**。Work（work_works）没有自己的 bot / 聊天房，
            // 工作对话统一到 dir bot 房（project 房）；旧 task 房消息保留只读（chat_entries 按 workId 查）。
            // 内置「页面助手」房间（批 12 / u24）：没有域表，存在性由 agent_bots 行（type = assistant）
            // 与 entries 构成。只收这一类内置房；阶段 / 插件 bot 不是房间，不能混进来。
            const builtinRows = db
                .prepare(
                    "SELECT id, domain_id, type FROM agent_bots WHERE type = 'assistant' AND domain_id IS NOT NULL AND deleted_at IS NULL",
                )
                .all() as Array<Record<string, unknown>>;
            for (const row of builtinRows) {
                const id = String(row['domain_id']);
                if (known.has(id)) continue;
                out.push({
                    createdAt: 0,
                    chat: { id, type: String(row['type']), data: {}, botId: String(row['id']) },
                });
            }
            return out.sort((a, b) => a.createdAt - b.createdAt).map((entry) => entry.chat);
        },
        setDelivery(delivery: DeliveryInput): Delivery {
            const updatedAt = Date.now();
            /*
             * 双写（2026-12-10，u234 第 1 步）：表照旧是唯一真源，**同时**把这次状态转换
             * 记成一条事件 —— 为「投递不再落表」先把档案攒齐。
             *
             * 为什么不能直接「消息进 events 就算送达」（storage-convergence 文档的原设想）：
             * 实测生产库 3255 行投递里只有 **1037 行**的 `bot_id` 出现在同房那条消息的
             * `item.target.recipients` 里 —— `target` 记的是「产生那一刻的接收意图」，
             * 不是「实际投给了谁、到没到」。而 `deliveries` 还另有三样 target 里没有的事实：
             * `mode`（human / system）、`turn` / `turn_id`（被哪一轮收下）、`text`（原文）。
             * 直接丢掉等于把「这条消息到底喂进了哪一轮」抹掉。
             */
            // 可靠引用：消息行在 chat_entries 里的 seq（item.id 可能重复；找不到就留旧行为 null）
            const entryRow = db
                .prepare('SELECT seq FROM chat_entries WHERE chat_id = ? AND item_id = ? ORDER BY seq DESC LIMIT 1')
                .get(delivery.chatId, delivery.messageId) as { seq?: number } | undefined;
            const entrySeq = entryRow?.seq === undefined ? null : Number(entryRow.seq);
            // `note` 列已由迁移 021 删掉：状态自己说结局（delivered / failed / cancelled）。
            // `text=COALESCE(?, text)`：后续状态推进（claim / complete）不传正文，不能把已存的
            // 正文冲成 NULL —— 那等于随机丢一句话的原文。
            db.prepare(
                'INSERT INTO chat_deliveries (chat_id, message_id, bot_id, state, text, updated_at, mode, turn, turn_id, entry_seq) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_id, message_id, bot_id) DO UPDATE SET ' +
                    'state=?, text=COALESCE(?, text), updated_at=?, mode=COALESCE(?, mode), ' +
                    'turn=COALESCE(?, turn), turn_id=COALESCE(?, turn_id), ' +
                    'entry_seq=COALESCE(excluded.entry_seq, chat_deliveries.entry_seq)',
            ).run(
                delivery.chatId,
                delivery.messageId,
                delivery.botId,
                delivery.state,
                delivery.text ?? null,
                updatedAt,
                delivery.mode ?? null,
                delivery.turn ?? null,
                delivery.turnId ?? null,
                entrySeq,
                delivery.state,
                delivery.text ?? null,
                updatedAt,
                delivery.mode ?? null,
                delivery.turn ?? null,
                delivery.turnId ?? null,
            );
            /*
             * 投递终态不再落事件（2026-12-12，u254）：`deliveries.state` 就是真源，
             * 侧栏的「未送达」也读它 —— 事件那份既没人读，又要在每次状态推进时判
             * `readEntity`，是纯负担。历史上的 `delivery.delivered/queued/working`（3594 条）
             * 更早就不写了（2026-12-10 用户裁：中间态是投递自己的账）。
             */
            return { ...delivery, updatedAt };
        },
        listDeliveries(chatId: string): Delivery[] {
            const rows = db
                .prepare('SELECT * FROM chat_deliveries WHERE chat_id = ? ORDER BY updated_at ASC')
                .all(chatId) as Record<string, unknown>[];
            return rows.map((row) => ({
                chatId: String(row['chat_id']),
                messageId: String(row['message_id']),
                botId: String(row['bot_id']),
                state: row['state'] as Delivery['state'],
                updatedAt: Number(row['updated_at']),
            }));
        },
        pendingByChat(): Record<string, number> {
            /*
             * 未完成的两种都算（`pending` 还没轮到、`working` 是「上次跑时正在处理」——
             * 进程重启后它是孤儿，`recover()` 要把它重投一遍）—— 与 `pendingDeliveries`
             * 的判据必须一致，否则「清单说有活」与「recover 实际重投」会对不上。
             */
            const rows = db
                .prepare(
                    "SELECT chat_id, COUNT(*) AS n FROM chat_deliveries WHERE state IN ('pending','working') GROUP BY chat_id",
                )
                .all() as Array<Record<string, unknown>>;
            const out: Record<string, number> = {};
            for (const row of rows) {
                const n = Number(row['n']);
                if (Number.isFinite(n) && n > 0) out[String(row['chat_id'])] = n;
            }
            return out;
        },
        interruptedByChat(bootAt: number): Record<string, number> {
            /*
             * 一条 SQL 说完「上次因重启断掉」：
             *   · `pending` —— 排上队，但本进程起来后没再动过（`updated_at` 早于启动时刻）；
             *   · `working` —— 已取走开始跑，轮还没收尾（`turns.ended_at IS NULL`），
             *     且轮开始于本进程之前（`started_at < bootAt`）。
             *
             * 为什么必须 `EXISTS turns` 而不是 `LEFT JOIN … ended_at IS NULL`（2026-12-13 实测）：
             * `turns` 是 2026-12-11 才建的，**那之前的轮根本没有行** —— 生产库里 9 条、
             * lab 库里 1 条早就死掉的 `working` 投递 join 不上任何轮。`LEFT JOIN` 的空值会被
             * 当成「没收尾」，于是清单里全是历史错误会话（用户报的正是这个现象）；
             * `EXISTS` 要求「真的有一轮没收尾」，历史行一律不出现。
             *
             * 轮已收尾但投递没来得及标 delivered（H4：崩在 journal.commit 与标 delivered
             * 之间）⇒ `ended_at IS NOT NULL` ⇒ 自然排除，不再需要调用方读 journal 兜底。
             *
             * 已软删的 bot（`agent_bots.deleted_at IS NOT NULL`）不算「待恢复」（2026-12-29 用户报）：
             * 迁移 150-task-bot-convergence 把老 task bot 软删了（只读历史），但被打断的 working
             * 投递 + 未收尾轮还留着 —— 不排除就会在每次重启的恢复清单里反复冒出「静了 N 小时」的
             * 僵尸房间（连标题都退化成裸 chat id，因为 listChats 已不派生 task 房）。
             * 用 NOT EXISTS 而不是 JOIN：找不到 bot 行的老数据仍按原口径算数，只排除**明确软删**的。
             */
            const rows = db
                .prepare(
                    `SELECT d.chat_id AS chat_id, COUNT(*) AS n FROM chat_deliveries d
                     WHERE ((d.state = 'pending' AND d.updated_at < ?)
                        OR (d.state = 'working' AND EXISTS (
                              SELECT 1 FROM agent_turns t
                              WHERE t.chat_id = d.chat_id AND t.bot_id = d.bot_id AND t.turn_id = d.turn_id
                                AND t.ended_at IS NULL AND t.started_at < ?)))
                       AND NOT EXISTS (
                           SELECT 1 FROM agent_bots b WHERE b.id = d.bot_id AND b.deleted_at IS NOT NULL)
                     GROUP BY d.chat_id`,
                )
                .all(bootAt, bootAt) as Array<Record<string, unknown>>;
            const out: Record<string, number> = {};
            for (const row of rows) {
                const n = Number(row['n']);
                if (Number.isFinite(n) && n > 0) out[String(row['chat_id'])] = n;
            }
            return out;
        },
        pendingDeliveries(chatId: string): Array<DeliveryInput & { messageId: string }> {
            const rows = db
                .prepare(
                    // 未完成的两种都算：`pending` 还没轮到，`working` 是「上次跑时正在处理」——
                    // 进程重启后它是孤儿，`recover()` 要把它重投一遍。
                    "SELECT * FROM chat_deliveries WHERE chat_id = ? AND state IN ('pending','working') ORDER BY updated_at ASC",
                )
                .all(chatId) as Array<Record<string, unknown>>;
            return rows.map((row) => ({
                chatId: String(row['chat_id']),
                messageId: String(row['message_id']),
                botId: String(row['bot_id']),
                state: row['state'] as Delivery['state'],
                ...(row['text'] === null ? {} : { text: String(row['text']) }),
                ...(row['mode'] === null ? {} : { mode: row['mode'] as MessageKind }),
                ...(row['turn'] === null ? {} : { turn: Number(row['turn']) }),
                ...(row['turn_id'] === null ? {} : { turnId: String(row['turn_id']) }),
            }));
        },
        pruneDeliveries(options: { clearTextBefore: number; dropBefore: number }): {
            cleared: number;
            dropped: number;
        } {
            // 只动终态：`pending` / `working` 还没投到，删了就是丢消息（那是不可恢复的）。
            const terminal = "state IN ('delivered', 'failed', 'cancelled')";
            const cleared = db
                .prepare(
                    `UPDATE chat_deliveries SET text = NULL WHERE ${terminal} AND text IS NOT NULL AND updated_at < ?`,
                )
                .run(options.clearTextBefore).changes;
            const dropped = db
                .prepare(`DELETE FROM chat_deliveries WHERE ${terminal} AND updated_at < ?`)
                .run(options.dropBefore).changes;
            return { cleared: Number(cleared), dropped: Number(dropped) };
        },
        textOf(chatId: string, messageId: string): string | undefined {
            // **按 id 精确查**（2026-11-28 修）：原来是「取该房间最近 200 条再线性找」——
            // 那条 pending 投递对应的消息一旦被挤出这 200 条，恢复时就判「取不到正文」，
            // 把一条好消息记成发送失败（正文其实还在库里）。恢复是启动期一次性动作，
            // 按 id 查慢一点无所谓；错误地判失败才是真代价。
            const row = db
                .prepare('SELECT item FROM chat_entries WHERE chat_id = ? AND item_id = ? LIMIT 1')
                .all(chatId, messageId) as Array<Record<string, unknown>>;
            for (const rowItem of row) {
                const item = JSON.parse(String(rowItem['item'])) as Item;
                if (item.id === messageId && item.type === 'chat') return item.data.text;
            }
            return undefined;
        },
        itemOf(chatId: string, itemId: string): Item | undefined {
            const row = db
                .prepare('SELECT item FROM chat_entries WHERE chat_id = ? AND item_id = ? LIMIT 1')
                .get(chatId, itemId) as Record<string, unknown> | undefined;
            if (row === undefined) return undefined;
            try {
                const item = JSON.parse(String(row['item'])) as Item;
                return item.id === itemId ? item : undefined;
            } catch {
                return undefined;
            }
        },
        sessionJournal(botId: string): SessionLog {
            /*
             * **只读写表**（2026-12-12，u258）：会话文件已不再是运行时的一部分。
             *
             * 仍然按 bot 缓存一个对象：表实现本身无状态，但「同一 bot 拿到同一个句柄」
             * 是调用方一直以来的前提（`db.test` 直接断言过），缓存一下最省心。
             */
            let journal = tableJournals.get(botId);
            if (journal === undefined) {
                journal = createTableSessionJournal(db, botId, { resolveAccountId: modelAccountIdOf });
                tableJournals.set(botId, journal);
            }
            return journal;
        },
        openTurn(chatId: string, record: OpenTurn): void {
            /*
             * 旧 `turn_open` 的主键是 (entity, bot) —— 同一个 bot 新开一轮会**覆盖**上一行。
             * 现在同一张表里既有开的也有收尾过的，覆盖改成「先删掉这个 bot 还开着的旧行」
             * （语义不变：没收尾的旧轮本来就没有结算，不留下假行）。
             */
            db.prepare('DELETE FROM agent_turns WHERE chat_id = ? AND bot_id = ? AND ended_at IS NULL').run(
                chatId,
                record.botId,
            );
            db.prepare(
                'INSERT INTO agent_turns (chat_id, bot_id, turn, turn_id, started_at) VALUES (?,?,?,?,?) ' +
                    'ON CONFLICT(chat_id, turn_id, bot_id) DO UPDATE SET ' +
                    'turn=excluded.turn, started_at=COALESCE(agent_turns.started_at, excluded.started_at)',
            ).run(chatId, record.botId, record.turn, record.turnId, record.at);
        },
        closeTurn(chatId: string, botId: string): void {
            // 收尾**不删行**（那行就是结算行）：只把「开着」这个标记收掉 → 见 saveSettlement
            db.prepare('DELETE FROM agent_turns WHERE chat_id = ? AND bot_id = ? AND ended_at IS NULL').run(
                chatId,
                botId,
            );
        },
        openTurns(chatId: string): OpenTurn[] {
            const rows = db
                .prepare(
                    'SELECT bot_id, turn, turn_id, started_at AS at FROM agent_turns ' +
                        'WHERE chat_id = ? AND ended_at IS NULL ORDER BY started_at ASC',
                )
                .all(chatId) as Array<Record<string, unknown>>;
            return rows.map((row) => ({
                botId: String(row['bot_id']),
                turn: Number(row['turn']),
                turnId: String(row['turn_id']),
                at: Number(row['at']),
            }));
        },
        saveSettlement(chatId: string, fact: TurnSettlementRow): void {
            // UPSERT：同一轮被收尾两次（续跑后又收一次）不报错，后一次覆盖前一次
            // 双写（B1）：model_key 是展示快照，account_id 是稳定身份（同一条 UPSERT 落）
            db.prepare(
                'INSERT INTO agent_turns (chat_id, turn_id, bot_id, turn, started_at, ended_at, usage, cost, pricing, tool_calls, retries, reason, model_key, account_id) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
                    'ON CONFLICT(chat_id, turn_id, bot_id) DO UPDATE SET ' +
                    'started_at=excluded.started_at, ended_at=excluded.ended_at, usage=excluded.usage, ' +
                    'cost=excluded.cost, pricing=excluded.pricing, tool_calls=excluded.tool_calls, ' +
                    // 续跑收尾时没带 retries（老调用方）不能把已知值抹掉 —— 与 model_key 同一个理由
                    'retries=COALESCE(excluded.retries, agent_turns.retries), reason=excluded.reason, ' +
                    // 被收尾两次时，后一次没带 modelKey（老调用方）不能把已知值抹掉（account_id 同理）
                    'model_key=COALESCE(excluded.model_key, agent_turns.model_key), ' +
                    'account_id=COALESCE(excluded.account_id, agent_turns.account_id)',
            ).run(
                chatId,
                fact.turnId,
                fact.botId,
                fact.turn,
                fact.startedAt ?? null,
                fact.endedAt,
                fact.usage === undefined ? null : JSON.stringify(fact.usage),
                fact.cost ?? null,
                fact.pricing === undefined ? null : JSON.stringify(fact.pricing),
                fact.toolCalls ?? null,
                fact.retries === undefined ? null : JSON.stringify(fact.retries),
                fact.reason === undefined ? null : JSON.stringify(fact.reason),
                fact.modelKey ?? null,
                fact.modelKey === undefined ? null : modelAccountIdOf(fact.modelKey),
            );
        },
        turnSettlements(chatId: string): TurnSettlementRow[] {
            const rows = db
                .prepare(
                    'SELECT bot_id, turn_id, turn, started_at, ended_at, usage, cost, pricing, tool_calls, reason, model_key, retries FROM agent_turns WHERE chat_id = ? AND ended_at IS NOT NULL ORDER BY turn ASC',
                )
                .all(chatId) as Array<Record<string, unknown>>;
            return rows.map((row) => ({
                botId: String(row['bot_id']),
                turnId: String(row['turn_id']),
                turn: Number(row['turn']),
                ...(row['started_at'] === null ? {} : { startedAt: Number(row['started_at']) }),
                endedAt: Number(row['ended_at']),
                ...(row['usage'] === null ? {} : { usage: JSON.parse(String(row['usage'])) as TokenUsage }),
                ...(row['model_key'] === null ? {} : { modelKey: String(row['model_key']) }),
                ...(row['cost'] === null ? {} : { cost: Number(row['cost']) }),
                ...(row['pricing'] === null ? {} : { pricing: JSON.parse(String(row['pricing'])) as unknown }),
                ...(row['tool_calls'] === null ? {} : { toolCalls: Number(row['tool_calls']) }),
                ...(row['retries'] === null ? {} : { retries: JSON.parse(String(row['retries'])) as unknown }),
                ...(row['reason'] === null ? {} : { reason: JSON.parse(String(row['reason'])) as unknown }),
            }));
        },
        deleteInterruptedFacts(chatId: string, turnId: string, botId: string): number {
            const result = db
                .prepare(
                    'DELETE FROM chat_entries WHERE chat_id = ? ' +
                        "AND json_extract(item, '$.data.kind') = 'interrupted' " +
                        'AND turn_id = ? ' +
                        "AND json_extract(item, '$.data.botId') = ?",
                )
                .run(chatId, turnId, botId);
            return Number(result.changes);
        },
        chatEntries(chatId: string): TimelineEntry[] {
            /*
             * 只解析**可能成为条目**的那些行（2026-12-11，u248）。
             *
             * 以前是 `entriesFromItems(this.itemsOf(chatId, 0))`：把整房 1.5 万条 item 全
             * `JSON.parse` 一遍，而 `entriesFromItems` 只认 `type: 'chat'` —— 工具条目在生产库里
             * 占 2/3（267MB 里 166MB），等于每次造 actor 都白解析几百 MB。
             *
             * 在 SQL 里先粗筛（`LIKE '%"type":"chat"%'`，走不了索引但有界），再只 parse 命中的行；
             * 命中判断用条目自己的 `type` 字段复核，`LIKE` 只是减少 parse 的量，不承担语义。
             */
            const rows = db
                .prepare(
                    `SELECT seq, item FROM chat_entries
                     WHERE chat_id = ? AND type = 'chat'
                     ORDER BY seq ASC`,
                )
                .all(chatId) as Record<string, unknown>[];
            const items: Item[] = [];
            for (const row of rows) {
                try {
                    const item = JSON.parse(String(row['item'])) as Item;
                    if (item.type !== 'chat') continue;
                    items.push({ ...item, seq: Number(row['seq']) });
                } catch {
                    /* 坏行跳过（与 itemsOf 同一个口径：解析失败不该让派生炸掉） */
                }
            }
            return entriesFromItems(items);
        },
        maxOrderTurnOf(chatId: string): { order: number; turn: number } {
            /*
             * `ensureInit()` 只想要两个**最大值**，却把整房条目读进 JS 再循环取 max
             * （2026-12-11 u248 实测：1.5 万条 / 每次造 actor 一遍）。这里交给 SQL 聚合：
             * 不再把任何条目文本搬到 JS 里（`json_extract` 在库内做，量级是「扫一遍行」而不是
             * 「造 1.5 万个对象」）。
             */
            const row = db
                .prepare(
                    `SELECT MAX(json_extract(item, '$.order')) AS ord, MAX(turn) AS turn
                     FROM chat_entries WHERE chat_id = ?`,
                )
                .get(chatId) as { ord: number | null; turn: number | null } | undefined;
            return { order: Number(row?.ord ?? 0) || 0, turn: Number(row?.turn ?? 0) || 0 };
        },
        itemsOf(chatId: string, afterSeq: number): Item[] {
            const rows = db
                .prepare('SELECT seq, item FROM chat_entries WHERE chat_id = ? AND seq > ? ORDER BY seq ASC')
                .all(chatId, afterSeq) as Record<string, unknown>[];
            return rows.map((row) => ({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) }));
        },
        itemsByIds(ids: readonly string[]): Item[] {
            const wanted = [...new Set(ids.filter((id) => id !== ''))];
            if (wanted.length === 0) return [];
            // 房间不限定：`entity_items` 的 id 是全局唯一的（`u-…`），而来源可能指向别的房间
            // （bot 在 A 房间被叫到、WorkItem落在自己家任务上）。这里只按 id 取，不要多加 `chat_id = ?`
            // 那种「看起来更安全」的条件 —— 它会把跨房间的来源静默变成「不知道」。
            const rows = db
                .prepare(`SELECT seq, item FROM chat_entries WHERE item_id IN (${wanted.map(() => '?').join(',')})`)
                .all(...wanted) as Record<string, unknown>[];
            const items: Item[] = [];
            for (const row of rows) {
                try {
                    items.push({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) });
                } catch {
                    continue; // 坏行不该让整批来源都读不出来（与 lastItemPerBot 同策）
                }
            }
            return items;
        },
        itemsBySeqs(seqs: readonly number[]): Item[] {
            const wanted = [...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq > 0))];
            if (wanted.length === 0) return [];
            const rows = db
                .prepare(`SELECT seq, item FROM chat_entries WHERE seq IN (${wanted.map(() => '?').join(',')})`)
                .all(...wanted) as Record<string, unknown>[];
            const items: Item[] = [];
            for (const row of rows) {
                try {
                    items.push({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) });
                } catch {
                    continue;
                }
            }
            return items;
        },
        lastItemsOf(chatId: string, n: number): Item[] {
            const rows = db
                .prepare('SELECT seq, item FROM chat_entries WHERE chat_id = ? ORDER BY seq DESC LIMIT ?')
                .all(chatId, n) as Record<string, unknown>[];
            // 倒序取完再翻回来：调用方要的是时间线顺序
            return rows
                .map((row) => ({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) }))
                .reverse();
        },
        countItemsOf(chatId: string): number {
            const row = db.prepare('SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ?').get(chatId) as
                | { n: number }
                | undefined;
            return row?.n ?? 0;
        },
        seqOf(chatId: string): number {
            const row = db.prepare('SELECT MAX(seq) AS max FROM chat_entries WHERE chat_id = ?').get(chatId) as
                | { max: number | null }
                | undefined;
            return row?.max ?? 0;
        },
        listDrafts(chatId: string): Draft[] {
            const rows = db
                .prepare('SELECT field, value, updated_at FROM chat_drafts WHERE owner_id = ? ORDER BY updated_at ASC')
                .all(chatId) as Array<Record<string, unknown>>;
            const drafts: Draft[] = [];
            for (const row of rows) {
                let value: unknown;
                try {
                    value = JSON.parse(String(row['value']));
                } catch {
                    continue; // 坏行不该让整个房间的草稿都读不出来
                }
                if (isEmptyDraft(value)) continue;
                drafts.push({ field: String(row['field']), value, updatedAt: Number(row['updated_at']) });
            }
            return drafts;
        },
        putDraft(chatId: string, field: string, value: unknown): Draft | undefined {
            if (isEmptyDraft(value)) {
                db.prepare('DELETE FROM chat_drafts WHERE owner_id = ? AND field = ?').run(chatId, field);
                return undefined;
            }
            const updatedAt = Date.now();
            const serialized = JSON.stringify(value);
            db.prepare(
                'INSERT INTO chat_drafts (owner_id, field, value, updated_at) VALUES (?,?,?,?) ' +
                    'ON CONFLICT(owner_id, field) DO UPDATE SET value=?, updated_at=?',
            ).run(chatId, field, serialized, updatedAt, serialized, updatedAt);
            return { field, value, updatedAt };
        },
        deleteDraft(chatId: string, field: string): void {
            db.prepare('DELETE FROM chat_drafts WHERE owner_id = ? AND field = ?').run(chatId, field);
        },
        lastItemAtByChat(chatIds?: readonly string[]): Record<string, number> {
            // 逐房间 seek（2026-11-28）：`GROUP BY chat_id` 要扫完整条 `(chat_id, at)` 索引，
            // 真库 4 万条时 9ms 起步且随历史线性涨；而每个房间只要最后一条的时刻，
            // `ORDER BY at DESC LIMIT 1` 天然是 items_entity_at 的 seek（40 个房间 0.7ms）。
            stmts.lastAtOfChat ??= db.prepare('SELECT at FROM chat_entries WHERE chat_id = ? ORDER BY at DESC LIMIT 1');
            const out: Record<string, number> = {};
            for (const chatId of chatIdsOf(chatIds)) {
                const row = stmts.lastAtOfChat.get(chatId) as { at: number } | undefined;
                if (row === undefined) continue;
                const at = Number(row.at);
                if (Number.isFinite(at) && at > 0) out[chatId] = at;
            }
            return out;
        },
        maxSeqOf(chatId: string): number | undefined {
            const row = db.prepare('SELECT MAX(seq) AS seq FROM chat_entries WHERE chat_id = ?').get(chatId) as
                | Record<string, unknown>
                | undefined;
            const seq = row === undefined ? NaN : Number(row['seq']);
            return Number.isFinite(seq) && seq > 0 ? seq : undefined;
        },
        markRead(chatId: string, seq?: number): void {
            // 不传 seq = 推到这个房间当前的最后一条（见接口注释）。
            // 不用 `this.maxSeqOf`：store 可能被解构使用（`const { markRead } = store`），
            // 那样 this 就丢了 —— 直接写一段同样的查询，5 行重复换一个不会静的磊。
            let target = seq;
            if (target === undefined) {
                const row = db.prepare('SELECT MAX(seq) AS seq FROM chat_entries WHERE chat_id = ?').get(chatId) as
                    | Record<string, unknown>
                    | undefined;
                const max = row === undefined ? NaN : Number(row['seq']);
                target = Number.isFinite(max) && max > 0 ? max : undefined;
            }
            if (target === undefined) return;
            db.prepare(
                `INSERT INTO chat_read (chat_id, last_read_seq, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(chat_id) DO UPDATE SET
                     last_read_seq = MAX(chat_read.last_read_seq, excluded.last_read_seq),
                     updated_at = excluded.updated_at`,
            ).run(chatId, Math.floor(target), Date.now());
        },
        readSeqOf(chatId: string): number | undefined {
            const row = db.prepare('SELECT last_read_seq FROM chat_read WHERE chat_id = ?').get(chatId) as
                | Record<string, unknown>
                | undefined;
            if (row === undefined) return undefined;
            const seq = Number(row['last_read_seq']);
            return Number.isFinite(seq) ? seq : undefined;
        },
        unreadByChat(): Record<string, number> {
            // **只数 `chat`**：tool / notice / error 都是“过程”，按它们计数会炸成几千
            // （用户 2026-11-26 报的）；`author.role <> 'human'` 排掉我自己刚打的。
            // 没水位记录的房间算 0（历史不算未读，见接口注释）。
            //
            // 逐房间 seek（2026-11-28）：原来的全实例 GROUP BY 要扫全部 chat 行并逐行比对
            // 水位，真库 4 万条时到过 199ms（生产日志）。而侧栏要的只是「每个房间还有几条」，
            // 每个房间 `(chat_id, type='chat', role, seq)` 走 items_chat_role 的 seek，
            // 只扫该房间 chat 行、且只扫水位之后那一小段（40 个房间实测 6.4ms → 0.7ms）。
            stmts.unreadOfChat ??= db.prepare(
                `SELECT COUNT(*) AS n FROM chat_entries
                  WHERE chat_id = ? AND seq > ?
                    AND type = 'chat'
                    AND COALESCE(author_role, '') <> 'human'`,
            );
            const reads = new Map<string, number>();
            for (const row of db.prepare('SELECT chat_id, last_read_seq FROM chat_read').all() as Array<
                Record<string, unknown>
            >) {
                reads.set(String(row['chat_id']), Number(row['last_read_seq']));
            }
            const out: Record<string, number> = {};
            for (const [chatId, water] of reads) {
                const row = stmts.unreadOfChat.get(chatId, water) as { n: number } | undefined;
                const n = row === undefined ? 0 : Number(row.n);
                if (Number.isFinite(n) && n > 0) out[chatId] = n;
            }
            return out;
        },
        queuedByChat(): Record<string, number> {
            /*
             * 一条 GROUP BY 查完（不是逐房间循环）：`deliveries` 只在未完结时才留行
             * （完结的由 `pruneDeliveries` 清），所以这张候选集天然很小 ——
             * 真库实测远小于 `entity_items`，值得直接整表聚合。
             *
             * 只数 `pending`：`working` 是「正在处理」，不是「还在排队」。
             */
            const rows = db
                .prepare("SELECT chat_id, COUNT(*) AS n FROM chat_deliveries WHERE state = 'pending' GROUP BY chat_id")
                .all() as Array<Record<string, unknown>>;
            const out: Record<string, number> = {};
            for (const row of rows) {
                const n = Number(row['n']);
                if (Number.isFinite(n) && n > 0) out[String(row['chat_id'])] = n;
            }
            return out;
        },
        pendingAsksByChat(): Record<string, string[]> {
            /*
             * 每个房间「还在等你回答」的提问题干（侧栏角标 + tooltip）。
             *
             * 2026-12-11（u242）：直接读 `asks` 状态表 —— 「pending」就是 `state = 'pending'`。
             * 以前从 `ask.*` 事件折（u233），而「有没有终态」本该是状态的属性，不必靠事件推。
             *
             * 解析失败不丢这一条（给空串）：数量本身有意义（角标），标题只是锦上添花。
             */
            const rows = db
                .prepare("SELECT chat_id, request FROM chat_asks WHERE state = 'pending' ORDER BY at ASC, ask_id ASC")
                .all() as Array<{ chat_id: string; request: string }>;
            const out: Record<string, string[]> = {};
            for (const row of rows) {
                let title = '';
                try {
                    const parsed = JSON.parse(row.request) as { questions?: Array<{ question?: unknown }> };
                    const first = parsed.questions?.[0]?.question;
                    if (typeof first === 'string') title = first;
                } catch {
                    // 坏行只丢标题，不丢这一条（见上）
                }
                (out[row.chat_id] ??= []).push(title);
            }
            return out;
        },
        lastItemPerBot(chatIds?: readonly string[]): Array<{ chatId: string; item: Item }> {
            // 没有 author 的条目（system 之类）不属于任何 bot，SQL 里就排掉：
            // 让它们自成一组只会给调用方多一份要过滤的垃圾。
            const filter = 'author_id IS NOT NULL';
            const sql =
                'SELECT chat_id, MAX(seq) AS seq, item FROM chat_entries ' +
                (chatIds === undefined
                    ? `WHERE ${filter} `
                    : `WHERE chat_id IN (SELECT value FROM json_each(?)) AND ${filter} `) +
                'GROUP BY chat_id, author_id';
            const rows = (
                chatIds === undefined ? db.prepare(sql).all() : db.prepare(sql).all(JSON.stringify(chatIds))
            ) as Array<Record<string, unknown>>;
            const out: Array<{ chatId: string; item: Item }> = [];
            for (const row of rows) {
                try {
                    const item = JSON.parse(String(row['item'])) as Item;
                    out.push({ chatId: String(row['chat_id']), item: { ...item, seq: Number(row['seq']) } });
                } catch {
                    // 坏行不该让整张表都读不出来（与 itemsOf 同策）
                }
            }
            return out;
        },
        lastFactPerTurn(chatIds?: readonly string[]): Array<{ chatId: string; owner: string; item: Item }> {
            const owner = "COALESCE(json_extract(item, '$.data.botId'), turn_id)";
            const sql =
                `SELECT chat_id, ${owner} AS owner, MAX(seq) AS seq, item FROM chat_entries ` +
                'WHERE author_id IS NULL ' +
                "AND type IN ('notice','error') " +
                (chatIds === undefined ? '' : 'AND chat_id IN (SELECT value FROM json_each(?)) ') +
                `GROUP BY chat_id, ${owner}`;
            const rows = (
                chatIds === undefined ? db.prepare(sql).all() : db.prepare(sql).all(JSON.stringify(chatIds))
            ) as Array<Record<string, unknown>>;
            const out: Array<{ chatId: string; owner: string; item: Item }> = [];
            for (const row of rows) {
                try {
                    const item = JSON.parse(String(row['item'])) as Item;
                    out.push({
                        chatId: String(row['chat_id']),
                        owner: String(row['owner']),
                        item: { ...item, seq: Number(row['seq']) },
                    });
                } catch {
                    // 坏行不该让整张表都读不出来（与 itemsOf / lastItemPerBot 同策）
                }
            }
            return out;
        },
        lastItemOfBot(chatId: string, botId: string): Item | undefined {
            // 预编译一次、用一辈子：这条每几秒被问上百次，每次 `db.prepare` 都要重新编译 SQL。
            stmts.lastItemOfBot ??= db.prepare(
                'SELECT seq, item FROM chat_entries ' +
                    'WHERE chat_id = ? AND author_id = ? ' +
                    'ORDER BY seq DESC LIMIT 1',
            );
            return itemOfRow(stmts.lastItemOfBot.get(chatId, botId));
        },
        lastHumanChatAt(chatId: string): number {
            stmts.lastHumanChatAt ??= db.prepare(
                'SELECT at FROM chat_entries ' +
                    'WHERE chat_id = ? ' +
                    "AND type = 'chat' " +
                    "AND author_role = 'human' " +
                    'ORDER BY seq DESC LIMIT 1',
            );
            const row = stmts.lastHumanChatAt.get(chatId) as Record<string, unknown> | undefined;
            return row === undefined ? 0 : Number(row['at']);
        },
        lastFactOfOwner(chatId: string, owner: string): Item | undefined {
            stmts.lastFactOfOwner ??= db.prepare(
                'SELECT seq, item FROM chat_entries ' +
                    'WHERE chat_id = ? ' +
                    "AND COALESCE(json_extract(item, '$.data.botId'), turn_id) = ? " +
                    'AND author_id IS NULL ' +
                    "AND type IN ('notice','error') " +
                    'ORDER BY seq DESC LIMIT 1',
            );
            return itemOfRow(stmts.lastFactOfOwner.get(chatId, owner));
        },
        draftOwnersByKind(): { input: string[]; ask: string[] } {
            const rows = db.prepare('SELECT owner_id, field, value FROM chat_drafts').all() as Array<
                Record<string, unknown>
            >;
            const input = new Set<string>();
            const ask = new Set<string>();
            for (const row of rows) {
                try {
                    if (isEmptyDraft(JSON.parse(String(row['value'])))) continue;
                } catch {
                    continue; // 坏行不算"有草稿"
                }
                const owner = String(row['owner_id']);
                if (String(row['field']).startsWith(ASK_DRAFT_PREFIX)) ask.add(owner);
                else input.add(owner);
            }
            return { input: [...input], ask: [...ask] };
        },
        pruneAskDrafts(chatId: string, keepAskIds: ReadonlySet<string>, olderThan: number): number {
            const stale = db
                .prepare("SELECT field FROM chat_drafts WHERE owner_id = ? AND field LIKE ? || '%' AND updated_at < ?")
                .all(chatId, ASK_DRAFT_PREFIX, olderThan) as Array<Record<string, unknown>>;
            const remove = db.prepare('DELETE FROM chat_drafts WHERE owner_id = ? AND field = ?');
            let count = 0;
            for (const row of stale) {
                const field = String(row['field']);
                if (keepAskIds.has(field.slice(ASK_DRAFT_PREFIX.length))) continue;
                remove.run(chatId, field);
                count += 1;
            }
            return count;
        },
        pruneDraftOwners(ownerPrefix: string, olderThan: number): number {
            const result = db
                .prepare("DELETE FROM chat_drafts WHERE owner_id LIKE ? ESCAPE '\\' AND updated_at < ?")
                .run(likePrefix(ownerPrefix), olderThan);
            return Number(result.changes);
        },
    };
}
