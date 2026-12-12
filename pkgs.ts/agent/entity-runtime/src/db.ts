// db.ts —— node:sqlite：实体身份 + 域表 + 记录表。
//
// 三层（设计见 docs/plans/2026-11-21-identity.md）：
//   entities  身份：一切可被引用的东西一行（id / type / created_at）。不做存储。
//   tasks     任务域：真源。标题、编号、正文、状态、工作目录都是真列。
//   projects  项目域：真源。项目只是任务的**字段**，不参与目录层级。
//   其余（entity_items / room_entries / journal_entries …）是**记录**：
//   属于某个实体、没有独立身份、不参与引用。
//
// 插件实体只在 entities 里有一行身份，payload 在插件自己的存储里 —— 我们不碰。

import { defaultBotTraitsOf } from './bot-defaults.js';

/** 每个房间保留多少条**已收尾**的提问（与旧 `pruneAsks(id, 50)` 一致；pending 不计入） */
const ASK_KEEP_SETTLED = 50;
import {
    flowRoomData,
    parseAcceptance,
    parseHistory,
    parseStages,
    type FlowAcceptanceItem,
    type FlowRun,
    type FlowStage,
    type FlowSpec,
    type FlowSpecInput,
    type FlowStepRun,
} from './flow';
import {
    collapseRoomPrefixedJournal,
    forEachSessionSnapshot,
    safeName,
    renameSessionJournalFile,
    renameSessionJournalInRoom,
} from './session-journal';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { instrumentDb, type DbTracingOptions } from './db-tracing';

import { dirname, join, resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

import type { TranscriptEntry, TokenUsage } from './compaction';
import {
    addOpenUsage,
    beginTurnInState,
    createTableSessionJournal,
    loadSnapshotFromTable,
    readBotSessionState,
    retireToSnapshot,
    syncRowsToSnapshot,
    writeBotSessionState,
} from './session-journal-table';
import type { JournalSnapshot, JournalTurn, JournalUsageRecord } from './session-journal';
import {
    attachArtifact as attachArtifactInDb,
    dropArtifact as dropArtifactInDb,
    listArtifacts as listArtifactsFromDb,
    updateArtifact as updateArtifactInDb,
    recordArtifacts,
    setArtifactStatus as setArtifactStatusInDb,
    type Artifact,
} from './artifacts';
import { isLinkKind, newEntityId } from './id';
import { entriesFromItems, type RoomEntry } from './room-log';
import {
    cleanupLegacySnapshots,
    createMemorySessionJournal,
    createSessionJournal,
    legacySessionCount,
    migrateLegacySessionState,
    removeSessionJournalsOfBot,
    renameSessionJournals,
    sessionJournalPath,
    verifySessionStorage,
    type SessionJournal,
} from './session-journal';
import { appendJournalLine, taskDirOf as taskDirAt, trashTaskDir, writeTaskDoc } from './task-dir';
import {
    PLACEHOLDER_MODEL_KEY,
    REHOUSE_PROJECT,
    applyMigrations,
    backupBeforeMigrate,
    missingMigrations,
    restoreBackup,
} from '@diy-agent/migration';

import { offloadExistingToolOutputs } from './offload-existing';
import { removeRoomOutputs } from './output-store';
import { describeFindings, verifyDatabase } from './verify-migrations';
import type { MigrationReporter, MigrationRuntime } from '@diy-agent/migration';

// 迁移体系对外的出口（实现全在 @diy-agent/migration，这里只转手）
export { appliedCount, MIGRATION_STEPS } from '@diy-agent/migration';
export type { MigrationReporter, MigrationStepEvent } from '@diy-agent/migration';
import type {
    AskAnswer,
    AskRequest,
    Bot,
    Delivery,
    InboxMode,
    Item,
    MessageKind,
    Room,
    RoomMember,
    RoomStatus,
} from './types';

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
 * 这个是「跑完了、结果如何」的永久账（一行一轮，随 room 活到底）。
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
    /** 来源房间 + 房内序号（今天是 `in` 条目的幂等键；去 room 化之后换成上游 message id） */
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

/** 一条任务日志（append-only；房间级） */
export interface JournalEntry {
    seq: number;
    at: number;
    kind: JournalKind;
    text: string;
    /**
     * 这条日志讲的是**哪条账本条目**（`task_units.id`）；空/缺省 = 任务级。
     *
     * 为什么要它（2026-11-27 用户）：「决策」不该是第二本账 —— 一条决策天然属于某条需求，
     * 记在 journal 上再按 unit 过滤，就是那条需求的「决策」列表；而 journal 本身还是 append-only，
     * 不需要维护「这条决策还有效吗」。
     */
    unit?: string;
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
 * 与 `unit` 的三种状态（open / doing / done）别混：那是需求账本自己的词，
 * 任务状态里的人手填结论没有「进行中」（真在跑没在跑看会话）。
 */
export const TASK_STATUSES = ['open', 'closed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

const TASK_STATUS_SET = new Set<string>(TASK_STATUSES);

/** 历史三态 → 两态。只给迁移与老库搬家（`rooms.data`）用，写入路径不再认这些词 */
export const LEGACY_TASK_STATUS: Readonly<Record<string, TaskStatus>> = {
    todo: 'open',
    doing: 'open',
    done: 'closed',
};

/** 任务域记录（`tasks` 一行）—— 真源。`Room` 只是它的线上投影（给旧 UI 用） */
export interface TaskRecord {
    id: string;
    /** 实例内的显示号：不回收、不重分配（换项目 / 换目录都不变） */
    number: number;
    title: string;
    /** 一句话描述（任务简报） */
    summary: string;
    /** 正文（方案 / 边界 / 验收口径） */
    body: string;
    /**
     * 所属项目。**必填**（2026-12-02 起）：没有项目就不成一个任务。
     *
     * 以前这里是 `string | null`，类型允许「没有归属」，于是一路 `?? null` 落库，
     * 侧栏只能拿「未归属」分组兜底显示。现在三处一起收紧：建表 NOT NULL + 外键、
     * `writeTask` 先校验、迁移 039 把存量归到收容项目。类型跟着收，是为了让
     * 「没归属」这种状态**根本写不出来**，而不是写在注释里靠人记。
     */
    projectId: string;
    /** 工具 cwd；与项目解耦，可指向任意 worktree */
    workspace: string | null;
    status: string;
    closedAt: number | null;
    /**
     * 置顶时刻：有值 = 被 pin 到侧栏顶部「置顶」区，值就是 pin 的那一刻（侧栏按它倒序）。
     *
     * 与 `closedAt` 同一形状（时刻当状态，NULL = 没置顶），不是布尔 —— 侧栏要拿它排序。
     * 关闭任务时由 UI 一并清掉（`setRoomStatus` 写 `pinnedAt: null`）：置顶区只列未关闭的，
     * 留一个看不见的 pin 会让「重开后突然又回到顶上」。
     */
    pinnedAt: number | null;
    /**
     * 这个任务**现在做的那一条**（`task_units.id`）；`null` = 没聚焦。
     *
     * 为什么放在任务上而不是卡上的状态位（2026-12-09 用户裁）：卡和任务同构，只剩 open / closed，
     * 「在做」是任务级的**单值** —— 数据库这一列保证「同时只聚焦一张」，而不是靠提醒词劝。
     * 人点「开始做」和 bot 的 `unit_focus` 写的是同一列，所以谁切的都认。
     */
    focusUnit: string | null;
    createdAt: number;
    /** 最后一次**内容变化**的时刻（启动时的重复保存不算） */
    updatedAt: number;
}

/** 写任务：`number` / `createdAt` / `updatedAt` 缺省由 store 补（number 走 counters，永不回收） */
export type TaskInput = Omit<TaskRecord, 'number' | 'createdAt' | 'updatedAt' | 'focusUnit'> & {
    number?: number;
    createdAt?: number;
    updatedAt?: number;
    /** 现在聚焦的那条需求；缺省 = 没聚焦（`null`）—— 建任务时还没有账本，逼人传它没有意义 */
    focusUnit?: string | null;
};

/**
 * unit 的两种状态（2026-12-09 用户裁：「卡和任务同构，open/closed」）。
 *
 * 「在做」不再是一种状态 —— 它是**任务级的一条聚焦指针**（`tasks.focus_unit`）：
 * 一个任务同一时刻只做一件事，写成每张卡各带一个 `doing` 的话，多张卡同时 doing 就说不清谁在做
 * （生产库里实测有 2~3 条同时 doing）。**没有 cancelled** —— 取消仍是真删（痕迹在 `unit.dropped` 事件里）。
 */
export const UNIT_STATUSES = ['open', 'closed'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

function isUnitStatus(value: string): value is UnitStatus {
    return (UNIT_STATUSES as readonly string[]).includes(value);
}

/**
 * 任务内的工作单元（`task_units` 一行）—— **task 私有**，不是实体：
 * 不占 #号、不进侧栏、不被 `entity_links` 引用。`id` 形如 `u1`、`u2`，**只在同一 task 内唯一**，
 * 所以所有读写入口都必须带上 `taskId`（跨 task 会重号，这是刻意的：人读短、agent 引用短）。
 *
 * 2026-11-25 用户裁：这里只记**需求**（要做成什么样），不记执行规划。
 * 2026-12-09 起**连父子也不要**了：一条工作就是一个条目，没有依赖边、没有分层。
 * 为什么：人的对齐只到「要做哪些事」，而「先做哪个、一次做几条」是执行时的判断，写进账本
 * 反而要人提前排一遍序，排完还得维护。bot 每次自己从清单里挑（见 `units.ts` 的 `ready`）。
 *
 * 2026-12-12 用户裁：给条目加一个**批次标签**（`batch`）—— 分批次开发的活要能按批看进度、
 * 一批一次收。它是标签不是排期：不参与 `ready` / `focus` 的推导、不约束先后，
 * 焦点仍只有一条（旧的 `batch_*` 交付批次已于 2026-11-25 退役，别接回去）。
 */
/**
 * 一条工作项的一条验收（与工作流的 `FlowAcceptanceItem` **同构**）。
 *
 * 但**只有一个勾**（2026-12-10 用户裁「取消逐条：验收 = 人点一次」）：
 * `botDone` = 我核对过；人不再逐条勾 —— 人要做的动作只有「这条我验收了」那一次点击
 * （`units.accept`）。为什么不再共用 `FlowAcceptanceItem`：工作流那边的两个勾是给
 * 人逐步走查用的，而账本上 916 条验收里人勾过 0 条 —— 同一列里塞两种东西是死锁的根。
 * 落库时老数据的 `humanDone` 直接忽略（读时丢掉，不迁移）。
 */
/**
 * 人的一条批注（2026-12-10 用户裁「验收不满意时如何批注」）。
 *
 * 与 `todos` 是**两列两份真源**，因为写手不同：todo 只有 bot 写，批注只有人写；
 * bot 不该能把人写的话勾掉（那与「bot 不能替人验收」是同一条底线）。
 * 处理收紧到人点「完成」时一并收掉（`resolved = true`，不删 —— 那是人的证据）。
 */
export interface UnitReviewNote {
    id: string;
    at: number;
    text: string;
    /**
     * **bot 的章**：这条意见我改完了（2026-12-10 用户：「批注也需要 bot 取完成，不然我怎么知道
     * 啥时候再去验收」）。它只是「我说改好了」，不是「人认可了」—— 后者是 `resolved`。
     */
    botDone: boolean;
    /** bot 改完后的一句话（改在哪 / 怎么改的）；空串 = 没留话 */
    reply: string;
    /** **人的章**：人复查后点「完成」时一并收掉；false = 还挂着 */
    resolved: boolean;
}

export interface UnitTodo {
    id: string;
    text: string;
    /** bot 勾的「这件做完了」（2026-12-10 起这是唯一的勾：人不再逐条点） */
    done: boolean;
    note: string;
}

/**
 * 解析 `task_units.todos` 列（JSON 数组）。
 *
 * 比 `parseAcceptance` 宽松一档：账本的 check 允许**没有 id**（bot 写时常常只给 `text`），
 * 缺了按序号补 `c1` / `c2` —— 形状对齐，但不因为少个机器键就整条丢掉。
 */
export function parseUnitReviewNotes(value: unknown): UnitReviewNote[] {
    if (typeof value !== 'string' || value.trim() === '') return [];
    let raw: unknown;
    try {
        raw = JSON.parse(value);
    } catch {
        return [];
    }
    if (!Array.isArray(raw)) return [];
    const out: UnitReviewNote[] = [];
    for (const [index, item] of raw.entries()) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const text = typeof row['text'] === 'string' ? row['text'].trim() : '';
        if (text === '') continue;
        out.push({
            id: typeof row['id'] === 'string' && row['id'] !== '' ? row['id'] : `n${String(index + 1)}`,
            at: typeof row['at'] === 'number' ? row['at'] : 0,
            text,
            botDone: row['botDone'] === true,
            reply: typeof row['reply'] === 'string' ? row['reply'] : '',
            resolved: row['resolved'] === true,
        });
    }
    return out;
}

export function parseUnitTodos(value: unknown): UnitTodo[] {
    const raw = typeof value === 'string' ? unitChecksJson(value) : value;
    if (!Array.isArray(raw)) return [];
    const out: UnitTodo[] = [];
    for (const [index, item] of raw.entries()) {
        if (typeof item === 'string') {
            // 容错：直接给一句文本也认（bot 手写 YAML 时最常见）
            if (item.trim() !== '') out.push({ id: `c${index + 1}`, text: item.trim(), done: false, note: '' });
            continue;
        }
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const text = typeof row['text'] === 'string' ? row['text'] : '';
        if (text.trim() === '') continue;
        out.push({
            id: typeof row['id'] === 'string' && row['id'] !== '' ? row['id'] : `c${index + 1}`,
            text,
            done: row['done'] === true,
            note: typeof row['note'] === 'string' ? row['note'] : '',
        });
    }
    return out;
}

function unitChecksJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

export interface UnitRecord {
    taskId: string;
    /**
     * 给人看的**任务内编号**（`#3`）：创建时分配、**永不复用**（删了也不回收）。
     *
     * 与 `id` 分工写死：`id` 是机器键（工具参数 / 父引用 / URL，永不变），
     * `number` 是人话里的号（「#3 删得比改得快」）。别把两者合成一个 —— 改 id 会断引用，
     * 而人需要的是一个短、稳定、能念出来的号。
     */
    number: number;
    id: string;
    /**
     * 「怎么算做完」——一句话能判断完/未完的判据。
     *
     * 为什么单独一个字段（2026-11-26 用户裁）：原先验收口径埋在正文里，模型经常忘，
     * 人也没法快速核对（正文里既有背景又有口径，还得找出哪句是判据）。
     * 做成字段之后：缺了能看得见（界面标「未写验收」）、提示词也有一条明确的填空要求。
     * 空串 = 还没写（不假装有）。
     */
    accept: string;
    /**
     * 「怎么做」—— 工作步骤 / 想改哪里 / 想跑什么命令（2026-12-09 用户裁：给 bot 留专门的计划字段）。
     *
     * 与 `requirement` 的分工是硬判据：requirement 写「要成什么」，plan 写「怎么做」
     * （可长、可推翻、可重写）。老库那两个同名垃圾场（title / body）已于 migration 070 删列。
     */
    plan: string;
    /**
     * **用户需求**全文（2026-12-09）：人写的那段话 —— 也是这条工作唯一的「名字」。
     *
     * 2026-12-09 用户裁：**不要 title**。它以前是短名（列表 / 指代 / 工具输出），
     * 但那是同一个意思的第二份写法：改一处忘一处就分叉，还得额外维护「短名与全文同步」。
     * 现在需要短形态时**现截**（卡片按视图宽度截前几字、上下文取首行 30 字），不再存一份。
     */
    requirement: string;
    /**
     * 「怎么算完」的**逐条**形态（2026-12-09）：每条两个勾（bot 勾完成 / 人勾验收）。
     * 空数组 = 还没写验收口径（界面标「缺验收」）。旧 `accept` 字符串在迁移时变成第一条。
     */
    todos: UnitTodo[];
    /** 人的批注（只有人能写 / 能收）；空数组 = 这条没人提过意见 */
    reviewNotes: UnitReviewNote[];
    /**
     * **批次标签**（2026-12-12）：同一批改动的几条给同一个短名（如 `ledger-ui`），空串 = 没分批。
     *
     * 它只是分组 / 整批验收用的标签 —— 不是排期，不参与 `ready` / `focus` 的推导。
     */
    batch: string;
    /**
     * 这条需求来自**哪句人话**（`entity_items.id`，形如 `u-mwwtvgiy-1`）；空串 = 不知道
     * （老数据 / 非人类触发）。
     *
     * 为什么要它（2026-11-26 用户）：人核对账本时第一个问题永远是「这是我要的吗」，
     * 而现在只能翻聊天记录去猜。由宿主在**本轮触发消息**上自动盖章 —— 不靠模型填
     * （模型根本看不到消息 id，让它编只会编错）。
     */
    source: string;
    status: UnitStatus;
    /**
     * 谁在实现这条（bot 名 / 工作流实例 id）。空串 = 还没人领 —— 需求是公共的（2026-12-09 用户）。
     *
     * **账本只有一级**（同一天裁的）：`parent` 那个父子关系已经退役 —— 子项文字并进父条，
     * 一条工作就是一个条目，不再有「容器 / 叶子」之分。
     *
     * 语义（2026-12-09 用户）：「需求本质是公共的，工作流实例就可以被要求实现某个需求，
     * 但列表仍显示在父任务」—— 所以这里是**谁在实现这条**（bot / 工作流实例），
     * 不是「人手动认领」；空串 = 还没人领。
     */
    owner: string;
    /** 创建序：只用于稳定排序（同父兄弟的先后也按它），不随状态变化重排 */
    seq: number;
    createdAt: number;
    updatedAt: number;
}

/** 写 unit：`id` / `seq` / 时间戳缺省由 store 补（新 unit 的 id 走 counters，永不回收） */
export type UnitInput = Omit<
    UnitRecord,
    | 'id'
    | 'number'
    | 'seq'
    | 'createdAt'
    | 'updatedAt'
    | 'accept'
    | 'source'
    | 'plan'
    | 'todos'
    | 'reviewNotes'
    | 'batch'
    | 'requirement'
    | 'owner'
> & {
    id?: string;
    /** 用户需求全文（这条工作唯一的「名字」）。更新时缺省沿用库里已有的 */
    requirement?: string;
    /**
     * 「怎么做」（2026-12-09）：步骤 / 改哪里 / 跑什么命令，可推翻重写。
     * 缺省 = 沿用库里已有的；新建缺省空串。
     */
    plan?: string;
    /**
     * 人的批注：**一般只由服务端的人手写口（`units.annotate`）写**。
     * 缺省 = 沿用库里已有的；bot 的工具面里没有这个参数（它只读）。
     */
    reviewNotes?: UnitReviewNote[];
    /**
     * 批次标签（2026-12-12）：同一批改动的几条给同一个短名；空串 = 没分批。
     * 缺省 = 沿用库里已有的（改需求不会把批次抹掉）。
     */
    batch?: string;
    /** “怎么算完”的逐条形态（与工作流 `FlowAcceptanceItem` 同构）；缺省 = 沿用库里已有的 */
    todos?: UnitTodo[];
    /**
     * 「怎么算做完」。缺省 = 沿用库里已有的（更新时）；新建缺省就是空串 = 还没写。
     * **不做成必填**：老代码 / 老数据里没有这一栏，逼着所有调用点补一遍只会让人随手写个占位串。
     */
    accept?: string;
    /**
     * 来自哪句人话（`entity_items.id`）。缺省沿用库里已有的；新建缺省空串。
     * 同样**不设成必填**：宿主盖章是锦上添花，缺了不该让写入失败。
     */
    source?: string;
    /** 谁在实现；缺省 = 沿用库里已有的，新建缺省空串（还没人领） */
    owner?: string;
    createdAt?: number;
    updatedAt?: number;
    /**
     * 显式给的 id 允许**是新的**（agent 自起的 key，见 `tools/units.ts` 的 `unit_add`）。
     * 缺省 false：`u<n>` 号只能由 counters 发，否则「不回收」就破了。
     * 已存在的 id 永远走更新，`allowNewId` 不影响它。
     */
    allowNewId?: boolean;
};

/**
 * 批次的两态（2026-12-12）：`active` = 当前工作包（一任务最多一条）；`closed` = 收过的批。
 * 不造 planning / queued 这些排队态 —— 用户定了「只保留现在这一批」，多态只会变成会烂的目录。
 */
export const BATCH_STATUSES = ['active', 'closed'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

function isBatchStatus(value: string): value is BatchStatus {
    return (BATCH_STATUSES as readonly string[]).includes(value);
}

/** 这批活落在哪个 git 现场（可空：开批时还不知道，边做边填） */
export interface BatchGit {
    worktree: string;
    branch: string;
    pr: string;
}

/**
 * 当前工作包（`task_batches` 一行）—— **批级内容的唯一落脚处**（2026-12-12 用户定）。
 *
 * 与 unit 的分工：unit 只回答「要什么」；「这几条怎么做 / 一起勾的 todo / 一次验完的场景 /
 * 跨条不变量 / worktree 与 PR」只写在这里一份。改一处就改到位 —— 不再往某一条 unit 里塞。
 *
 * 地基（方案 `docs/plans/2026-12-12-batch-workpack.md` §2）：
 *   · 同一任务最多一条 `active`（部分唯一索引兜底）。
 *   · 引用**单向**：批次持有 `requirements`（unit id，有序 = 做的顺序），unit 不存 batch。
 *   · 批次不是父节点，unit 不升级成容器（账本仍然只有一级）。
 */
export interface BatchRecord {
    taskId: string;
    /** 任务内递增的批号（`1` / `2`…，界面显示「批 1」）；已关的批号不回收 */
    id: string;
    /** 这批的一句话（「执行视图的表格重做」） */
    title: string;
    /** 这一批是哪几条 unit：**有序 = 做的顺序**（不是集合，顺序是信息） */
    requirements: string[];
    /** 这几条怎么做（整批一份：步骤 / 改哪片代码 / 怎么验） */
    plan: string;
    /** 整批统一的勾（形状同 unit 的 todos）：bot 勾完、人一次验收 */
    todos: UnitTodo[];
    /** 一次把这几条都验掉的那段操作（可空） */
    accept: string;
    /** 跨条硬约束（可空）：「基座不认识插件」这类整批不能破的约束 */
    invariant: string;
    git: BatchGit;
    status: BatchStatus;
    createdAt: number;
    /** 收批时刻；`null` = 还开着 */
    closedAt: number | null;
}

/**
 * 写一批：`id` 不给 = 开新的一批（由 counters 发号）；给了 = 改已有的（键不存在就报错）。
 * 其余字段缺省 = **沿用库里已有的**（改一处不该把别的抹掉）。
 */
export interface BatchInput {
    taskId: string;
    id?: string;
    title?: string;
    requirements?: readonly string[];
    plan?: string;
    todos?: UnitTodo[];
    accept?: string;
    invariant?: string;
    git?: Partial<BatchGit>;
    status?: BatchStatus;
    closedAt?: number | null;
    createdAt?: number;
}

export interface ProjectRecord {
    id: string;
    name: string;
    /** 项目的默认工作目录；任务新建时可继承，但不是外键关系 */
    workspace: string | null;
    createdAt: number;
}

export type ProjectInput = Omit<ProjectRecord, 'createdAt'> & { createdAt?: number };

/** 一条实体关系（有向）：`from --kind--> to` */
export interface EntityLink {
    from: string;
    to: string;
    kind: string;
}

/** 某个实体的关系：出边与入边分开（反向链接由索引算，不要求手写双向） */
export interface LinkSets {
    out: EntityLink[];
    in: EntityLink[];
}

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
}

export interface Store {
    readonly db: DatabaseSync;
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
    setBotModel(botId: string, modelKey: string | null, reasoningEffort?: string | null): void;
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
     * 为什么软删而不是硬删（用户 2026-12-06 原话）：「bot 应该被软删除，即不再 room 里出现，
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
    listTasks(): TaskRecord[];
    taskOf(id: string): TaskRecord | undefined;
    /** upsert；新任务分配一个永不回收的 number */
    saveTask(task: TaskInput): TaskRecord;
    /**
     * 任务的产物目录（`<数据根>/tasks/2026-11-21/<id>/`）：由创建日派生，**只算路径不创建**。
     * `:memory:` 库或不是任务时返回 undefined。
     */
    taskDirOf(id: string): string | undefined;

    // ── 项目域（真源）─────────────────────────────────────────
    listProjects(): ProjectRecord[];
    projectOf(id: string): ProjectRecord | undefined;
    saveProject(project: ProjectInput): ProjectRecord;

    // ── 任务的需求账本（task 私有；2026-12-09 起只有一级：一个条目就是一条工作）──────
    /**
     * 这个任务**现在聚焦的那一条**（`tasks.focus_unit`）；`null` = 没聚焦。
     *
     * 为什么读写走这两个方法而不是让调用方自己去改 task 行：聚焦是任务级单值，
     * 校验（存在 / 未关闭）必须和写在同一处，否则「聚焦到一条已删的卡」这种脏值会漏进去。
     */
    unitFocusOf(taskId: string): string | null;
    /** 设/清聚焦（`unitId = null` 清空）。指向已关闭或不存在的条目直接报错 */
    setUnitFocus(taskId: string, unitId: string | null): void;
    /** 某任务的全部 unit（创建序）。**不是实体**：没有 number / 不进侧栏 */
    listUnits(taskId: string): UnitRecord[];
    /**
     * 一条 unit 的**原始行**（`task_units` 的全部列，按列名给）。
     *
     * 为什么另开一个口而不是把 `UnitRecord` 序列化：详情页的「源码」要回答的是
     * 「数据库里到底存了什么」—— 投影（`UnitRecord`）会补缺省值、换算字段名，
     * 拿它当「原文」给用户看，等于让人以为库里就长这样。
     */
    rawUnit(taskId: string, unitId: string): Record<string, unknown> | undefined;
    unitOf(taskId: string, unitId: string): UnitRecord | undefined;
    /** upsert；新 unit 分配 `u<n>`（不回收），显式给的 id 必须已存在 */
    saveUnit(unit: UnitInput): UnitRecord;
    /** 删一个 unit；返回是否真删了（幂等） */
    removeUnit(taskId: string, unitId: string): boolean;

    // ── 当前工作包（task_batches；2026-12-12 用户定：批次是独立实体）──────────────
    //
    // 与 unit 的分工：unit 只回答「要什么」；「这批怎么做 / 一起勾的 todo / 一次验完的场景 /
    // 跨条不变量 / worktree 与 PR」只落在批上。引用单向：批持有 requirements，unit 不存 batch。
    /**
     * 这个任务**当前的批**（`status='active'`）；`undefined` = 现在没有批。
     * 一个任务同时最多一条 —— 部分唯一索引兜底，写入口也会先给友好报错。
     */
    activeBatchOf(taskId: string): BatchRecord | undefined;
    /** 某任务的全部批（含已关，按开批时间正序）；界面日常只显示 active 那条 */
    listBatches(taskId: string): BatchRecord[];
    batchOf(taskId: string, batchId: string): BatchRecord | undefined;
    /**
     * 开批 / 改批。`id` 不给 = 开新的一批（发下一个批号）；给了 = 改已有的。
     * 校验：状态合法；`requirements` 的每条都必须**是这个任务里存在的 unit**；
     * 同一任务已有别的 active 批 → 报错（先收掉/关掉上一批）。
     */
    saveBatch(input: BatchInput): BatchRecord;
    /**
     * 收批（人一个动作）：这批的 todo 已全勾 → `requirements` 里还 open 的**全部**关掉，
     * 然后这批变 `closed`。没勾完的批直接报错（不让人替 bot 勾 todo）。
     *
     * 关单条仍走人的 `unit_update`/`units.accept` —— 收批只是把「点 N 次」变成「点 1 次」。
     */
    acceptBatch(taskId: string, batchId?: string): { batch: BatchRecord; closed: string[] };
    /** 踢出：把一条从 `requirements` 移走（批照常交付，该条回待选池）；返回改后的批 */
    dropBatchRequirement(taskId: string, unitId: string, batchId?: string): BatchRecord;

    // ── 关系（替代父子）──────────────────────────────────────
    /**
     * 建一条有向关系。校验：kind 合法、两端实体存在、不自连；
     * `blocks` 额外查环（A→B→…→A 会让任务永远阻塞）。
     */
    link(from: string, to: string, kind: string): EntityLink;
    /** 删一条关系；返回是否真的删掉了（幂等） */
    unlink(from: string, to: string, kind: string): boolean;
    /** 出边 + 入边（入边 = 「谁指向我」，不需要调用方写反向） */
    linksOf(id: string): LinkSets;

    /**
     * 旧容器接口（**兼容层**）：把 `Room` 拆成/拼回 entities + tasks / projects。
     * 新代码请直接用 `saveTask` / `saveProject`；这里只为 UI 与服务端路由平滑迁移。
     * core 只有 project / task 两类容器 —— 其它类型走实体会话，不走 Room。
     */
    saveRoom(room: Room): void;
    listRooms(): Room[];
    /** 房间的生命周期状态；没有行 = active（老库 / 普通房间） */
    roomStatusOf(roomId: string): RoomStatus;
    setRoomStatus(roomId: string, status: RoomStatus): void;
    /**
     * 删除容器及其**全部从属数据**（消息 / 公共日志 / 成员 / 会话快照 / 投递 / 域行）。
     * 只删一个 id：项目下任务的级联由调用方（server）决定，库里不懂项目/任务。
     */
    deleteRoom(roomId: string): void;
    /**
     * 这个房的产物清单（新→旧）。
     *
     * `unitId` 给了就返回「挂在它名下的 + 房间级的（`unit_id = ''`）」—— 房间级那些是
     * 「整个任务共用的东西」（任务文档、扫尾脚本），看哪条需求时都该在。
     */
    listArtifacts(roomId: string, unitId?: string): Artifact[];
    // ── 新版工作流（flow_runs / flow_step_runs，2026-12-04）──
    flowRunOf(id: string): FlowRun | undefined;
    flowRunByRoom(roomId: string): FlowRun | undefined;
    /**
     * 某个容器（任务或项目）名下的 run —— 按**归属**查。
     *
     * 取代了原先的 `listFlowRuns(taskId)`（按 `task_id` 那张历史字段查）：
     * 那个字段已于 2026-12-06 删除（u149），归属只走 `owner_type/owner_id`。
     */
    listFlowRunsOfOwner(ownerType: 'task' | 'project', ownerId: string): FlowRun[];
    // ── 可编辑的流程定义（spec，2026-12-06 u150/u151）──
    //
    // spec ≠ run.stages：前者可改（改它不影响在跑的 run），后者是启动快照。
    // 读的时候 **先查库、查不到回落内置常量** —— 出厂就有 dev-review 可用，
    // 改过之后以库里的为准。
    listFlowSpecs(): FlowSpec[];
    flowSpecOf(id: string): FlowSpec | undefined;
    /** 保存（新建或更新，version 自增）；调用方负责先 `validateStages` */
    saveFlowSpec(input: FlowSpecInput, options?: { builtin?: boolean }): FlowSpec;
    /** 删掉非内置的 spec；内置返回 false（内置可改不可删） */
    dropFlowSpec(id: string): boolean;
    /**
     * 还活着的 run（`running`）。
     *
     * 只给「重启后把活跃 run 挂回来」用（`FlowHost.recoverActive`）：常驻 actor 的
     * 加载入口要知道启动时有哪些东西本来在跑。`pending` 不算 —— 那些在等人或等动作，
     * 没有 bot 在干活，拉起来只会白烧一轮。
     */
    listActiveFlowRuns(): FlowRun[];
    saveFlowRun(input: FlowRun): void;
    listFlowStepRuns(runId: string): FlowStepRun[];
    saveFlowStepRun(input: FlowStepRun): void;
    /** 标死 / 救活（lab 停了、文档被删了）；`checked_at` 记这次判断的时刻 */
    setArtifactStatus(roomId: string, url: string, status: 'live' | 'gone'): void;
    /**
     * 显式挂 / 改 / 删产物（模型用 `work_artifact` 工具调，见 tools/artifacts.ts）。
     *
     * 与落消息时的自动捕获是**两条路**：自动那条只认「当时有 doing 的需求」，
     * 归属经常落不到具体需求上；用户说「这条是 X 的产物」「把那个地址换掉」时走这条。
     */
    attachArtifact(
        roomId: string,
        input: { url: string; kind?: Artifact['kind']; label?: string; title?: string; unitId?: string },
    ): Artifact;
    updateArtifact(
        roomId: string,
        input: {
            url: string;
            newUrl?: string;
            label?: string;
            title?: string;
            unitId?: string;
            status?: 'live' | 'gone';
        },
    ): boolean;
    dropArtifact(roomId: string, url: string): boolean;
    /** 追加一条任务日志（append-only；回放用 `journalOf`） */
    appendJournal(roomId: string, input: { kind: JournalKind; text: string; at?: number; unit?: string }): JournalEntry;
    /**
     * 追加一条**账本变更档案**（2026-12-12，u253：从事件流搬出来的子表）。
     *
     * 与 `appendEvent` 分开：这本档案只服务「这条需求改过什么」（`unit_history` 工具与
     * 账本页），语义上属于账本而不是「领域事件」。
     */
    appendUnitEvent(input: { taskId: string; event: string; data: unknown; at?: number }): number;
    /** 某任务最近的账本变更档案（新→旧） */
    unitEventsOf(taskId: string, limit?: number): Array<{ seq: number; at: number; event: string; data: unknown }>;
    /** 某个实体的事件（新→旧）；`prefix` 非空时只取该前缀（如 `task.unit.`） */
    /**
     * 某领域最近的事件（新→旧）—— **只读归档**。
     *
     * 2026-12-12（u254）起运行时不再写事件：这里是历史行的读入口（排障 / 脚本 / 审计）。
     * `seq` = 全局 rowid（跨房可比先后），`roomSeq` = 旧版房内序号（新行不会有）。
     */
    eventsOf(
        subject: string,
        prefix?: string,
        limit?: number,
    ): Array<{ seq: number; roomSeq: number; at: number; event: string; data: unknown }>;
    /** 最近 N 条任务日志（时间正序；缺省 24） */
    journalOf(roomId: string, limit?: number): JournalEntry[];
    /**
     * 追加 bot 上下文条目（2026-12-12，u256）。
     *
     * 这是 **BotSession 的真源**：`in` = 它收到的（`source` 幂等，重启重投不会多一行）、
     * `out` = 它产出的（含 thinking / 工具往返）、`note` = 压缩占位。
     * 今天是**双写**（jsonl 还在写，等 u257 把 `load()` 改成读这张表再停）。
     */
    appendBotMessages(botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void;
    /** 某 bot 的上下文条目（新→旧；`limit` 缺省 = 全部） */
    botMessagesOf(botId: string, limit?: number): BotMessageRow[];
    /**
     * roomId → 成员。**派生**的：一个领域一个 bot（`bots.domain_id`），单 bot 私聊口径。
     *
     * 2026-12-10（u235 步 D）：`room_members` 这张拷贝表已删 —— 它存的东西
     * （谁在这个房里）本来就能从 `bots.domain_id` 算出来，而每多存一份就多一处「忘了同步」。
     * 工作流房的成员由宿主按 `flow_runs` 现拼（`use: owner`），不经过这里。
     */
    members(): Record<string, RoomMember[]>;
    setDelivery(delivery: DeliveryInput): Delivery;
    listDeliveries(roomId: string): Delivery[];
    /** 崩溃恢复：还没送达的投递（queued / delivering） */
    pendingDeliveries(roomId: string): Array<DeliveryInput & { messageId: string }>;
    /**
     * **全实例**还没送达的投递，按房间分组（房间 id → 条数）。
     *
     * 为什么要有（2026-12-08「恢复清单」）：启动时该不该恢复某个房间，得先知道
     * 「谁还有活在排队」。以前只能逐房间 `pendingDeliveries`，那对一个 83 个房间的库
     * 就是 83 次查询 —— 而它正是我们刚花力气从启动路径上摘掉的那种 N+1。
     * 一条 GROUP BY 就够：这张表只留未完结的行，候选集本来就小。
     */
    pendingByRoom(): Record<string, number>;
    /**
     * 消息正文（按 messageId）。
     *
     * **只给老数据兜底**：2026-11-28 起投递自己带正文（`DeliveryInput.text`），恢复投递
     * 不再需要外部世界配合。这里留给迁移前写下的历史行（它们的 `text` 是 NULL）。
     */
    textOf(roomId: string, messageId: string): string | undefined;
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
    sessionJournal(botId: string): SessionJournal;
    /** 记下「这个成员开始了第 turn 轮、还没收尾」（轮开始时写，收尾时删） */
    openTurn(roomId: string, record: OpenTurn): void;
    /** 这一轮走到收尾了，销掉标记 */
    closeTurn(roomId: string, botId: string): void;
    /** 还挂着没收尾的轮（重启后非空 = 上次没跑完的那几个） */
    openTurns(roomId: string): OpenTurn[];
    /**
     * 记下一轮的**结算事实**（收尾时写，一行一轮，永远不删）。
     *
     * 为什么要一张表：`turn.end` 只是广播，刷新后历史轮次的 `endedAt` / `usage` / step 数
     * 就全没了 —— 消息底下的结算行（`完成 · 3m12s · 12.4k tokens`）整行消失。
     * 原先的假设是「结算行靠持久条目（notice / error）说清了」，但那只对**出错 / 中断**
     * 的轮成立：正常完成的轮一条 notice 都不落（`endFooterOf(completed)` 返回 undefined）。
     */
    saveSettlement(roomId: string, fact: TurnSettlementRow): void;
    /** 这个房间所有轮的结算事实（按轮号升序）：`chat.history` 一并下发，结算行靠它 */
    turnSettlements(roomId: string): TurnSettlementRow[];
    /**
     * 撤掉某一轮的「中断」事实（那一轮其实还会续跑 / 续跑完了）。
     *
     * 误报的来路：重启时看到 `turn_open` 就报「没跑完」，但 diy2 的恢复会**按原 turn 号重放投递**
     * （`deliveries.state='delivering'`），同一轮随即续跑 —— 于是磁盘上留下一条与后续内容
     * 自相矛盾的事实，且因为「续跑完成不产条目」它会永远是该轮的最后一条轮级事实（结局被误标）。
     *
     * 为什么是 DELETE 而不是补条目：items 没有「更新 / 撤回」通道（事件只有 append 型 `item`），
     * 补一条只会让消息流里多一条噪音。删库的代价是在线页面（只做增量）要刷新才消失 ——
     * 这个调用点全在重启后，页面对应的那次重连本来就会重拉。
     */
    deleteInterruptedFacts(roomId: string, turnId: string, botId: string): number;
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
    roomEntries(roomId: string): RoomEntry[];
    /**
     * `ensureInit()` 要的两个最大值（`order` / `turn`）：走 SQL 聚合。
     *
     * 以前它把整房条目读进 JS 再循环取 max（生产最大一房 1.5 万条、每次造 actor 一遍）。
     */
    maxOrderTurnOf(roomId: string): { order: number; turn: number };
    appendItem(roomId: string, item: Item): Item;
    itemsOf(roomId: string, afterSeq?: number): Item[];
    /**
     * 按**条目 id** 取若干条（`unit.source_message_id` 指向它）。找不到的 id 静默缺席 ——
     * 消息可能已被剪 / 老数据没有来源，调用方按「不知道」处理，不要报错。
     *
     * 为什么不复用 `itemsOf(roomId)` 再过滤：那是把整个房间的消息全 `JSON.parse` 一遍
     * 就为拿 N 条原话；而这张表随历史线性涨（界面上 5 秒轮询一次）。一次 `IN` 查询只读命中的行。
     */
    itemsByIds(ids: readonly string[]): Item[];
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
    lastItemsOf(roomId: string, n: number): Item[];
    /** 条目总数（分页时要告诉界面“上面还有多少条”，别为了数它把全量都解析一遍） */
    countItemsOf(roomId: string): number;
    seqOf(roomId: string): number;
    /** 某个容器的全部草稿（composer / ask:<id> …） */
    listDrafts(roomId: string): Draft[];
    /** 写一条草稿；value 为空内容 = 删除（不存空行） */
    putDraft(roomId: string, field: string, value: unknown): Draft | undefined;
    deleteDraft(roomId: string, field: string): void;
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
     * 这是**投影**不是事实：`rooms` 表故意不存 updated_at —— 那条路径要改名 / 改状态 /
     * 加成员 / 发消息四个写点都记得盖章才不会漂。这里的 smell 就一条：只反映「聊过」，
     * 改个名字不算活动（见 ## 讨论）。没有 item 的容器不出现在结果里（由调用方显示「—」）。
     *
     * 实现是**逐房间** `ORDER BY at DESC LIMIT 1`（2026-11-28）：走 `items_entity_at` 的 seek，
     * 只读命中那一行。以前是 `GROUP BY entity_id` 取 `MAX(at)` —— 那条要扫完整条索引，
     * 随历史线性涨（真库 4 万条时 9ms 起步、生产日志里到过 162ms）。那条索引仍是 seek
     * 的前提，别删。
     *
     * `roomIds` = 要统计哪几个房间；不给 = `entities` ∪ `entity_items` 里出现过的房间。
     */
    lastItemAtByRoom(roomIds?: readonly string[]): Record<string, number>;
    /**
     * 记下「这个房间我读到 seq 了」—— 只前进不后退（同一房间被旧客户端的迟到上报
     * 拉回去就永远有未读了）。
     *
     * 不给 `seq` = 推到这个房间**当前最后一条** —— 这正是 UI 要的语义（“我在看这个房间”，
     * 它不需要知道全局 seq 是多少；UI 从此不必订阅 items 只为了算一个数字）。
     */
    markRead(roomId: string, seq?: number): void;
    /** 这个房间当前读到哪一条了（没读过 = undefined，不是 0）。 */
    readSeqOf(roomId: string): number | undefined;
    /** 这个房间最后一条 item 的 seq（没有 = undefined） */
    maxSeqOf(roomId: string): number | undefined;
    /**
     * 每个房间的**未读结论数**：`seq > 已读水位` 且 `type = 'chat'` 且「不是我发的」。
     *
     * **没有水位记录的房间算 0**（不是“全未读”）：未读是 2026-11-26 才有的功能，
     * 若把历史全当未读，每个老房间一上来就是几百（实测 `99+`）—— 那是“历史上说过多少话”，
     * 不是“还有几条没看”。所以水位缺省取“这个房间当前最后一条”：从现在开始算。
     *
     * 只数**发言**（结论），不数事件 —— 用户 2026-11-26 的原话：“按 room 的结论数统计，
     * 而不是事件数，不然几千的很多”。一个 turn 里几十条 tool 调用、几条 notice 都算进去，
     * 侧栏角标就不再是“还有几条没看”，而是“这个房间历史上跑过多少步”。
     *
     * 不算的还有我自己发的话（`author.role === 'human'`）—— 那是我刚打的，不必提醒我。
     * 没读过的房间从 0 起算（第一次打开前全是未读）。0 不占键。
     */
    unreadByRoom(): Record<string, number>;
    /**
     * 房间 id → 「还在排队、没被开始处理」的投递条数（`state='pending'`）。0 不占键。
     *
     * 为什么要有（2026-12-08）：侧栏的「N 条消息等着」以前是读 `BotActor.queuedByBot()`
     * —— 而那要求**这个房间的 actor 已经建出来**。问题在于启动不再预建 actor（房间可能
     * 从没被打开过），于是「看起来没事、其实排着队」这件事就看不见了。
     *
     * 库里本来就是真源（`queuedByBot` 内部也只是数这张表），所以直接一条 SQL 全查，
     * 比「按房间逐个问 actor」还便宜。`working` 不算：那是「正在处理」，不是「还在排队」。
     */
    queuedByRoom(): Record<string, number>;
    /**
     * 房间 id → 待答提问的题干（按提问先后）。没有待答的房间不占键。
     *
     * 与 `queuedByRoom` 同一个理由（2026-12-08）：侧栏的 `?` 角标以前读
     * `actor.pendingAskRequests()`，绑定了「actor 已存在」。而待答状态本来就落在
     * `asks` 表里（`AskGate` 构造时正是从这张表恢复的），所以库侧直接可查。
     *
     * 只取题干（`questions[0].question`）：侧栏 tooltip 要说清「问的是什么」，
     * 说个数进房间还得自己翻。题目取不到时给空串（不丢这一条，只是没标题）。
     */
    pendingAsksByRoom(): Record<string, string[]>;
    /**
     * 每个 bot 在给定房间里的**最后一条 item**（「上一轮怎么结束的」的唯一来源）。
     *
     * 一轮收尾时 `endItems()` 产出的 notice / error 就是该轮最后落盘的条目，
     * 所以这一条既是「谁最后说话」也是「怎么停的」；
     * 这里只负责把「每个 (房间, bot) 的最后一条」查出来（别在调用方循环 N 次读全量）。
     *
     * 不给 `roomIds` = 全实例一张表（三级面板用）；给了就只查这几个房间。
     * 注意这是**磁盘侧**的结论：正在跑的轮次最后一条还是中途产出，会读成「正常」——
     * 在跑 / 等回答由内存侧（`runningBots` / `pendingAsks`）覆盖。
     */
    lastItemPerBot(roomIds?: readonly string[]): Array<{ roomId: string; item: Item }>;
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
    lastFactPerTurn(roomIds?: readonly string[]): Array<{ roomId: string; owner: string; item: Item }>;
    /**
     * 某个 (房间, bot) 的最后一条带 author 的条目 —— `lastItemPerBot` 的**点查版**。
     *
     * 为什么要它（2026-11-28）：投影版的分组键是两个 json 表达式，SQLite 只能**全索引扫**
     * （`SCAN ... USING INDEX`，真库 4.3 万条时一次 272ms），而 `rooms.list` 每隔几秒就要问一遍
     * 「每个成员上一轮的结局」。这里 `ORDER BY seq DESC LIMIT 1` 走 `items_author_seq` 的 seek，
     * 单次约 26µs（同样的 109 个查询：272ms → 2.8ms）。两者语义相同，**热路径用这个**。
     */
    lastItemOfBot(roomId: string, botId: string): Item | undefined;
    /** 某个房间里某个归属（`data.botId`，老数据退回 `turnId`）的最后一条轮级事实 —— 点查版 */
    lastFactOfOwner(roomId: string, owner: string): Item | undefined;
    /**
     * 房间里**人**说的最后一句话的时刻（毫秒）；一条都没有 = 0。
     *
     * 为什么单独一条点查（2026-11-29）：`unitsRemindState` 只需要「上一轮之后有没有人发言」
     * 这一个布尔值，却用 `itemsOf(roomId)` 把整个房间的消息读出来 `JSON.parse` —— 真库实测
     * 启动装配 4 秒里 ~4.1 秒是它（19 个有账本的房间、31082 条条目）。
     *
     * 实现走 `items_chat_role` 的部分覆盖索引（`WHERE type='chat'`，表达式与索引定义**逐字一致**
     * 才命中），19 个房间合计 0.8ms。语义上等价：全库 human 作者的条目只有 `type='chat'` 一种。
     * 改这条 SQL 时别动那两个 `json_extract` 的写法，也别加别的条件 —— 一旦不匹配索引前缀
     * 就会退化成全表扫（真库 9.6 万行 / 96MB）。
     */
    lastHumanChatAt(roomId: string): number;
    /**
     * 清掉「已经没有结局可言」的 ask 草稿：`ask:<id>` 不在 keepAskIds 里（时间线上不再等回答）
     * 且早于 olderThan。返回清掉的条数。
     *
     * 为什么要有它：提问从时间线上彻底消失（房间重开、条目被裁）时没人替它清草稿，
     * 侧栏 ✎ 会为一个早就不存在的提问一直亮着。
     */
    pruneAskDrafts(roomId: string, keepAskIds: ReadonlySet<string>, olderThan: number): number;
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

// ── Room（旧线上形状）↔ 域记录 ─────────────────────────────────────
//
// `Room` 曾经就是「一个 data 袋子」；现在它只是域记录给旧 UI / 路由看的投影。
// 只认下面这些键：其余键**不读也不写** —— 老库里可能残留 diy1 时代的字段，
// 但绝不能让它们再被存回去（core 不再有开放袋子）。

function dataText(room: Room, key: string): string {
    const value = room.data[key];
    return typeof value === 'string' ? value : '';
}

/**
 * Room.data → projectId。空串 / 缺失 / 非字符串一律是**错误**，不是「没有归属」——
 * 2026-12-02 起任务必须有项目，这一层就该拦住。
 */
function projectIdOf(room: Room): string {
    const value = dataText(room, 'projectId');
    if (value === '') {
        throw new Error(`房间「${room.id}」是任务但没有 data.projectId：任务必须有归属（见 039-task-project-required）`);
    }
    return value;
}

function roomToTask(room: Room): TaskInput {
    const closedAt = room.data['closedAt'];
    const pinnedAt = room.data['pinnedAt'];
    return {
        id: room.id,
        title: dataText(room, 'title'),
        summary: dataText(room, 'desc'),
        body: dataText(room, 'body'),
        // 缺 projectId 在这里就报：这一层知道是哪个 room，报错能指名；
        // 传个 null 下去只会在 writeTask 里抛一句「任务『』没有所属项目」，看不出是谁。
        projectId: projectIdOf(room),
        workspace: dataText(room, 'dir') || null,
        status: dataText(room, 'status') || 'open',
        closedAt: typeof closedAt === 'number' ? closedAt : null,
        // 非正数 / 非数一律当没置顶（与 UI 侧 `pinnedAtOf` 同一判据，手改库也不会多出脏行）
        pinnedAt: typeof pinnedAt === 'number' && pinnedAt > 0 ? pinnedAt : null,
        // 老 rooms 里没有「聚焦」这个概念：搬家时一律没有（065 会把老库的 doing 折成聚焦）
        focusUnit: null,
    };
}

function roomToProject(room: Room): ProjectInput {
    return {
        id: room.id,
        name: dataText(room, 'name'),
        workspace: dataText(room, 'dir') || null,
    };
}

function taskToRoom(task: TaskRecord, members: RoomMember[], taskDir?: string): Room {
    const data: Record<string, unknown> = {
        status: task.status,
        number: task.number,
        projectId: task.projectId,
    };
    if (task.workspace !== null) data['dir'] = task.workspace;
    if (task.closedAt !== null) data['closedAt'] = task.closedAt;
    if (task.pinnedAt !== null) data['pinnedAt'] = task.pinnedAt;
    if (task.summary !== '') data['desc'] = task.summary;
    if (task.body !== '') data['body'] = task.body;
    // 容器名跟着容器走：任务的标题就在 data.title（Room 本身没有 name）
    data['title'] = task.title;
    // 只读：产物目录由创建日派生（不落库、不参与保存）
    if (taskDir !== undefined) data['taskDir'] = taskDir;
    return { id: task.id, type: 'task', data, members };
}

function projectToRoom(project: ProjectRecord, members: RoomMember[]): Room {
    const data: Record<string, unknown> = { name: project.name };
    if (project.workspace !== null) data['dir'] = project.workspace;
    return { id: project.id, type: 'project', data, members };
}

export { PLACEHOLDER_MODEL_KEY };

/** 读模型键：占位值 / null 都当「没选」（空串 = 继承） */
function cleanModelKey(value: unknown): string {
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

/**
 * 「这一轮在做哪条需求」—— 产物归属的盖章依据（任务的聚焦指针 `tasks.focus_unit`）。
 *
 * 为什么用聚焦而不是「最近改过的那条」：改标题 / 补验收也会更新账本，
 * 那些不意味着「现在在干这条」。没有聚焦就留空 → 不记产物，宁缺勿错。
 *
 * 2026-12-09：原来查的是「最近一条 doing」，状态收成 open/closed 之后那条路没了 ——
 * 聚焦是任务级的单值，语义正好是「这一轮在干这条」，而且在库里只有一行，不必再排序。
 */
function focusedUnitOf(db: DatabaseSync, roomId: string): string {
    const row = db.prepare('SELECT focus_unit FROM tasks WHERE id = ?').get(roomId) as
        | { focus_unit: string | null }
        | undefined;
    return row?.focus_unit ?? '';
}

export function openStore(file: string, options: OpenStoreOptions = {}): Store {
    // 埋点包在这**一处**（u34）：`db.ts` 里有 95 处 `prepare` + 9 处 `exec`，
    // 逐个埋要改近百处，而且以后新加的查询会默默漏掉。包的产物对调用方是透明的
    // （类型仍是 `DatabaseSync`），只有「慢查询多一根 `diy2.db` span」这一个行为差异。
    const db = instrumentDb(new DatabaseSync(file === ':memory:' ? ':memory:' : file), options.dbTracing);
    /**
     * 撞锁先等 5 秒，而不是当场报 `database is locked`（2026-12-10 用户报）。
     *
     * 缺省 `busy_timeout = 0`：同一份库只要还有**另一个写者**（另一个实例 / CLI / 迁移脚本），
     * 任何一次写就立刻失败，人看到的就是四个字的 SQLITE_BUSY —— 没说谁占着、也没重试。
     * 5 秒不是等「慢查询」，是等「对面一个短事务提交完」，与 `apps/diy2/src/cli/runs.ts`
     * 早已设置的 `busy_timeout = 5000` 同口径。
     */
    db.exec('PRAGMA busy_timeout = 5000');
    /*
     * WAL（用户 2026-12-10 裁）：读写不互相阻塞。
     *
     * 缺省的 rollback journal 里，「有人在写」会挡住所有人读，反过来也一样 ——
     * 第二个写者只能靠 `busy_timeout` 干等，等不到就是 `database is locked`。
     * WAL 下读不挡写、写不挡读，只剩「两个写者」这一种会真的撞。
     *
     * **代价（写在这里，免得下次有人踩）**：多出 `diy2.db-wal` / `-shm` 两个文件，
     * 且**不能只 `cp diy2.db` 备份** —— 未 checkpoint 的事务在 `-wal` 里，只拷主文件会丢数据。
     * 备份要么停实例，要么用 `sqlite3 diy2.db ".backup 目标"`（或 `VACUUM INTO`）。
     * `:memory:` 不支持 WAL，直接跳过。
     */
    if (file !== ':memory:') {
        try {
            db.exec('PRAGMA journal_mode = WAL');
        } catch {
            // 某些文件系统（网络盘）不支持 WAL：退回原模式也能跑，别把启动搞挂
        }
    }
    /**
     * 懒预编译的点查语句（见 `lastItemOfBot` / `lastFactOfOwner`）。
     * `db.prepare` 每次都会重新编译 SQL，而这两条在 `rooms.list` 里每次上百次 —— 留个句柄复用。
     */
    /** 已经念过 warn 的事件类型（每个 kind 只念一次） */
    const stmts: {
        lastItemOfBot?: StatementSync;
        lastFactOfOwner?: StatementSync;
        lastHumanChatAt?: StatementSync;
        domainIds?: StatementSync;
        itemRoomIds?: StatementSync;
        lastAtOfRoom?: StatementSync;
        unreadOfRoom?: StatementSync;
        deliveriesOfRoom?: StatementSync;
        saySeqOfRoom?: StatementSync;
    } = {};
    /**
     * 「要统计哪几个房间」——逐房间点查的循环源（见 `lastItemAtByRoom`）。
     *
     * 优先用调用方给的（`rooms.list` 手里就有），没有才自己找：
     * **域表（tasks / projects / flow_runs）∪ `entity_items` 里出现过的房间**。
     * 为什么要并上 items：历史上有 items 却没有域行的房间（迁移自检的 `orphan-entity-items`
     * 就是这个），只按域表循环会把它们静默漏掉。
     */
    const roomIdsOf = (hint?: readonly string[]): string[] => {
        if (hint !== undefined) return [...hint];
        // 房间全集 = 域表（任务 / 项目 / 工作流 run）∪ items 里出现过的房
        // （2026-12-11，u249：以前还有一张 `entities` 身份表，删掉之后域表就是全集）
        stmts.domainIds ??= db.prepare(
            'SELECT id FROM tasks UNION SELECT id FROM projects UNION SELECT id FROM flow_runs',
        );
        stmts.itemRoomIds ??= db.prepare('SELECT DISTINCT entity_id FROM entity_items');
        const ids = new Set<string>();
        for (const row of stmts.domainIds.all() as Array<{ id: string }>) ids.add(String(row.id));
        for (const row of stmts.itemRoomIds.all() as Array<{ entity_id: string }>) ids.add(String(row.entity_id));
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
    // 数据根 = 数据库所在目录（`<home>/diy2.db` → `<home>/tasks/...`）；内存库没有磁盘产物
    const dataRoot = file === ':memory:' ? undefined : dirname(resolve(file));
    // 2026-11-30：会话键从「房间 + bot」变成 **bot 一个**（跨房间连续），内存表也跟着单键
    const journalKey = (botId: string): string => botId;
    /**
     * 删房间：收拾**这个房间自己的那个 bot** 的会话。
     *
     * 注意语义：删的是「属于这个房间的 bot」（`bots.domain_id = roomId`）。
     * 会议室那种「把别人的 bot 拉进来」的房间不该删人家的会话 —— 那些 bot 的 domain 在别处。
     */
    /** 表 journal 的句柄缓存（见 `sessionJournal`；无状态，只保「同一 bot 同一对象」） */
    const tableJournals = new Map<string, SessionJournal>();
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
            if (readBotSessionState(db, botId) !== undefined) return;
            rows += insertSnapshotRows(botId, snapshot);
            bots += 1;
        });
        return { files, rows, bots };
    };
    /** 一份快照按顺序写成行（`in` / `out` / `note` 各归各的 kind） */
    const insertSnapshotRows = (botId: string, snapshot: JournalSnapshot): number => {
        let n = 0;
        for (const entry of snapshot.entries) {
            insertBotMessages(botId, entry.origin === 'public' ? 'in' : entry.origin === 'self' ? 'out' : 'note', [entry]);
            n += 1;
        }
        writeBotSessionState(db, botId, {
            turn: snapshot.turn,
            collapsed: snapshot.collapsed,
            ...(snapshot.closedTurnId === undefined ? {} : { closedTurnId: snapshot.closedTurnId }),
            logSeqs: snapshot.logSeqs,
            ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
            ...(snapshot.openTurnUsage === undefined ? {} : { openUsage: snapshot.openTurnUsage }),
        });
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
        if (readBotSessionState(db, botId) !== undefined) return;
        const snapshot = createSessionJournal(sessionJournalPath(dataRoot, botId), { readOnly: true }).load();
        if (snapshot === undefined) return;
        insertSnapshotRows(botId, snapshot);
    };
    const removeJournalsOfRoom = (roomId: string): void => {
        // 「这个房间自己的 bot」= `bots.domain_id = 本房间`。
        // 会议室那种「把别人的 bot 拉进来」的房间不该删人家的会话 —— 那些 bot 的 domain 在别处。
        const own = db.prepare('SELECT id FROM bots WHERE id = ?').all(roomId) as Array<{ id: string }>;
        for (const row of own) removeJournalsOfBot(row.id);
    };
    const removeJournalsOfBot = (botId: string): void => {
        db.prepare('DELETE FROM bot_messages WHERE bot_id = ?').run(botId);
        db.prepare('DELETE FROM bot_session_state WHERE bot_id = ?').run(botId);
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
            console.error(`[task-dir] ${(error as Error).message}`);
        }
    };
    // 域表用 ON DELETE CASCADE 挂在 entities 上；不打开这个 pragma 就只是注释
    db.exec('PRAGMA foreign_keys = ON');

    /**
     * 事务，**可重入**。
     *
     * 迁移器会给每个迁移包一层（保证「执行 + 记账」同进同退），而里面的写入路径
     * （writeTask / writeProject）平时自己也开事务 —— 已在事务里就直接跑，不撞 BEGIN。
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
        -- 角色：一种工作对象类型上的固定席位（见 docs/plans/2026-11-24-bot-role.md）。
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
        -- 未读计数（unreadByRoom）：按 (entity_id, type, role) 筛出 chat 再 GROUP BY。
        -- 没有这条索引 = 全表 3.5 万行逐行 json_extract（**实测 926ms**），而 rooms.list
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
        -- 需求板每次轮询都要把 source（「来自哪句人话」）解回原话，而 item 的 id 只在 json 里 ——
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
            summary TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            workspace TEXT,
            -- 只有两态（2026-12-06）：CHECK 与写入校验一起，让脏值根本落不了库
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
            closed_at INTEGER,
            pinned_at INTEGER,
            -- 现在聚焦的那条需求（task_units.id）；NULL = 没聚焦（2026-12-09）
            focus_unit TEXT,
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
        -- 任务的需求账本树（**不是实体**：不占 #号、不进侧栏、不进 entity_links）。
        -- 主键 (task_id, id)：id 只在同一 task 内唯一，人读短、agent 引用短。
        -- 2026-11-25 裁：只记「要做什么」，执行规划不落库（见 UnitRecord 注释）
        -- 2026-12-09 裁：**只有一级**（父子退役，parent_id 留作死列）；kind 列同样已退役
        --（代码不再读写，只保留 DEFAULT 'need' 以免老库写入报错，见 migration 019）
        CREATE TABLE IF NOT EXISTS task_units (
            task_id    TEXT NOT NULL,
            id         TEXT NOT NULL,
            kind       TEXT NOT NULL DEFAULT 'need',
            -- 怎么算完（逐条）：空串 = 旧形态没迁过 / 没写
            accept     TEXT NOT NULL DEFAULT '',
            -- 计划（怎么做）：与 requirement（要成什么）分工，2026-12-09 新增
            plan       TEXT NOT NULL DEFAULT '',
            -- 用户需求全文（2026-12-09）：卡片正面两行、展开看全 —— 也是这条唯一的名字
            requirement TEXT NOT NULL DEFAULT '',
            -- 验收（逐条 + 两个勾）：JSON 数组，形状 = FlowAcceptanceItem
            todos      TEXT NOT NULL DEFAULT '[]',
            -- 人的批注（JSON 数组）：只有人写、只有人收（2026-12-10）
            review_notes TEXT NOT NULL DEFAULT '[]',
            -- 批次标签（2026-12-12）：几条需求同属一片改动时给同一个短名，空串 = 没分批。
            -- **只是标签**，不是 2026-11-25 退役的「交付批次 / 排期」——不参与 ready/focus
            -- 的推导、不约束先后（焦点仍是任务级单值）。迁移 101。
            batch      TEXT NOT NULL DEFAULT '',
            -- 来自哪句人话（entity_items.id）：宿主按「本轮触发的那条消息」自动盖章
            source_message_id TEXT NOT NULL DEFAULT '',
            status     TEXT NOT NULL DEFAULT 'open',
            -- 谁在实现（bot / 工作流实例）；'' = 还没人领（2026-12-09 加）。账本只有一级，父子那套已退役
            owner      TEXT NOT NULL DEFAULT '',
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
            requirements TEXT NOT NULL DEFAULT '[]',
            plan         TEXT NOT NULL DEFAULT '',
            todos        TEXT NOT NULL DEFAULT '[]',
            accept       TEXT NOT NULL DEFAULT '',
            invariant    TEXT NOT NULL DEFAULT '',
            git          TEXT NOT NULL DEFAULT '{}',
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
        -- 工作流（2026-12-01）：定义是共享模板（steps = 每步 { id, instruction }，id 即 bot 名），
        -- 实例绑一个目标 + 模板快照 + 每步的 bot（步骤即 bot ⇒ 删/重建同名步骤不能把历史指向错人）。
        -- 建表语句与 migration 038 保持一致；新库走这里，老库走 038。
        CREATE TABLE IF NOT EXISTS workflow_templates (
            id         TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            steps      TEXT NOT NULL,
            builtin    INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        -- 旧引擎的两张表（workflow_templates / workflow_runs）由迁移 051 删除；
        -- 这里曾经还留着 workflow_runs 的建表语句 —— 建了又被 051 删，纯粹是历史残留（2026-12-12 清掉）。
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
        -- 账本变更档案（2026-12-12，u253）：每次 unit_add / unit_update / unit_drop 一行。
        --
        -- 以前也是事件（task.unit.*），读端只有 unit_history —— 而这本档案**属于账本**：
        -- 它答的是「这条需求改过什么」，一次按 task_id 查就够，没必要进事件流。
        CREATE TABLE IF NOT EXISTS unit_events (
            seq     INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            at      INTEGER NOT NULL,
            -- 完整事件名（task.unit.added / .updated / .dropped）；读端按自己需要截前缀
            event   TEXT NOT NULL,
            data    TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS unit_events_task ON unit_events(task_id, seq);
    `);
    };

    /*
     * `events` 的**写入口已经全部下线**（2026-12-12，u254）。
     *
     * 到这里为止，事件流里没有一件事是「只有它才存得住」的：
     *   · 日志 → `journal` 表（u252，迁移 094）
     *   · 账本变更档案 → `unit_events` 表（u253，迁移 095）
     *   · 提问 → `asks` 表（u242，迁移 090）
     *   · 投递终态 → `deliveries.state` 本来就是真源，事件只是它的第二份
     * 所以 `insertEvent` / `appendEvent` / 房内序号分配器（`room_seq` 的 MAX+1）一起退场；
     * 表本身**保留**（约 3600 行历史，只读），要查用 `eventsOf`（下面那个只读访问器）。
     * 判据（用户 2026-12-11）：「这条记录被删掉，哪个页面会坏？」——答不出来就不该再往里写。
     */

    /**
     * `bots` 表全部实例（一个领域对象一个）。
     *
     * 抽成局部函数是因为两个读路径都要它：`listBots()` 对外，`readMembers()` 要给成员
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
         * （与 `readMembers` 同一处理，见上面那段注释）。
         */
        const where = opts?.includeDeleted === true ? '' : ' WHERE deleted_at IS NULL';
        const rows = db
            .prepare(
                `SELECT id, type, model_key, color, instructions, reasoning_effort
                 FROM bots${where} ORDER BY type ASC, id ASC`,
            )
            .all() as Record<string, unknown>[];
        const text = (value: unknown): string | undefined =>
            typeof value === 'string' && value.trim() !== '' ? value : undefined;
        return rows.map((row) => {
            const modelKey = text(row['model_key']);
            const color = text(row['color']);
            const instructions = text(row['instructions']);
            const reasoningEffort = text(row['reasoning_effort']);
            return {
                id: String(row['id']),
                // u238：`bots.id` 就是领域 id —— `domainId` 与 `id` 同值，不再单独存一份
                domainType: String(row['type']),
                domainId: String(row['id']),
                ...(modelKey === undefined ? {} : { modelKey }),
                ...(color === undefined ? {} : { color }),
                ...(instructions === undefined ? {} : { instructions }),
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            };
        });
    };

    /**
     * roomId → members[]（`members()` 与 `listRooms()` 共用）。
     *
     * **从 `bots.domain_id` 派生**（2026-12-10，u235 步 D）：一个领域一个 bot、单 bot 私聊，
     * 所以「谁在这个房里」= 「哪个 bot 的 domain 是这个房」。不再有 `room_members` 那份拷贝。
     * 工作流房不在这里 —— 它的成员是 `flow_runs` 派生的（owner），宿主自己拼。
     */
    const readMembers = (): Record<string, RoomMember[]> => {
        // u238：`bots.id` 已经是领域 id，于是「谁在这个房」= 「这行 bot 的 id 就是这个房」
        // 顺序不参与判断（每个房间的数组只有一项），`created_at` 删掉后就不再排序了
        const rows = db.prepare('SELECT id FROM bots').all() as Array<{ id: string }>;
        const out: Record<string, RoomMember[]> = {};
        for (const row of rows) (out[row.id] ??= []).push({ botId: row.id });
        return out;
    };

    // ── 域表读写（saveTask / saveProject 与老库迁移共用）─────────────────

    /**
     * 老库搬家期补一行**身份**（`entities`）—— 只在「那张表此刻还在」时做。
     *
     * 为什么还留着这一手（2026-12-11，u249 删掉身份表之后）：老库的 `projects` / `tasks`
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
     * 以前这里查那张身份表；现在一个 id 只可能落在四个地方，按它们各自的真源问一遍：
     * `tasks` → task、`projects` → project、`flow_runs.id` → workflow、`bots` → bot（用它的 type）。
     * 四张表都不认 ⇒ 这个实体不存在（调用方原来也是这么用 `readEntity` 的）。
     *
     * 为什么不再维护一张「身份登记处」：它记的 `type` 与域表逐行相同（生产不一致 0 条），
     * 而一房一 bot 之后工作流房没有 bot 行 —— 想并进 bots 只能塞「没有 bot 的身份行」，
     * 等于换个名字把同一张表重造一遍（见 093-drop-entities）。
     */
    const readEntity = (id: string): EntityRecord | undefined => {
        const task = db.prepare('SELECT created_at FROM tasks WHERE id = ?').get(id) as { created_at: number } | undefined;
        if (task !== undefined) return { id, type: 'task', createdAt: Number(task.created_at) };
        const project = db.prepare('SELECT created_at FROM projects WHERE id = ?').get(id) as
            | { created_at: number }
            | undefined;
        if (project !== undefined) return { id, type: 'project', createdAt: Number(project.created_at) };
        const run = db.prepare('SELECT created_at FROM flow_runs WHERE id = ?').get(id) as
            | { created_at: number }
            | undefined;
        if (run !== undefined) return { id, type: 'workflow', createdAt: Number(run.created_at) };
        const bot = db.prepare('SELECT type FROM bots WHERE id = ?').get(id) as { type: string } | undefined;
        if (bot !== undefined) return { id, type: String(bot.type) };
        return undefined;
    };

    /** `blocks` 边是否已经从 start 走到 target（建边前用它挡环） */
    const blocksReaches = (start: string, target: string): boolean => {
        const seen = new Set<string>();
        const stack = [start];
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (current === target) return true;
            if (seen.has(current)) continue;
            seen.add(current);
            const rows = db
                .prepare("SELECT to_id FROM entity_links WHERE from_id = ? AND kind = 'blocks'")
                .all(current) as Array<Record<string, unknown>>;
            for (const row of rows) stack.push(String(row['to_id']));
        }
        return false;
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
    const allocateTaskNumber = (): number => {
        const row = db
            .prepare(
                "INSERT INTO counters (scope, next) VALUES ('task', 2) " +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get() as { n: number };
        return Number(row.n);
    };

    const readTaskRow = (row: Record<string, unknown>): TaskRecord => ({
        id: String(row['id']),
        number: Number(row['number']),
        title: String(row['title']),
        summary: String(row['summary']),
        body: String(row['body']),
        projectId: String(row['project_id']),
        workspace: row['workspace'] === null ? null : String(row['workspace']),
        status: String(row['status']),
        closedAt: row['closed_at'] === null ? null : Number(row['closed_at']),
        // `pinned_at` 可空（NULL = 没置顶），不是老库兜底：023 之后这一列一直在
        pinnedAt: typeof row['pinned_at'] === 'number' ? (row['pinned_at'] as number) : null,
        focusUnit:
            row['focus_unit'] === null || row['focus_unit'] === undefined || String(row['focus_unit']) === ''
                ? null
                : String(row['focus_unit']),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
    });

    const readProjectRow = (row: Record<string, unknown>): ProjectRecord => ({
        id: String(row['id']),
        name: String(row['name']),
        workspace: row['workspace'] === null ? null : String(row['workspace']),
        createdAt: Number(row['created_at']),
    });

    const readTask = (id: string): TaskRecord | undefined => {
        const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readTaskRow(row);
    };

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
const journalBotColumn = (): string => {
    return (
        db.prepare('PRAGMA table_info(journal)').all() as Array<{ name: string }>
    ).some((column) => column.name === 'bot_id')
        ? 'bot_id'
        : 'room_id';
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
 * `room / room_seq` → `from_bot_id / from_bot_seq`（`bot_id` 那一列是「谁的日志」，两回事）。
 *
 * 为什么不能写死新名字：迁移 **098**（把旧会话文件导进 `bot_messages`）跑在 100 **之前**，
 * 那一刻表还是老列名 —— 写死新名字会让「老库第一次打开」当场报
 * `no column named from_bot_id`（实测 `bot-messages.test.ts` 的 097/098 用例）。
 * 100 跑完之后这里永远命中新名字，两条分支各自都是对的。
 */
const botMessageColumns = (): { conversation: string; seq: string } => {
    const names = new Set(
        (db.prepare('PRAGMA table_info(bot_messages)').all() as Array<{ name: string }>).map((column) => column.name),
    );
    return names.has('from_bot_id')
        ? { conversation: 'from_bot_id', seq: 'from_bot_seq' }
        : { conversation: 'room', seq: 'room_seq' };
};

const insertBotMessages = (botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void => {
        if (entries.length === 0) return;
        /*
         * `INSERT OR IGNORE` + `(bot_id, source)` 的部分唯一索引 = **幂等**：
         * 崩溃重投 / 重启回放会把同一条 `in` 再喂一次，靠 source 挡住第二行。
         * `out` / `note` 的 source 是 NULL（部分索引不覆盖 NULL），所以不受影响。
         */
        const columns = botMessageColumns();
        const insert = db.prepare(
            `INSERT OR IGNORE INTO bot_messages (bot_id, at, turn, kind, source, ${columns.conversation}, ${columns.seq}, meta, message) ` +
                'VALUES (?,?,?,?,?,?,?,?,?)',
        );
        const at = Date.now();
        for (const entry of entries) {
            const source =
                kind !== 'in'
                    ? null
                    : (entry.messageId ??
                      (entry.room === undefined || entry.seq === undefined ? null : `${entry.room}:${entry.seq}`));
            insert.run(
                botId,
                at,
                entry.turn ?? null,
                kind,
                source,
                entry.room ?? null,
                entry.seq ?? null,
                metaOf(entry),
                JSON.stringify(entry.message ?? null),
            );
        }
    };

    // ── unit（任务私有的需求账本树）──────────────────────────
    //
    // 与 entity_links 是**两套结构**：实体关系图（task ↔ task，有外键）和任务内部的父子树。
    // 不复用 entity_links 是因为 unit 不是实体（无 identity 行 / 不进侧栏 / 不占 #号）——
    // 而 entity_links 有 `REFERENCES entities(id)` 外键。

    const readUnitRow = (row: Record<string, unknown>): UnitRecord => ({
        taskId: String(row['task_id']),
        id: String(row['id']),
        accept: row['accept'] === null || row['accept'] === undefined ? '' : String(row['accept']),
        plan: row['plan'] === null || row['plan'] === undefined ? '' : String(row['plan']),
        requirement: row['requirement'] === null || row['requirement'] === undefined ? '' : String(row['requirement']),
        todos: parseUnitTodos(row['todos']),
        reviewNotes: parseUnitReviewNotes(row['review_notes']),
        batch: row['batch'] === null || row['batch'] === undefined ? '' : String(row['batch']),
        source:
            row['source_message_id'] === null || row['source_message_id'] === undefined
                ? ''
                : String(row['source_message_id']),
        status: String(row['status']) as UnitStatus,
        number: Number(row['number'] ?? 0),
        owner: row['owner'] === null || row['owner'] === undefined ? '' : String(row['owner']),
        seq: Number(row['seq']),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
    });

    const readUnit = (taskId: string, unitId: string): UnitRecord | undefined => {
        const row = db.prepare('SELECT * FROM task_units WHERE task_id = ? AND id = ?').get(taskId, unitId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readUnitRow(row);
    };

    /**
     * 分配 unit id（`u1` / `u2`…）。scope 按 task 分开 —— 删掉的号**不会被后来者顶替**
     *（同 task 内 u3 永远是 u3），这也是「聊天里引用过的号还能对得上」的前提。
     */
    /** 任务内递增的**号**（`#3`）；scope 与 id 分开，号一旦发出永不回收 */
    const allocateUnitNumber = (taskId: string): number => {
        const row = db
            .prepare(
                'INSERT INTO counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`unitnum:${taskId}`) as { n: number };
        return Number(row.n);
    };

    const allocateUnitId = (taskId: string): string => {
        const row = db
            .prepare(
                'INSERT INTO counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`unit:${taskId}`) as { n: number };
        return `u${Number(row.n)}`;
    };

    const writeUnit = (unit: UnitInput): UnitRecord => {
        // 需求全文是这条工作唯一的名字：空串等于「没有这条工作」，不该被写进去。
        const explicitRequirement = unit.requirement;
        const requirement = (explicitRequirement ?? '').trim();
        if (!isUnitStatus(unit.status)) {
            throw new Error(`unit 状态不合法：${unit.status}（只有 ${UNIT_STATUSES.join(' / ')}）`);
        }
        const previous = unit.id === undefined ? undefined : readUnit(unit.taskId, unit.id);
        // 新建必须带需求：`requirement` 是这条工作唯一的名字，空串等于「没有这条工作」
        if (requirement === '' && previous === undefined) {
            throw new Error('unit 的 requirement（需求全文）不能为空');
        }
        // 显式给的 id 必须已存在 —— 除非调用方声明它就是新 key（`allowNewId`）。
        // 默认严格：`u<n>` 的「不回收」靠这条守住，随手传 id 不该悄悄建节点。
        if (unit.id !== undefined && previous === undefined) {
            if (unit.allowNewId !== true) {
                throw new Error(`unit 不存在：${unit.id}（新 unit 不要传 id，由 store 分配）`);
            }
            if (unit.id.trim() === '') throw new Error('unit 的 id 不能为空');
        }
        const now = Date.now();
        // seq 的作用域 = **整个任务**（2026-12-09 一级账本：没有父，也就没有「同父兄弟」这层）
        const nextSeq = (
            db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM task_units WHERE task_id = ?').get(unit.taskId) as {
                n: number;
            }
        ).n;
        const record: UnitRecord = {
            taskId: unit.taskId,
            // 号只在**新建**时分配；改标题/换挂点都不动它（否则「#3」会漂成别的需求）
            // 号用**计数器**分配（不是 `MAX(number)+1`）：删掉的号不能回收 ——
            // 「#3 是那条需求」这句话得永远成立，否则聊天里引用过的号会指到别人身上。
            number: previous?.number ?? allocateUnitNumber(unit.taskId),
            // id **与号同源**（`u3` ⇔ `#3`）：身份只有一个，显示由号承担（2026-12-01 用户裁：
            // 「迁移到 number 吧」）。测试/导入可以显式给 id（`allowNewId`），其余一律系统分配。
            id: previous?.id ?? unit.id ?? '',
            // 缺省沿用（改需求不该把已写好的验收口径抹掉）
            accept: unit.accept ?? previous?.accept ?? '',
            plan: unit.plan ?? previous?.plan ?? '',
            // 需求全文：显式给的优先，其次沿用库里的
            requirement: explicitRequirement ?? previous?.requirement ?? requirement,
            todos: unit.todos ?? previous?.todos ?? [],
            reviewNotes: unit.reviewNotes ?? previous?.reviewNotes ?? [],
            // 批次标签同理：只在显式给的时候覆盖（改一个 todo 不该把批次抹成「没分批」）
            batch: (unit.batch ?? previous?.batch ?? '').trim(),
            // 来源同理：只在显式给的时候覆盖（重跑一遍 unit_add 不会把来源抹成空）
            source: unit.source ?? previous?.source ?? '',
            status: unit.status,
            owner: unit.owner ?? previous?.owner ?? '',
            seq: previous === undefined ? Number(nextSeq) : previous.seq,
            createdAt: previous?.createdAt ?? unit.createdAt ?? now,
            updatedAt: unit.updatedAt ?? now,
        };
        record.id = record.id === '' ? `u${record.number}` : record.id;
        db.prepare(
            'INSERT INTO task_units (task_id, id, number, accept, plan, requirement, todos, review_notes, batch, source_message_id, status, owner, seq, created_at, updated_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
                // number 不进 UPDATE 子句：号是身份，不是可变属性
                'ON CONFLICT(task_id, id) DO UPDATE SET accept=?, plan=?, requirement=?, todos=?, review_notes=?, batch=?, source_message_id=?, status=?, owner=?, updated_at=?',
        ).run(
            record.taskId,
            record.id,
            record.number,
            record.accept,
            record.plan,
            record.requirement,
            JSON.stringify(record.todos),
            JSON.stringify(record.reviewNotes ?? []),
            record.batch,
            record.source,
            record.status,
            record.owner,
            record.seq,
            record.createdAt,
            record.updatedAt,
            record.accept,
            record.plan,
            record.requirement,
            JSON.stringify(record.todos),
            JSON.stringify(record.reviewNotes ?? []),
            record.batch,
            record.source,
            record.status,
            record.owner,
            record.updatedAt,
        );
        return record;
    };

    /** 删一条 unit（2026-12-09 起账本只有一级：没有子项要处理，删就是删这一条） */
    const dropUnit = (taskId: string, unitId: string): boolean => {
        const result = db.prepare('DELETE FROM task_units WHERE task_id = ? AND id = ?').run(taskId, unitId);
        return Number(result.changes) > 0;
    };

    // ── 当前工作包（task_batches）──────────────────────────────
    //
    // 为什么单开一套读写而不是继续用 `task_units.batch` 标签（2026-12-12 用户定）：
    // 批级内容（这批怎么做 / 统一的勾 / 一次验完的场景 / 跨条不变量 / worktree 与 PR）
    // 在标签模型里只能塞进某一条 unit，同一句话抄几份。

    /** `task_batches.requirements` 列：JSON 数组，**有序**（顺序就是做的先后） */
    const parseBatchRequirements = (value: unknown): string[] => {
        if (typeof value !== 'string' || value.trim() === '') return [];
        let raw: unknown;
        try {
            raw = JSON.parse(value);
        } catch {
            return [];
        }
        if (!Array.isArray(raw)) return [];
        return raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    };

    const parseBatchGit = (value: unknown): BatchGit => {
        const empty: BatchGit = { worktree: '', branch: '', pr: '' };
        if (typeof value !== 'string' || value.trim() === '') return empty;
        let raw: unknown;
        try {
            raw = JSON.parse(value);
        } catch {
            return empty;
        }
        if (typeof raw !== 'object' || raw === null) return empty;
        const row = raw as Record<string, unknown>;
        const pick = (key: string): string => (typeof row[key] === 'string' ? String(row[key]) : '');
        return { worktree: pick('worktree'), branch: pick('branch'), pr: pick('pr') };
    };

    const readBatchRow = (row: Record<string, unknown>): BatchRecord => ({
        taskId: String(row['task_id']),
        id: String(row['id']),
        title: String(row['title'] ?? ''),
        requirements: parseBatchRequirements(row['requirements']),
        plan: String(row['plan'] ?? ''),
        todos: parseUnitTodos(row['todos']),
        accept: String(row['accept'] ?? ''),
        invariant: String(row['invariant'] ?? ''),
        git: parseBatchGit(row['git']),
        status: String(row['status'] ?? 'active') as BatchStatus,
        createdAt: Number(row['created_at']),
        closedAt: row['closed_at'] === null || row['closed_at'] === undefined ? null : Number(row['closed_at']),
    });

    const readBatch = (taskId: string, batchId: string): BatchRecord | undefined => {
        const row = db.prepare('SELECT * FROM task_batches WHERE task_id = ? AND id = ?').get(taskId, batchId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readBatchRow(row);
    };

    /** 当前批（`status='active'`）：部分唯一索引保证最多一条 */
    const readActiveBatch = (taskId: string): BatchRecord | undefined => {
        const row = db
            .prepare("SELECT * FROM task_batches WHERE task_id = ? AND status = 'active' LIMIT 1")
            .get(taskId) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readBatchRow(row);
    };

    /** 批号（`1` / `2`…）：按任务递增，已关的号不回收（和 `#号` 同一个道理） */
    const allocateBatchId = (taskId: string): string => {
        const row = db
            .prepare(
                'INSERT INTO counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`batch:${taskId}`) as { n: number };
        return String(row.n);
    };

    /**
     * `requirements` 清洗：去空白 / 去重（保首次出现的顺序）/ 每一条都必须是这个任务里存在的 unit。
     *
     * 为何在这里校验而不是只在 RPC：开批的入口有好几条（工具 / RPC / 测试脚本），
     * 只挡一条就是只挡了 UI 那条。
     */
    const normalizeRequirements = (taskId: string, ids: readonly string[]): string[] => {
        const out: string[] = [];
        for (const raw of ids) {
            const id = raw.trim();
            if (id === '' || out.includes(id)) continue;
            if (readUnit(taskId, id) === undefined) throw new Error(`批次里引用了不存在的需求：${id}`);
            out.push(id);
        }
        return out;
    };

    const writeBatch = (input: BatchInput): BatchRecord => {
        const previous = input.id === undefined ? undefined : readBatch(input.taskId, input.id);
        if (input.id !== undefined && previous === undefined) {
            throw new Error(`批次不存在：${input.id}（开新的一批不要传 id）`);
        }
        const status = input.status ?? previous?.status ?? 'active';
        if (!isBatchStatus(status)) throw new Error(`批次状态不合法：${status}（只有 ${BATCH_STATUSES.join(' / ')}）`);
        // 一个任务同时只有一批：先给友好报错（索引是最后一道闸）
        if (status === 'active') {
            const other = readActiveBatch(input.taskId);
            if (other !== undefined && other.id !== previous?.id) {
                throw new Error(
                    `这个任务已经有当前批次「批 ${other.id} · ${other.title === '' ? other.requirements.length + ' 条' : other.title}」——` +
                        '先收批或关掉它，再开新的（同一任务不同时存在两批）',
                );
            }
        }
        const now = Date.now();
        const id = previous?.id ?? allocateBatchId(input.taskId);
        const record: BatchRecord = {
            taskId: input.taskId,
            id,
            title: input.title ?? previous?.title ?? '',
            requirements:
                input.requirements === undefined
                    ? previous?.requirements ?? []
                    : normalizeRequirements(input.taskId, input.requirements),
            plan: input.plan ?? previous?.plan ?? '',
            todos: input.todos ?? previous?.todos ?? [],
            accept: input.accept ?? previous?.accept ?? '',
            invariant: input.invariant ?? previous?.invariant ?? '',
            git: { ...(previous?.git ?? { worktree: '', branch: '', pr: '' }), ...(input.git ?? {}) },
            status,
            createdAt: previous?.createdAt ?? input.createdAt ?? now,
            closedAt:
                status === 'closed' ? input.closedAt ?? previous?.closedAt ?? now : null,
        };
        db.prepare(
            'INSERT INTO task_batches (task_id, id, title, requirements, plan, todos, accept, invariant, git, status, created_at, closed_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ' +
                'ON CONFLICT(task_id, id) DO UPDATE SET title=?, requirements=?, plan=?, todos=?, accept=?, ' +
                'invariant=?, git=?, status=?, closed_at=?',
        ).run(
            record.taskId,
            record.id,
            record.title,
            JSON.stringify(record.requirements),
            record.plan,
            JSON.stringify(record.todos),
            record.accept,
            record.invariant,
            JSON.stringify(record.git),
            record.status,
            record.createdAt,
            record.closedAt,
            record.title,
            JSON.stringify(record.requirements),
            record.plan,
            JSON.stringify(record.todos),
            record.accept,
            record.invariant,
            JSON.stringify(record.git),
            record.status,
            record.closedAt,
        );
        return record;
    };

    /** 找要操作的那一批：给了 id 用 id，没给就是当前批 */
    const batchOrThrow = (taskId: string, batchId?: string): BatchRecord => {
        const batch = batchId === undefined ? readActiveBatch(taskId) : readBatch(taskId, batchId);
        if (batch === undefined) {
            throw new Error(batchId === undefined ? '这个任务现在没有当前批次' : `批次不存在：${batchId}`);
        }
        return batch;
    };

    /**
     * 收批：todo 全勾的一批，一次把 requirements 里还 open 的都关掉，然后这批 `closed`。
     *
     * 没勾完就报错（不替 bot 勾 todo：那是「谁干的活」的证据）；关单条仍走人的 `units.accept`，
     * 收批只是把「点 N 次」变成「点 1 次」。关掉的条目里若有当前焦点，顺手清聚焦 ——
     * 否则会留下「聚焦到一条已关的卡」这种脏值。
     */
    const acceptBatchUnits = (taskId: string, batchId?: string): { batch: BatchRecord; closed: string[] } => {
        const batch = batchOrThrow(taskId, batchId);
        if (batch.status !== 'active') throw new Error(`批 ${batch.id} 已经收过了`);
        const pendingTodo = batch.todos.filter((todo) => !todo.done);
        if (pendingTodo.length > 0) {
            throw new Error(
                `批 ${batch.id} 还有 ${String(pendingTodo.length)} 项 todo 没勾完（「${pendingTodo[0]?.text ?? ''}」）——先勾完再收`,
            );
        }
        const closed: string[] = [];
        for (const unitId of batch.requirements) {
            const unit = readUnit(taskId, unitId);
            if (unit === undefined || unit.status === 'closed') continue;
            writeUnit({ ...unit, status: 'closed' });
            closed.push(unitId);
        }
        const focusRow = db.prepare('SELECT focus_unit FROM tasks WHERE id = ?').get(taskId) as
            | { focus_unit: string | null }
            | undefined;
        const focus = focusRow?.focus_unit ?? null;
        if (focus !== null && closed.includes(focus)) {
            db.prepare('UPDATE tasks SET focus_unit = NULL, updated_at = ? WHERE id = ?').run(Date.now(), taskId);
        }
        const next = writeBatch({ taskId, id: batch.id, status: 'closed', closedAt: Date.now() });
        return { batch: next, closed };
    };

    const dropBatchRequirementUnit = (taskId: string, unitId: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        if (!batch.requirements.includes(unitId)) throw new Error(`${unitId} 不在批 ${batch.id} 里`);
        return writeBatch({
            taskId,
            id: batch.id,
            requirements: batch.requirements.filter((id) => id !== unitId),
        });
    };

    /** 内容是否真的变了（changed 才盖 updated_at、才重写 task.md） */
    const sameTaskContent = (a: TaskRecord, b: TaskRecord): boolean =>
        a.title === b.title &&
        a.summary === b.summary &&
        a.body === b.body &&
        a.projectId === b.projectId &&
        a.workspace === b.workspace &&
        a.status === b.status &&
        a.closedAt === b.closedAt &&
        // 置顶也算内容：不改这里的话，pin 落库后 `updatedAt` 不动（看着像没生效），
        // 而且启动重存时的「没变就不写」会把刚 pin 的那次静默跳过。
        a.pinnedAt === b.pinnedAt &&
        // 聚焦同理：换聚焦是这一轮真正发生的事，不该被「内容没变」吞掉
        a.focusUnit === b.focusUnit;

    const writeTask = (task: TaskInput): TaskRecord => {
        // 归属是硬约束（2026-12-02）：没有项目就不成一个任务。
        // 校验放在这条写入路径上，而不是 RPC —— 老库搬家 / 迁移回填 / seed / 测试脚本
        // 全都走 writeTask；只放在 rooms.create 里就是只挡了 UI 那一条，其余照样能造出孤儿。
        // 类型上 projectId 已经不是可空，但**运行时**还有别的入口：老调用方传 undefined、
        // JSON 里少这个键、JS 调用点绕过类型检查。所以照样判 —— 这里判的是「值对不对」，
        // 不是「类型对不对」；少了它就会变成 `bind undefined` 那种看不出因果的底层错。
        const projectId = task.projectId;
        if (typeof projectId !== 'string' || projectId === '') {
            throw new Error(`任务「${task.title}」没有所属项目：projectId 必填（侧栏按它分组，缺了等于隐身）`);
        }
        if (db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(projectId) === undefined) {
            throw new Error(`任务「${task.title}」的 projectId「${projectId}」不存在：不能挂在已删或不存在的项目下`);
        }
        const status = task.status;
        if (!TASK_STATUS_SET.has(status)) {
            // 只认 open / closed：归一留给**迁移**（LEGACY_TASK_STATUS），不留给写入
            throw new Error(`任务「${task.title}」的 status「${status}」不是合法值（只认 ${TASK_STATUSES.join(' / ')}）`);
        }
        const previous = readTask(task.id);
        const createdAt = previous?.createdAt ?? task.createdAt ?? Date.now();
        const number = previous?.number ?? task.number ?? allocateTaskNumber();

        const draft: TaskRecord = {
            ...task,
            projectId,
            status,
            number,
            createdAt,
            // 归一成 `number | null`：调用方不给就是「没置顶」（undefined），
            // 不归一的话 `sameTaskContent` 会把 undefined ≠ null 当成内容变化、白盖一次 updatedAt
            pinnedAt: task.pinnedAt ?? null,
            focusUnit: task.focusUnit ?? null,
            updatedAt: task.updatedAt ?? Date.now(),
        };
        // 启动时会把所有任务重存一遍：内容没变就不该盖「最后更新」、也不该重写文件
        const changed = previous === undefined || !sameTaskContent(previous, draft);
        const updatedAt = changed ? draft.updatedAt : previous.updatedAt;
        const record: TaskRecord = { ...draft, updatedAt };

        transaction(() => {
            // 同 writeProject：老库搬家期补一行身份（新库里没有那张表，直接跳过）
            writeLegacyIdentity(task.id, 'task', createdAt);
            db.prepare(
                'INSERT INTO tasks (id, number, title, summary, body, project_id, workspace, status, closed_at, pinned_at, focus_unit, created_at, updated_at) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
                    'title=excluded.title, summary=excluded.summary, body=excluded.body, project_id=excluded.project_id, ' +
                    'workspace=excluded.workspace, status=excluded.status, closed_at=excluded.closed_at, ' +
                    'pinned_at=excluded.pinned_at, focus_unit=excluded.focus_unit, updated_at=excluded.updated_at',
            ).run(
                task.id,
                number,
                task.title,
                task.summary,
                task.body,
                projectId,
                task.workspace ?? null,
                task.status,
                task.closedAt ?? null,
                task.pinnedAt ?? null,
                task.focusUnit ?? null,
                createdAt,
                updatedAt,
            );
        });
        // 导出物：task.md（DB 仍是真源；文件失败只记日志）
        if (changed && dataRoot !== undefined) mirror(() => writeTaskDoc(dataRoot, record));
        return record;
    };

    const writeProject = (project: ProjectInput): ProjectRecord => {
        const existing = db.prepare('SELECT created_at FROM projects WHERE id = ?').get(project.id) as
            | { created_at: number }
            | undefined;
        const createdAt = existing?.created_at ?? project.createdAt ?? Date.now();

        transaction(() => {
            // 老库的外键还指着 `entities`（093 才删它）—— 搬家期先补身份，新库里这句是空操作
            writeLegacyIdentity(project.id, 'project', createdAt);
            db.prepare(
                'INSERT INTO projects (id, name, workspace, created_at) VALUES (?,?,?,?) ' +
                    'ON CONFLICT(id) DO UPDATE SET name=excluded.name, workspace=excluded.workspace',
            ).run(project.id, project.name, project.workspace ?? null, createdAt);
        });
        return { ...project, createdAt };
    };

    /**
     * 老库搬家：`rooms.data.status` → 两态。
     *
     * 这一趟是**归一唯一的地方**（写入路径只认两态，见 `writeTask`）：历史三态按
     * `LEGACY_TASK_STATUS` 折，空值当 open —— 这两种都是「有明确答案的转换」。
     * 折不动的是真脏值（手改库 / 别的脚本写进来的），落 open 但**念出来**：
     * 静默把一个不认识的词变成 open，等于把数据问题做成常态。
     */
    const normalizeLegacyStatus = (id: string, raw: string, name: string): TaskStatus => {
        if (raw === '') return 'open';
        const mapped = LEGACY_TASK_STATUS[raw];
        if (mapped !== undefined) return mapped;
        if (TASK_STATUS_SET.has(raw)) return raw as TaskStatus;
        console.error(`[migrate] 任务 ${id}「${name}」的 status「${raw}」不是合法值 → open`);
        return 'open';
    };

    /**
     * 收容项目（`proj:unsorted`）：只在老数据没有归属时临时落脚，不是日常兑底。
     * 常量定义在 @diy-agent/migration —— 迁移 039 也用同一个 id，两处不能各拼一份。
     */
    const ensureRehouseProject = (): string => {
        if (db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(REHOUSE_PROJECT.id) === undefined) {
            writeProject({ id: REHOUSE_PROJECT.id, name: REHOUSE_PROJECT.name, workspace: null, createdAt: Date.now() });
        }
        return REHOUSE_PROJECT.id;
    };

    /**
     * 老库迁移：rooms（一个 data JSON 袋子）→ entities + tasks / projects。
     *
     * 幂等：逐行 upsert，编号沿用已有行；全部成功后才把 rooms 改名成备份表。
     * 中途抛错则 rooms 原样留着，下次启动重试 —— 不会出现「一半搬完、入口全丢」。
     */
    const migrateLegacyRooms = (): void => {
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

        // 两趟而不是一趟：`writeTask` 现在要求 projectId 指向一个**已存在**的项目，
        // 而老库按 created_at 排队时任务可能排在它的项目前面（历史数据没这个顺序保证）。
        // 先把项目全部落地，再搬任务 —— 否则一次顺序不合就整库搬不动。
        for (const row of rows) {
            if (String(row['type']) !== 'project') continue;
            const data = dataOf(row);
            writeProject({
                id: String(row['id']),
                name: String(row['name']),
                workspace: typeof data['dir'] === 'string' ? data['dir'] : null,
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
                    console.error(
                        `[migrate] 任务 ${id}「${String(row['name'])}」的 projectId「${declared}」不存在 → ${REHOUSE_PROJECT.name}`,
                    );
                }
                writeTask({
                    id,
                    title: String(row['name']),
                    summary: text('desc'),
                    body: text('body'),
                    projectId: alive ? declared : ensureRehouseProject(),
                    workspace: text('dir') || null,
                    // 老库的 data.status 可能是三态 / 脏值：搬家的这一趟负责归一，
                    // 归不了就落 open 并**念出来**（写入路径已经只认两态，脏值进不去）
                    status: normalizeLegacyStatus(id, rawStatus, String(row['name'])),
                    closedAt: typeof data['closedAt'] === 'number' ? data['closedAt'] : null,
                    pinnedAt: typeof data['pinnedAt'] === 'number' ? data['pinnedAt'] : null,
                    // 老 rooms 没有聚焦这一维；老库里的「doing」由 065 折算成聚焦指针
                    focusUnit: null,
                    createdAt,
                    // 历史任务没有「最后改动」概念：用创建时刻兜，别让迁移当天变成全员更新
                    updatedAt: createdAt,
                });
            } else {
                /*
                 * 历史上有过其它类型（stock / 插件容器）：**不进任何域表，也不再留身份行**
                 * （2026-12-11，u249：`entities` 已删）。这类房间今天没有任何读端 ——
                 * `listRooms()` 只从 projects / tasks / flow_runs 拼 —— 所以留一行身份
                 * 唯一的作用是让「它存在」这件事有个地方可查，而那件事已经没人问。
                 */
                console.error(`[migrate] 跳过非任务 / 项目的老房间 ${id}（type=${type}）：没有域表可落`);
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

        const defaultName = (type: string): string =>
            ({ project: '项目助手', task: '任务助手' })[type] ?? `${type} 助手`;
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
                        console.error(
                            `[bot-role] 合并会话：${from} → ${to}，丢掉 ${String(dropped)} 份旧快照（同容器重复）`,
                        );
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
     * `tasks` / `projects` 的 model_key 曾是「建容器时把默认模型写死一份」，于是角色级改动
     * 永远被它盖住（UI 显示角色级、执行读房间级）。这里把列直接删掉（SQLite ≥ 3.35）；
     * 删不动（老版本 / 被索引引用）就清空 —— 代码已经不再读写它，留着只是噪音。
     */
    // ── 跑迁移（2026-11-27 重构）───────────────────────────────────────
    // 编排全在 `./migrations/`：一个迁移一个文件、顺序 = 数组顺序、记账表 = schema_migrations。
    // 这里只提供「迁移允许用到的能力面」—— 纯库操作 + 三个必须走 store 语义的搬家
    // （老房间搬迁要分配任务编号、折 bots 要重写会话 / 消息、老日志要落事件流）。
    const runtime: MigrationRuntime = {
        db,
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
        // 留档名 = `<表>_v0`（2026-12-11 修：以前传的是 `'v0'`，迁移里一旦调用就把表改名成一个叫
        // `v0` 的表 —— `types.ts` 的契约本来就是「改名成 `<table>_v0`」，这里补齐）
        renameToBackup: (table: string): void => renameToBackup(table, `${table}_v0`),
        createSchema,
        legacyRooms: (): void => migrateLegacyRooms(),
        foldBots: (): void => migrateBots(),
        legacyJournal: (): void => migrateJournal(),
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
            collapseRoomKey: (roomId, botId) =>
                dataRoot === undefined
                    ? { renamed: 0, dropped: 0 }
                    : collapseRoomPrefixedJournal(dataRoot, roomId, botId),
            renameBotKeyInRoom: (roomId, fromBotId, toBotId) => {
                moveBotMessages(fromBotId, toBotId);
                return dataRoot === undefined
                    ? { renamed: 0, dropped: 0 }
                    : renameSessionJournalInRoom(dataRoot, roomId, fromBotId, toBotId);
            },
            // u238：bot 本身换了 id（`bots.id` 换成领域 id）→ 会话文件改名，正文不动
            renameBotId: (fromBotId, toBotId) => {
                moveBotMessages(fromBotId, toBotId);
                return dataRoot === undefined
                    ? { renamed: 0 }
                    : renameSessionJournalFile(dataRoot, fromBotId, toBotId);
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
                        JSON.stringify(
                            Object.fromEntries(
                                legacyBots.map((botId) => [
                                    safeName(botId),
                                    botId,
                                ]),
                            ),
                        ),
                        'utf8',
                    );
                }
                for (const botId of legacyBots) importSessionOf(botId);
                return stats;
            },
            verify: () =>
                dataRoot === undefined ? { ok: '内存库无会话文件', problems: [] } : verifySessionStorage(db, dataRoot),
        },
        log: (message: string): void => console.error(`[migrate] ${message}`),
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
         * 取 `tasks`：它是最早由 003 建出来的域表之一，老库一定有。
         */
        const fresh = !runtime.hasTable('tasks');
        if (pending.length > 0 && !fresh) {
            try {
                const backup = backupBeforeMigrate(file);
                backupDir = backup?.dir;
                if (backup !== undefined) {
                    console.error(
                        `[migrate] 跑 ${String(pending.length)} 条迁移前已备份：${backup.dir}（DB ${(backup.dbBytes / 1048576).toFixed(1)}MB` +
                            (backup.sessionsBytes > 0
                                ? ` + sessions ${(backup.sessionsBytes / 1048576).toFixed(1)}MB`
                                : '') +
                            '）',
                    );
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
                console.error(`[migrate] 迁移失败，已回滚到备份：${backupDir}`);
            } catch (restoreError) {
                console.error(
                    `[migrate] 迁移失败且回滚失败（备份在 ${backupDir}）：${
                        restoreError instanceof Error ? restoreError.message : String(restoreError)
                    }`,
                );
            }
        }
        throw error;
    }
    // 启动日志报一句「库版本」：出问题时第一眼看的就是它（没跑东西就不啰嗦）
    if (migrationRun.ran.length > 0) {
        console.error(
            `[migrate] 库版本 ${String(migrationRun.total)} 条已就位；本次跑了 ${String(migrationRun.ran.length)} 条：${migrationRun.ran.join(', ')}`,
        );
    }
    // 迁移跑完**自检**（2026-11-27）：步骤 done ≠ 库是对的。孤儿引用 / 行数对不上在这里爆，
    // 而不是等某个读路径撞上变成 500。判据见 ./verify-migrations.ts（error 拦启动，warn 只报）。
    const findings = verifyDatabase(runtime);
    if (findings.length > 0) {
        const hard = findings.filter((item) => item.level === 'error');
        const detail = describeFindings(findings);
        console.error(`[migrate] 迁移后自检：${detail}`);
        report({ id: 'verify', title: '迁移后自检', state: hard.length > 0 ? 'failed' : 'done', note: detail });
        if (hard.length > 0) {
            throw Object.assign(new Error(`迁移后自检未通过：${detail}`), { code: 'migration/verify-failed' });
        }
    }

    // 会话存储迁移（024）在 applyMigrations 里跑：文件 IO 由本 runtime 提供。
    // 这里**不再**隐式迁移 —— 迁移页负责备份 / 校验 / 失败回滚，启动路径不再偷跑。

    // 旧工作流模板表已删（迁移 051）：新版 flow 用内置阶段模板（`server/flow.ts` 的 BUILTIN_FLOWS）

    return {
        db,
        ensureBot(domainType: string, domainId: string): string {
            const found = db
                /*
                 * 只找活的（059）：软删过的 bot 不能因为「同 domain 又需要一个」就被神秘地复活 ——
                 * 复活是显式动作（`restoreBot`），由知道房间成员该怎么恢复的调用方发起。
                 */
                .prepare('SELECT id FROM bots WHERE id = ? AND deleted_at IS NULL LIMIT 1')
                .get(domainId) as { id: string } | undefined;
            if (found !== undefined) return found.id;

            /*
             * u238：**bot id 就是领域 id**（用户 2026-12-10 裁的 B 形态）——
             * 被 items / events / deliveries / 会话文件引用的那个 id 本来就是领域 id，
             * 于是这里不再拼 `bot-<domainId>`，直接用它。
             */
            const botId = domainId;
            /*
             * 建 bot 时可能撞上一条**软删的老记录**（`id` = `bot-<domainId>` 是拼出来的，同一个
             * domain 永远拼出同一个 id）。单纯 `INSERT OR IGNORE` 会把它忽略，然后 `return botId`
             * 返回一个**仍然 deleted_at 非空**的 id —— 调用方拿到一个死的 bot 还以为捡到了。
             *
             * 所以两条都做：有旧记录就复活（清 deleted_at），没有就插。复活而不是换 id，是为了
             * 接回它的 session 历史（那是按 botId 索引的）。
             *
             * 2026-12-09：出厂值（颜色 / 人格）在建这一刻就写进本行 —— 没有模板可继承了。
             */
            const traits = defaultBotTraitsOf(domainType);
            /*
             * 2026-12-11（u249）：身份行没了 —— `bots.type` 就是「这个 id 属于哪种领域」，
             * 一行表达两件事（它是 bot、它的领域是什么），不再需要先写一张 `entities`。
             * 099 之后没有 `created_at`（零读端）：建这一刻不再记时刻。
             */
            db.prepare('INSERT OR IGNORE INTO bots (id, type, color, instructions) VALUES (?,?,?,?)').run(
                botId,
                domainType,
                traits.color,
                traits.instructions,
            );
            db.prepare('UPDATE bots SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(botId);
            return botId;
        },
        listBots(): BotRow[] {
            return readBots();
        },
        softDeleteBot(botId: string): boolean {
            const result = db
                .prepare('UPDATE bots SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
                .run(Date.now(), botId);
            /*
             * 不用再同步成员表（2026-12-10，u235 步 D）：成员是 `bots.domain_id` 派生的，
             * 且 `readBots()` 默认只读存活行 —— 打了 `deleted_at` 就从 @ 列表里消失了。
             * 以前这里还得 `DELETE FROM room_members`，正是「两份真源要手动对齐」的现场。
             */
            return result.changes > 0;
        },
        restoreBot(botId: string): boolean {
            const result = db.prepare('UPDATE bots SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(botId);
            return result.changes > 0;
        },
        setBotModel(botId: string, modelKey: string | null, reasoningEffort?: string | null): void {
            db.prepare('UPDATE bots SET model_key = ? WHERE id = ?').run(
                modelKey === null || modelKey.trim() === '' ? null : modelKey.trim(),
                botId,
            );
            // effort 不传 = 不动（模型 chip 与 effort chip 各自只改自己那个）
            if (reasoningEffort !== undefined) {
                db.prepare('UPDATE bots SET reasoning_effort = ? WHERE id = ?').run(
                    reasoningEffort === null || reasoningEffort.trim() === '' ? null : reasoningEffort.trim(),
                    botId,
                );
            }
        },
        appendItem(roomId: string, item: Item): Item {
            const result = db
                .prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)')
                .run(roomId, JSON.stringify(item), item.at);
            const saved = { ...item, seq: Number(result.lastInsertRowid) };
            // 产物识别：人与 agent 说的话里出现的地址 / 文档路径，自动挂到「这一轮在做的那条需求」名下。
            // **必须 best-effort** —— 识别只值一条附注，绝不能因为它把消息本身弄丢。
            try {
                const text = textOfItem(item);
                // 2026-11-30 用户裁：「全局产物是不是考虑去掉，必须属于一个目标，不然越来越多」——
                // 所以**定不出归属就不记**：一批没有主人的地址只会把清单撑大，谁也不会去清理。
                // 归属 = 任务的聚焦指针（`focus_unit`）；没有就跳过（agent 可以事后用 `work_artifact` 显式挂）。
                const unitId = text === '' ? '' : focusedUnitOf(db, roomId);
                if (unitId !== '') {
                    recordArtifacts(db, {
                        entityId: roomId,
                        unitId,
                        messageId: item.id,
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
        listArtifacts(roomId: string, unitId?: string): Artifact[] {
            return listArtifactsFromDb(db, { entityId: roomId, ...(unitId === undefined ? {} : { unitId }) });
        },
        flowRunOf(id) {
            const row = db.prepare('SELECT * FROM flow_runs WHERE id = ?').get(id) as
                | Record<string, unknown>
                | undefined;
            return row === undefined ? undefined : flowRunOfRow(row);
        },
        flowRunByRoom(roomId) {
            const row = db.prepare('SELECT * FROM flow_runs WHERE id = ?').get(roomId) as
                | Record<string, unknown>
                | undefined;
            return row === undefined ? undefined : flowRunOfRow(row);
        },
        listActiveFlowRuns() {
            const rows = db
                .prepare("SELECT * FROM flow_runs WHERE status = 'running' ORDER BY updated_at DESC")
                .all() as Record<string, unknown>[];
            return rows.map(flowRunOfRow);
        },
        listFlowRunsOfOwner(ownerType, ownerId) {
            /*
             * 按**归属**查（2026-12-05）：项目页也要有工作流列表，不能只按 task_id。
             *
             * 为什么带着 `owner_type='task' AND owner_id = ?` 这一支：2026-12-05 之前
             * `flow.start` 不传 owner 时无条件当成 task，于是**项目发起的 run 存成了
             * owner_type='task' + 项目 id**。那批历史数据不修就得靠这条兼容读出来
             * ——否则用户「以前跑的那条」永远在界面上看不到（他正是这么报的）。
             * 新写入已经按真实实体类型推导（`flow.ts` 的 `ownerTypeOf`），不再产生新的脏行。
             */
            const rows = db
                .prepare(
                    'SELECT * FROM flow_runs WHERE owner_id = ? AND (owner_type = ? OR owner_type = \'task\') ORDER BY updated_at DESC',
                )
                .all(ownerId, ownerType) as Record<string, unknown>[];
            return rows.map(flowRunOfRow);
        },
        listFlowSpecs() {
            const rows = db
                .prepare('SELECT * FROM flow_specs ORDER BY builtin DESC, id ASC')
                .all() as Record<string, unknown>[];
            return rows.map(flowSpecOfRow);
        },

        flowSpecOf(id) {
            const row = db.prepare('SELECT * FROM flow_specs WHERE id = ?').get(id) as
                | Record<string, unknown>
                | undefined;
            return row === undefined ? undefined : flowSpecOfRow(row);
        },
        saveFlowSpec(input, options) {
            const now = Date.now();
            const before = this.flowSpecOf(input.id);
            const builtin = options?.builtin ?? before?.builtin ?? false;
            if (before === undefined) {
                db.prepare(
                    `INSERT INTO flow_specs (id, name, stages, builtin, version, created_at, updated_at)
                     VALUES (?,?,?,?,1,?,?)`,
                ).run(input.id, input.name, JSON.stringify(input.stages), builtin ? 1 : 0, now, now);
            } else {
                // version 自增：推送时用它比对「对方是不是已经最新」（u152）
                db.prepare('UPDATE flow_specs SET name=?, stages=?, version=version+1, updated_at=? WHERE id=?').run(
                    input.name,
                    JSON.stringify(input.stages),
                    now,
                    input.id,
                );
            }
            const saved = this.flowSpecOf(input.id);
            if (saved === undefined) throw new Error(`spec ${input.id} 保存后读不回来`);
            return saved;
        },
        dropFlowSpec(id) {
            const existing = this.flowSpecOf(id);
            if (existing === undefined) return false;
            if (existing.builtin) return false; // 内置的能改不能删
            db.prepare('DELETE FROM flow_specs WHERE id = ?').run(id);
            return true;
        },
        saveFlowRun(run) {
            db.prepare(
                `INSERT INTO flow_runs
                   -- 列名仍叫 template_id：改列名要新开一条迁移，而「名字只给人看」
                   -- 的价值不值得再动一次表结构。语义以 FlowRun.specId 为准。
                   (id, owner_type, owner_id, title, template_id, spec_version, stages, current_stage, status, reason, gear,
                    doc, acceptance, history, bot_id, round, created_at, updated_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                 -- ★ 这份 SET 列表是**手写的第二份字段表**：上面 INSERT 的列 +（除 id/created_at 外）
                 -- 这里都得出现，否则「改了字段但重存后没变」—— 加 spec_version 时就是这么漏的：
                 -- 推送改了内存里的 run、写库时 SET 里没有它，库里永远停在旧版本。
                 -- 漏 template_id 同样致命（推送换了 spec 但库里还是旧的）。
                 ON CONFLICT(id) DO UPDATE SET
                   title=excluded.title, template_id=excluded.template_id,
                   spec_version=excluded.spec_version,
                   stages=excluded.stages, current_stage=excluded.current_stage,
                   status=excluded.status, reason=excluded.reason, gear=excluded.gear,
                   doc=excluded.doc, acceptance=excluded.acceptance,
                   history=excluded.history, bot_id=excluded.bot_id,
                   round=excluded.round, updated_at=excluded.updated_at`,
            ).run(
                run.id,
                run.ownerType,
                run.ownerId,
                run.title,
                run.specId,
                run.specVersion,
                JSON.stringify(run.stages),
                run.currentStage,
                run.status,
                run.reason,
                run.gear,
                run.doc,
                JSON.stringify(run.acceptance),
                JSON.stringify(run.history),
                run.botId,
                run.round,
                run.createdAt,
                run.updatedAt,
            );
        },
        listFlowStepRuns(runId) {
            const rows = db
                .prepare('SELECT * FROM flow_step_runs WHERE run_id = ? ORDER BY created_at ASC')
                .all(runId) as Record<string, unknown>[];
            return rows.map(flowStepRunOfRow);
        },
        saveFlowStepRun(input) {
            db.prepare(
                `INSERT INTO flow_step_runs (id, run_id, stage, status, output, input, created_at, updated_at, finished_at)
                 VALUES (?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET
                   status=excluded.status, output=excluded.output, input=excluded.input,
                   updated_at=excluded.updated_at, finished_at=excluded.finished_at`,
            ).run(
                input.id,
                input.runId,
                input.stage,
                input.status,
                input.output === undefined ? null : JSON.stringify(input.output),
                input.input,
                input.createdAt,
                input.updatedAt,
                input.finishedAt,
            );
        },
        attachArtifact(roomId, input) {
            return attachArtifactInDb(db, {
                entityId: roomId,
                url: input.url,
                ...(input.kind === undefined ? {} : { kind: input.kind }),
                ...(input.label === undefined ? {} : { label: input.label }),
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.unitId === undefined ? {} : { unitId: input.unitId }),
                newId: newEntityId,
            });
        },
        updateArtifact(roomId, input) {
            return updateArtifactInDb(db, { entityId: roomId, ...input }) > 0;
        },
        dropArtifact(roomId, url) {
            return dropArtifactInDb(db, { entityId: roomId, url }) > 0;
        },
        setArtifactStatus(roomId: string, url: string, status: 'live' | 'gone'): void {
            setArtifactStatusInDb(db, { entityId: roomId, url, status });
        },
        appendJournal(
            roomId: string,
            input: { kind: JournalKind; text: string; at?: number; unit?: string },
        ): JournalEntry {
            const at = input.at ?? Date.now();
            const unit = input.unit === undefined || input.unit === '' ? undefined : input.unit;
            /*
             * 直接写 `journal` 表（2026-12-12，u252）。以前这一步是 `insertEvent({event:'journal'})`，
             * 而读端要的只是「这个房记过哪几条」—— 让内容走一遍事件流的形状（JSON data + 
             * 房内序号）没有任何人受益（`room_seq` 只服务会话水位，日志不参与）。
             */
            const result = db
                .prepare(
                    `INSERT INTO journal (${journalBotColumn()}, at, kind, text, unit) VALUES (?,?,?,?,?)`,
                )
                .run(roomId, at, input.kind, input.text, unit ?? null);
            const seq = Number(result.lastInsertRowid);
            const entry: JournalEntry = {
                seq,
                at,
                kind: input.kind,
                text: input.text,
                ...(unit === undefined ? {} : { unit }),
            };
            // 任务的日志同时追加到 <任务目录>/journal.jsonl（append-only 的天然形状）
            const task = dataRoot === undefined ? undefined : readTask(roomId);
            if (dataRoot !== undefined && task !== undefined) mirror(() => appendJournalLine(dataRoot, task, entry));
            return entry;
        },
        appendUnitEvent(input: { taskId: string; event: string; data: unknown; at?: number }): number {
            const result = db
                .prepare('INSERT INTO unit_events (task_id, at, event, data) VALUES (?,?,?,?)')
                .run(input.taskId, input.at ?? Date.now(), input.event, JSON.stringify(input.data ?? {}));
            return Number(result.lastInsertRowid);
        },
        unitEventsOf(taskId: string, limit = 30) {
            const rows = db
                .prepare('SELECT seq, at, event, data FROM unit_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?')
                .all(taskId, limit) as Array<Record<string, unknown>>;
            return rows.map((row) => {
                let data: unknown = {};
                try {
                    data = JSON.parse(String(row['data']));
                } catch {
                    /* 坏 data 不该让整串档案读不出来 */
                }
                return { seq: Number(row['seq']), at: Number(row['at']), event: String(row['event']), data };
            });
        },
        eventsOf(subject: string, prefix = '', limit = 50) {
            // prefix 直接当 LIKE 前缀用（内部调用方只传固定串，不拼不可信输入）
            const rows = (
                prefix === ''
                    ? db
                          .prepare(
                              'SELECT seq, room_seq, at, event, data FROM events WHERE subject = ? ' +
                                  'ORDER BY seq DESC LIMIT ?',
                          )
                          .all(subject, limit)
                    : db
                          .prepare(
                              'SELECT seq, room_seq, at, event, data FROM events WHERE subject = ? AND event LIKE ? ' +
                                  'ORDER BY seq DESC LIMIT ?',
                          )
                          .all(subject, `${prefix}%`, limit)
            ) as Array<Record<string, unknown>>;
            return rows.map((row) => {
                let data: unknown = {};
                try {
                    data = JSON.parse(String(row['data']));
                } catch {
                    /* 坏 data 不该让整串事件读不出来 */
                }
                return {
                    seq: Number(row['seq']),
                    roomSeq: Number(row['room_seq']),
                    at: Number(row['at']),
                    event: String(row['event']),
                    data,
                };
            });
        },
        journalOf(roomId: string, limit = 24): JournalEntry[] {
            /*
             * 读 `journal` 表（2026-12-12，u252）。历史行由迁移 094 从 `events` 搬过来
             *（含更早的 `task.journal` / `project.journal` / `workflow.journal` 三种名字）。
             */
            const rows = db
                .prepare(
                    `SELECT seq, at, kind, text, unit FROM journal WHERE ${journalBotColumn()} = ? ORDER BY seq DESC LIMIT ?`,
                )
                .all(roomId, limit) as Array<Record<string, unknown>>;
            return rows
                .map((row) => {
                    // 未知 kind 归位成 progress：journal 的 kind 由 schema 硬校验（context 里
                    // `journal.entries[].kind` 是枚举），一条脏数据会让**整轮上下文装配崩掉**。
                    // 2026-11-27 实测：lab 里 bot 把步骤写成 `kind: "step"` → 启动即 ZodError。
                    const kind: JournalKind = JOURNAL_KINDS.includes(row['kind'] as JournalKind)
                        ? (row['kind'] as JournalKind)
                        : 'progress';
                    const unit = row['unit'];
                    return {
                        seq: Number(row['seq']),
                        at: Number(row['at']),
                        kind,
                        text: String(row['text'] ?? ''),
                        ...(typeof unit === 'string' && unit !== '' ? { unit } : {}),
                    };
                })
                .reverse();
        },
        appendBotMessages(botId: string, kind: BotMessageKind, entries: readonly BotMessageInput[]): void {
            insertBotMessages(botId, kind, entries);
        },
        botMessagesOf(botId: string, limit = Number.MAX_SAFE_INTEGER): BotMessageRow[] {
            const rows = db
                .prepare(
                    'SELECT seq, at, turn, kind, source, message FROM bot_messages WHERE bot_id = ? ' +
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
             * `entity_id` 在老库上是裸列（没有外键约束），但没有实体时写进去只会让人以为
             * 「这个房有提问」—— 保持旧行为：实体不存在就不写。
             */
            // 存在性由域表回答（2026-12-11，u249：身份表已删）
            if (readEntity(record.entityId) === undefined) return;
            db.prepare(
                `INSERT INTO asks (ask_id, entity_id, at, request, state, answer, reason, settled_at)
                 VALUES (?,?,?,?,?,?,?,?)
                 ON CONFLICT(ask_id) DO UPDATE SET
                     state=excluded.state,
                     answer=COALESCE(excluded.answer, asks.answer),
                     reason=COALESCE(excluded.reason, asks.reason),
                     settled_at=COALESCE(excluded.settled_at, asks.settled_at)`,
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
                    'SELECT ask_id, entity_id, at, request, state, answer, reason, settled_at FROM asks ' +
                        'WHERE entity_id = ? ORDER BY at ASC, ask_id ASC',
                )
                .all(entityId) as Array<Record<string, unknown>>;
            const records = rows.map((row) => {
                const base = {
                    askId: String(row['ask_id']),
                    entityId: String(row['entity_id']),
                    at: Number(row['at']),
                    request: JSON.parse(String(row['request'])) as AskRecord['request'],
                    state: String(row['state']) as AskRecord['state'],
                };
                return {
                    ...base,
                    ...(row['answer'] === null ? {} : { answer: JSON.parse(String(row['answer'])) as AskRecord['answer'] }),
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
            const dropped = new Set(settled.slice(0, Math.max(0, settled.length - ASK_KEEP_SETTLED)).map((record) => record.askId));
            return records.filter((record) => !dropped.has(record.askId));
        },
        deleteRoom(roomId: string): void {
            // 删之前记下任务（目录要按创建日挪进 _trash），删之后就读不到了
            const task = dataRoot === undefined ? undefined : readTask(roomId);
            // 顺序不重要（没有外键），但都按 entity_id 走索引或主键
            db.prepare('DELETE FROM entity_items WHERE entity_id = ?').run(roomId);
            db.prepare('DELETE FROM turns WHERE entity_id = ?').run(roomId);
            db.prepare('DELETE FROM asks WHERE entity_id = ?').run(roomId);
            db.prepare('DELETE FROM deliveries WHERE entity_id = ?').run(roomId);
            /*
             * 这个领域自己的 bot：**先收拾会话，再删行**。
             *
             * `removeJournalsOfRoom` 是按 `bots` 里这一行的 id 找人的 —— 反过来的话它查不到人，
             * 会话文件就留在磁盘上（组合验证里踩到过）。
             *
             * 以前这两件事靠 `DELETE FROM entities`（身份行）级联完成；身份表删掉之后
             * （2026-12-11，u249）**每一行都得自己点名删**，顺序保持「先文件、后行」。
             */
            removeJournalsOfRoom(roomId);
            /*
             * 一个 id 贯穿（bots → 领域行 → 消息 / 事件），所以这里是「按 id 逐张点名」：
             * 没有身份行可以级联，漏一张就会留下孤儿（这正是删掉身份表要付的代价）。
             */
            db.prepare('DELETE FROM bots WHERE id = ?').run(roomId);
            db.prepare('DELETE FROM tasks WHERE id = ?').run(roomId);
            db.prepare('DELETE FROM projects WHERE id = ?').run(roomId);
            /*
             * 事件存档：`events.subject` 以前 `REFERENCES entities(id) ON DELETE CASCADE`，
             * 现在没有外键了 —— 删房间时显式清掉它的档案（与以前同一个行为），
             * 而 `actor` 以前是 `ON DELETE SET NULL`，同样在这里显式置空。
             */
            db.prepare('UPDATE events SET actor = NULL WHERE actor = ?').run(roomId);
            db.prepare('DELETE FROM events WHERE subject = ?').run(roomId);
            // 日志是自己的表（2026-12-12，u252）：以前随 `events.subject` 的级联 / 显式删一起没了，
            // 现在得单独点名 —— 漏掉就是删了房间还留着一串日志。
            db.prepare(`DELETE FROM journal WHERE ${journalBotColumn()} = ?`).run(roomId);
            // 账本变更档案同理（2026-12-12，u253）：它的键是 task_id，删任务时要一起清
            db.prepare('DELETE FROM unit_events WHERE task_id = ?').run(roomId);
            // bot 上下文（2026-12-12，u256）：一房一 bot 之后 bot id = 房间 id，删房要连它一起清
            db.prepare('DELETE FROM bot_messages WHERE bot_id = ?').run(roomId);
            db.prepare('DELETE FROM bot_session_state WHERE bot_id = ?').run(roomId);
            // 关系边以前也靠 entities 级联 —— 现在自己清（生产 0 行，但读端 links.list 还在）
            db.prepare('DELETE FROM entity_links WHERE from_id = ? OR to_id = ?').run(roomId, roomId);
            db.prepare('DELETE FROM drafts WHERE owner_id = ?').run(roomId);
            // unit 不是实体（没有外键可跟），删房间时**得自己清**：否则整张分解图留在库里当孤儿，
            // 而它没有任何其他入口能被发现（侧栏看不见、任务没了、RPC 也不会再查它）。
            // 发号游标一起清 —— 「号不回收」说的是同一个任务内，任务本身没了就没有「同任务内」了
            db.prepare('DELETE FROM task_units WHERE task_id = ?').run(roomId);
            db.prepare('DELETE FROM counters WHERE scope = ?').run(`unit:${roomId}`);
            // 号游标（`unitnum:<task>`）同样要清：房间都没了，号留着只会在重建同名任务时接着往上跳
            db.prepare('DELETE FROM counters WHERE scope = ?').run(`unitnum:${roomId}`);
            // 对话框草稿（synthetic scope，见 docs/drafts-design.md）挂在房间后面：
            // `dlg:<用途>:<roomId>`。删房间时一起清，不等 TTL
            db.prepare("DELETE FROM drafts WHERE owner_id LIKE ? ESCAPE '\\'").run(`dlg:%:${likeEscape(roomId)}`);
            // 产物目录不删，挪进 _trash（截图 / 日志是排查材料，删任务通常只是不想再看到它）
            if (dataRoot !== undefined && task !== undefined) mirror(() => trashTaskDir(dataRoot, task));
            // 外置的工具输出正文**真删**（不是挪 _trash）：它是可重建的中间产物，
            // 而且按房间分目录，房间没了它就再没有入口能发现（账本 read-path 的验收之一）。
            // 不用 mirror 包：removeRoomOutputs 自己吞掉所有失败（删不掉不让删房间失败）
            if (dataRoot !== undefined) removeRoomOutputs(dataRoot, roomId);
        },
        members(): Record<string, RoomMember[]> {
            return readMembers();
        },
        entityOf(id: string): EntityRecord | undefined {
            return readEntity(id);
        },
        listTasks(): TaskRecord[] {
            const rows = db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, rowid ASC').all() as Array<
                Record<string, unknown>
            >;
            return rows.map(readTaskRow);
        },
        taskOf(id: string): TaskRecord | undefined {
            return readTask(id);
        },
        saveTask(task: TaskInput): TaskRecord {
            return writeTask(task);
        },
        taskDirOf(id: string): string | undefined {
            if (dataRoot === undefined) return undefined;
            const task = readTask(id);
            return task === undefined ? undefined : taskDirAt(dataRoot, task);
        },
        listProjects(): ProjectRecord[] {
            const rows = db.prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').all() as Array<
                Record<string, unknown>
            >;
            return rows.map(readProjectRow);
        },
        projectOf(id: string): ProjectRecord | undefined {
            const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
                | Record<string, unknown>
                | undefined;
            return row === undefined ? undefined : readProjectRow(row);
        },
        saveProject(project: ProjectInput): ProjectRecord {
            return writeProject(project);
        },
        link(from: string, to: string, kind: string): EntityLink {
            if (!isLinkKind(kind)) {
                throw new Error(
                    `关系 kind 不合法：${kind}（core 用 related / blocks / duplicate；插件用 <plugin_id>/<kind>）`,
                );
            }
            if (from === to) throw new Error(`实体不能和自己建立关系：${from}`);
            for (const id of [from, to]) {
                if (readEntity(id) === undefined) throw new Error(`实体不存在：${id}`);
            }
            // blocks 是有向的「先 A 后 B」：再加 A→…→A 会让两边永远等对方
            if (kind === 'blocks' && blocksReaches(to, from)) {
                throw new Error(`blocks 会成环：${from} → ${to} → … → ${from}`);
            }
            db.prepare('INSERT OR IGNORE INTO entity_links (from_id, to_id, kind) VALUES (?,?,?)').run(from, to, kind);
            return { from, to, kind };
        },
        unlink(from: string, to: string, kind: string): boolean {
            const result = db
                .prepare('DELETE FROM entity_links WHERE from_id = ? AND to_id = ? AND kind = ?')
                .run(from, to, kind);
            return Number(result.changes) > 0;
        },
        rawUnit(taskId: string, unitId: string): Record<string, unknown> | undefined {
            const row = db.prepare('SELECT * FROM task_units WHERE task_id = ? AND id = ?').get(taskId, unitId) as
                | Record<string, unknown>
                | undefined;
            return row === undefined ? undefined : { ...row };
        },
        listUnits(taskId: string): UnitRecord[] {
            const rows = db.prepare('SELECT * FROM task_units WHERE task_id = ? ORDER BY seq ASC').all(taskId) as Array<
                Record<string, unknown>
            >;
            return rows.map(readUnitRow);
        },
        unitOf(taskId: string, unitId: string): UnitRecord | undefined {
            return readUnit(taskId, unitId);
        },
        saveUnit(unit: UnitInput): UnitRecord {
            return writeUnit(unit);
        },
        unitFocusOf(taskId: string): string | null {
            const row = db.prepare('SELECT focus_unit FROM tasks WHERE id = ?').get(taskId) as
                | { focus_unit: string | null }
                | undefined;
            return row === undefined || row.focus_unit === null ? null : String(row.focus_unit);
        },
        setUnitFocus(taskId: string, unitId: string | null): void {
            const task = readTask(taskId);
            if (task === undefined) throw new Error(`任务不存在：${taskId}`);
            if (unitId !== null) {
                const unit = readUnit(taskId, unitId);
                if (unit === undefined) throw new Error(`没有这条需求：${unitId}（先 unit_list 看现在的账本）`);
                if (unit.status !== 'open') throw new Error(`${unitId} 已经关闭，不能再聚焦（重开它再说）`);
            }
            writeTask({ ...task, focusUnit: unitId });
        },
        removeUnit(taskId: string, unitId: string): boolean {
            return dropUnit(taskId, unitId);
        },
        activeBatchOf(taskId: string): BatchRecord | undefined {
            return readActiveBatch(taskId);
        },
        listBatches(taskId: string): BatchRecord[] {
            const rows = db
                .prepare('SELECT * FROM task_batches WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
                .all(taskId) as Array<Record<string, unknown>>;
            return rows.map(readBatchRow);
        },
        batchOf(taskId: string, batchId: string): BatchRecord | undefined {
            return readBatch(taskId, batchId);
        },
        saveBatch(input: BatchInput): BatchRecord {
            return writeBatch(input);
        },
        acceptBatch(taskId: string, batchId?: string): { batch: BatchRecord; closed: string[] } {
            return acceptBatchUnits(taskId, batchId);
        },
        dropBatchRequirement(taskId: string, unitId: string, batchId?: string): BatchRecord {
            return dropBatchRequirementUnit(taskId, unitId, batchId);
        },
        linksOf(id: string): LinkSets {
            const outRows = db
                .prepare('SELECT from_id, to_id, kind FROM entity_links WHERE from_id = ? ORDER BY rowid ASC')
                .all(id) as Array<Record<string, unknown>>;
            const inRows = db
                .prepare('SELECT from_id, to_id, kind FROM entity_links WHERE to_id = ? ORDER BY rowid ASC')
                .all(id) as Array<Record<string, unknown>>;
            const toLink = (row: Record<string, unknown>): EntityLink => ({
                from: String(row['from_id']),
                to: String(row['to_id']),
                kind: String(row['kind']),
            });
            return { out: outRows.map(toLink), in: inRows.map(toLink) };
        },
        /*
         * 生命周期状态在 **bot 行**上（2026-12-10，u239：`room_status` 退役）。
         *
         * 「这一摊停没停」本来就是 bot 的事：领域就是 bot，房间状态与 bot 状态是同一个人。
         * 读接口沿用旧名（调用方只有 `BotActor.recover`），语义从「房间状态」变成「这个 bot 的状态」。
         * 没有 bot 行（还没建）⇒ active：没起过的东西谈不上停。
         */
        roomStatusOf(roomId: string): RoomStatus {
            /*
             * 工作流房：状态来自 **run 自己**（2026-12-11 一房一 bot）。
             *
             * 以前暂停/取消会把 `bots.state` 写成 paused/stopped，落在**阶段 bot** 上；
             * 一房一 bot 之后没有阶段 bot 了，那个 bot 就是任务房那个助手 —— 往它身上写
             * 等于把派活的人自己停了（实测：取消一条 run，我的 bot 变成 stopped）。
             * 所以工作流房改成从 `flow_runs` 派生：cancelled → stopped、pending(manual)
             * → paused、其余 active。判据不变（重启后不续跑），副作用不再外溢。
             */
            const run = db
                .prepare('SELECT status, reason FROM flow_runs WHERE id = ?')
                .get(roomId) as { status?: string; reason?: string } | undefined;
            if (run !== undefined) {
                if (run.status === 'cancelled') return 'stopped';
                if (run.status === 'pending' && run.reason === 'manual') return 'paused';
                return 'active';
            }
            const row = db.prepare('SELECT state FROM bots WHERE id = ?').get(roomId) as
                | { state?: string }
                | undefined;
            const value = row?.state;
            return value === 'paused' || value === 'stopped' ? value : 'active';
        },
        setRoomStatus(roomId: string, status: RoomStatus): void {
            // 只改已存在的 bot 行：没起过的房间没有状态可存（调用方自己该先 ensureBot）
            db.prepare('UPDATE bots SET state = ? WHERE id = ?').run(status, roomId);
        },
        saveRoom(room: Room): void {
            if (room.type === 'project') {
                writeProject(roomToProject(room));
                return;
            }
            if (room.type === 'task') {
                /*
                 * 聚焦指针要**续着走**：`saveRoom` 在启动 bootstrap / 改名 / 改状态时都会被叫，
                 * 而 `roomToTask` 是从 Room 的 data 拼的（老 rooms 里根本没有「聚焦」这一维）——
                 * 直接写会把 `tasks.focus_unit` 写成 null，于是「重启一次聚焦就没了」。
                 * 所以这里的口径是：这行任务已存在就沿用它的聚焦，新任务才是「没聚焦」。
                 */
                const existing = readTask(room.id);
                writeTask({ ...roomToTask(room), focusUnit: existing?.focusUnit ?? null });
                return;
            }
            if (room.type === 'workflow') {
                /*
                 * 工作流房：**没有自己的行要写** —— 它的真源是 `flow_runs`（标题 / 步骤 / 游标
                 * 都在那里），`listRooms()` 从 runs 读回来。身份表删掉之后（2026-12-11，u249）
                 * 这里连身份行都不用落：`flow_runs` 里那一行就是「这个房存在」的答案。
                 */
                return;
            }
            throw new Error(
                `Room 只承载 project / task；${room.type} 是实体类型，payload 应放插件自己的存储（见 docs/plans/2026-11-21-identity.md）`,
            );
        },
        listRooms(): Room[] {
            const members = readMembers();
            const out: Array<{ createdAt: number; room: Room }> = [];
            const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').all() as Array<
                Record<string, unknown>
            >;
            for (const row of projects) {
                const project = readProjectRow(row);
                out.push({ createdAt: project.createdAt, room: projectToRoom(project, members[project.id] ?? []) });
            }
            const tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, rowid ASC').all() as Array<
                Record<string, unknown>
            >;
            for (const row of tasks) {
                const task = readTaskRow(row);
                out.push({
                    createdAt: task.createdAt,
                    room: taskToRoom(
                        task,
                        members[task.id] ?? [],
                        dataRoot === undefined ? undefined : taskDirAt(dataRoot, task),
                    ),
                });
            }
            // 新版工作流 room（2026-12-04）：真源是 `flow_runs`。
            // 旧表已删（迁移 051），旧 run 不再回到侧栏 —— 用户明确不要兼容。
            //
            // 投影走 `flowRoomData`（flow.ts）—— 与 `flow.start` / `FlowHost.syncRoom` 同一份。
            // 这里曾经手写过一份 `{ title, taskId, runId, flow, currentStage }`，两处都烂了：
            //   · `task_id` 列已被迁移 055 删掉 → `String(undefined)` = 字符串 `"undefined"`，
            //     侧栏按它找子行永远落空，工作流因此挂不回任务下（本需求的直接成因）；
            //   · 一个状态字段都没有 → 那一行在侧栏上是个没有状态的灰条。
            const flows = db
                .prepare('SELECT * FROM flow_runs ORDER BY created_at ASC')
                .all() as Array<Record<string, unknown>>;
            for (const row of flows) {
                const roomId = String(row['id']);
                out.push({
                    createdAt: Number(row['created_at']),
                    room: {
                        id: roomId,
                        type: 'workflow',
                        data: flowRoomData(flowRunOfRow(row)),
                        members: members[roomId] ?? [],
                    },
                });
            }
            return out.sort((a, b) => a.createdAt - b.createdAt).map((entry) => entry.room);
        },
        setDelivery(delivery: DeliveryInput): Delivery {
            const updatedAt = Date.now();
            /*
             * 双写（2026-12-10，u234 第 1 步）：表照旧是唯一真源，**同时**把这次状态转换
             * 记成一条事件 —— 为「投递不再落表」先把档案攒齐。
             *
             * 为什么不能直接「消息进 events 就算送达」（storage-convergence 文档的原设想）：
             * 实测生产库 3255 行投递里只有 **1037 行**的 `bot_id` 出现在同房那条消息的
             * `item.target.members` 里 —— `target` 记的是「产生那一刻的接收意图」，
             * 不是「实际投给了谁、到没到」。而 `deliveries` 还另有三样 target 里没有的事实：
             * `mode`（human / system）、`turn` / `turn_id`（被哪一轮收下）、`text`（原文）。
             * 直接丢掉等于把「这条消息到底喂进了哪一轮」抹掉。
             */
            const previous = db
                .prepare('SELECT state FROM deliveries WHERE entity_id = ? AND message_id = ? AND bot_id = ?')
                .get(delivery.roomId, delivery.messageId, delivery.botId) as { state: string } | undefined;
            // `note` 列已由迁移 021 删掉：状态自己说结局（delivered / failed / cancelled）。
            // `text=COALESCE(?, text)`：后续状态推进（claim / complete）不传正文，不能把已存的
            // 正文冲成 NULL —— 那等于随机丢一句话的原文。
            db.prepare(
                'INSERT INTO deliveries (entity_id, message_id, bot_id, state, text, updated_at, mode, turn, turn_id) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(entity_id, message_id, bot_id) DO UPDATE SET ' +
                    'state=?, text=COALESCE(?, text), updated_at=?, mode=COALESCE(?, mode), ' +
                    'turn=COALESCE(?, turn), turn_id=COALESCE(?, turn_id)',
            ).run(
                delivery.roomId,
                delivery.messageId,
                delivery.botId,
                delivery.state,
                delivery.text ?? null,
                updatedAt,
                delivery.mode ?? null,
                delivery.turn ?? null,
                delivery.turnId ?? null,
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
        listDeliveries(roomId: string): Delivery[] {
            const rows = db
                .prepare('SELECT * FROM deliveries WHERE entity_id = ? ORDER BY updated_at ASC')
                .all(roomId) as Record<string, unknown>[];
            return rows.map((row) => ({
                roomId: String(row['entity_id']),
                messageId: String(row['message_id']),
                botId: String(row['bot_id']),
                state: row['state'] as Delivery['state'],
                updatedAt: Number(row['updated_at']),
            }));
        },
        pendingByRoom(): Record<string, number> {
            /*
             * 未完成的两种都算（`pending` 还没轮到、`working` 是「上次跑时正在处理」——
             * 进程重启后它是孤儿，`recover()` 要把它重投一遍）—— 与 `pendingDeliveries`
             * 的判据必须一致，否则「清单说有活」与「recover 实际重投」会对不上。
             */
            const rows = db
                .prepare(
                    "SELECT entity_id, COUNT(*) AS n FROM deliveries WHERE state IN ('pending','working') GROUP BY entity_id",
                )
                .all() as Array<Record<string, unknown>>;
            const out: Record<string, number> = {};
            for (const row of rows) {
                const n = Number(row['n']);
                if (Number.isFinite(n) && n > 0) out[String(row['entity_id'])] = n;
            }
            return out;
        },
        pendingDeliveries(roomId: string): Array<DeliveryInput & { messageId: string }> {
            const rows = db
                .prepare(
                    // 未完成的两种都算：`pending` 还没轮到，`working` 是「上次跑时正在处理」——
                    // 进程重启后它是孤儿，`recover()` 要把它重投一遍。
                    "SELECT * FROM deliveries WHERE entity_id = ? AND state IN ('pending','working') ORDER BY updated_at ASC",
                )
                .all(roomId) as Array<Record<string, unknown>>;
            return rows.map((row) => ({
                roomId: String(row['entity_id']),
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
                .prepare(`UPDATE deliveries SET text = NULL WHERE ${terminal} AND text IS NOT NULL AND updated_at < ?`)
                .run(options.clearTextBefore).changes;
            const dropped = db
                .prepare(`DELETE FROM deliveries WHERE ${terminal} AND updated_at < ?`)
                .run(options.dropBefore).changes;
            return { cleared: Number(cleared), dropped: Number(dropped) };
        },
        textOf(roomId: string, messageId: string): string | undefined {
            // **按 id 精确查**（2026-11-28 修）：原来是「取该房间最近 200 条再线性找」——
            // 那条 pending 投递对应的消息一旦被挤出这 200 条，恢复时就判「取不到正文」，
            // 把一条好消息记成发送失败（正文其实还在库里）。恢复是启动期一次性动作，
            // 按 id 查慢一点无所谓；错误地判失败才是真代价。
            const row = db
                .prepare("SELECT item FROM entity_items WHERE entity_id = ? AND json_extract(item, '$.id') = ? LIMIT 1")
                .all(roomId, messageId) as Array<Record<string, unknown>>;
            for (const rowItem of row) {
                const item = JSON.parse(String(rowItem['item'])) as Item;
                if (item.id === messageId && item.type === 'chat') return item.data.text;
            }
            return undefined;
        },
        sessionJournal(botId: string): SessionJournal {
            /*
             * **只读写表**（2026-12-12，u258）：会话文件已不再是运行时的一部分。
             *
             * 仍然按 bot 缓存一个对象：表实现本身无状态，但「同一 bot 拿到同一个句柄」
             * 是调用方一直以来的前提（`db.test` 直接断言过），缓存一下最省心。
             */
            let journal = tableJournals.get(botId);
            if (journal === undefined) {
                journal = createTableSessionJournal(db, botId);
                tableJournals.set(botId, journal);
            }
            return journal;
        },
        openTurn(roomId: string, record: OpenTurn): void {
            /*
             * 旧 `turn_open` 的主键是 (entity, bot) —— 同一个 bot 新开一轮会**覆盖**上一行。
             * 现在同一张表里既有开的也有收尾过的，覆盖改成「先删掉这个 bot 还开着的旧行」
             * （语义不变：没收尾的旧轮本来就没有结算，不留下假行）。
             */
            db.prepare('DELETE FROM turns WHERE entity_id = ? AND bot_id = ? AND ended_at IS NULL').run(
                roomId,
                record.botId,
            );
            db.prepare(
                'INSERT INTO turns (entity_id, bot_id, turn, turn_id, started_at) VALUES (?,?,?,?,?) ' +
                    'ON CONFLICT(entity_id, turn_id, bot_id) DO UPDATE SET ' +
                    'turn=excluded.turn, started_at=COALESCE(turns.started_at, excluded.started_at)',
            ).run(roomId, record.botId, record.turn, record.turnId, record.at);
        },
        closeTurn(roomId: string, botId: string): void {
            // 收尾**不删行**（那行就是结算行）：只把「开着」这个标记收掉 → 见 saveSettlement
            db.prepare('DELETE FROM turns WHERE entity_id = ? AND bot_id = ? AND ended_at IS NULL').run(roomId, botId);
        },
        openTurns(roomId: string): OpenTurn[] {
            const rows = db
                .prepare(
                    'SELECT bot_id, turn, turn_id, started_at AS at FROM turns ' +
                        'WHERE entity_id = ? AND ended_at IS NULL ORDER BY started_at ASC',
                )
                .all(roomId) as Array<Record<string, unknown>>;
            return rows.map((row) => ({
                botId: String(row['bot_id']),
                turn: Number(row['turn']),
                turnId: String(row['turn_id']),
                at: Number(row['at']),
            }));
        },
        saveSettlement(roomId: string, fact: TurnSettlementRow): void {
            // UPSERT：同一轮被收尾两次（续跑后又收一次）不报错，后一次覆盖前一次
            db.prepare(
                'INSERT INTO turns (entity_id, turn_id, bot_id, turn, started_at, ended_at, usage, cost, pricing, tool_calls, retries, reason, model_key) ' +
                    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
                    'ON CONFLICT(entity_id, turn_id, bot_id) DO UPDATE SET ' +
                    'started_at=excluded.started_at, ended_at=excluded.ended_at, usage=excluded.usage, ' +
                    'cost=excluded.cost, pricing=excluded.pricing, tool_calls=excluded.tool_calls, ' +
                    // 续跑收尾时没带 retries（老调用方）不能把已知值抹掉 —— 与 model_key 同一个理由
                    'retries=COALESCE(excluded.retries, turns.retries), reason=excluded.reason, ' +
                    // 被收尾两次时，后一次没带 modelKey（老调用方）不能把已知值抹掉
                    'model_key=COALESCE(excluded.model_key, turns.model_key)',
            ).run(
                roomId,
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
            );
        },
        turnSettlements(roomId: string): TurnSettlementRow[] {
            const rows = db
                .prepare(
                    'SELECT bot_id, turn_id, turn, started_at, ended_at, usage, cost, pricing, tool_calls, reason, model_key, retries FROM turns WHERE entity_id = ? AND ended_at IS NOT NULL ORDER BY turn ASC',
                )
                .all(roomId) as Array<Record<string, unknown>>;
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
        deleteInterruptedFacts(roomId: string, turnId: string, botId: string): number {
            const result = db
                .prepare(
                    'DELETE FROM entity_items WHERE entity_id = ? ' +
                        "AND json_extract(item, '$.data.kind') = 'interrupted' " +
                        "AND json_extract(item, '$.turnId') = ? " +
                        "AND json_extract(item, '$.data.botId') = ?",
                )
                .run(roomId, turnId, botId);
            return Number(result.changes);
        },
        roomEntries(roomId: string): RoomEntry[] {
            /*
             * 只解析**可能成为条目**的那些行（2026-12-11，u248）。
             *
             * 以前是 `entriesFromItems(this.itemsOf(roomId))`：把整房 1.5 万条 item 全
             * `JSON.parse` 一遍，而 `entriesFromItems` 只认 `type: 'chat'` —— 工具条目在生产库里
             * 占 2/3（267MB 里 166MB），等于每次造 actor 都白解析几百 MB。
             *
             * 在 SQL 里先粗筛（`LIKE '%"type":"chat"%'`，走不了索引但有界），再只 parse 命中的行；
             * 命中判断用条目自己的 `type` 字段复核，`LIKE` 只是减少 parse 的量，不承担语义。
             */
            const rows = db
                .prepare(
                    `SELECT seq, item FROM entity_items
                     WHERE entity_id = ? AND item LIKE '%"type":"chat"%'
                     ORDER BY seq ASC`,
                )
                .all(roomId) as Record<string, unknown>[];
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
        maxOrderTurnOf(roomId: string): { order: number; turn: number } {
            /*
             * `ensureInit()` 只想要两个**最大值**，却把整房条目读进 JS 再循环取 max
             * （2026-12-11 u248 实测：1.5 万条 / 每次造 actor 一遍）。这里交给 SQL 聚合：
             * 不再把任何条目文本搬到 JS 里（`json_extract` 在库内做，量级是「扫一遍行」而不是
             * 「造 1.5 万个对象」）。
             */
            const row = db
                .prepare(
                    `SELECT MAX(json_extract(item, '$.order')) AS ord, MAX(json_extract(item, '$.turn')) AS turn
                     FROM entity_items WHERE entity_id = ?`,
                )
                .get(roomId) as { ord: number | null; turn: number | null } | undefined;
            return { order: Number(row?.ord ?? 0) || 0, turn: Number(row?.turn ?? 0) || 0 };
        },
        itemsOf(roomId: string, afterSeq = 0): Item[] {
            const rows = db
                .prepare('SELECT seq, item FROM entity_items WHERE entity_id = ? AND seq > ? ORDER BY seq ASC')
                .all(roomId, afterSeq) as Record<string, unknown>[];
            return rows.map((row) => ({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) }));
        },
        itemsByIds(ids: readonly string[]): Item[] {
            const wanted = [...new Set(ids.filter((id) => id !== ''))];
            if (wanted.length === 0) return [];
            // 房间不限定：`entity_items` 的 id 是全局唯一的（`u-…`），而来源可能指向别的房间
            // （bot 在 A 房间被叫到、需求落在自己家任务上）。这里只按 id 取，不要多加 `entity_id = ?`
            // 那种「看起来更安全」的条件 —— 它会把跨房间的来源静默变成「不知道」。
            const rows = db
                .prepare(
                    `SELECT seq, item FROM entity_items WHERE json_extract(item, '$.id') IN (${wanted
                        .map(() => '?')
                        .join(',')})`,
                )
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
        lastItemsOf(roomId: string, n: number): Item[] {
            const rows = db
                .prepare('SELECT seq, item FROM entity_items WHERE entity_id = ? ORDER BY seq DESC LIMIT ?')
                .all(roomId, n) as Record<string, unknown>[];
            // 倒序取完再翻回来：调用方要的是时间线顺序
            return rows
                .map((row) => ({ ...(JSON.parse(String(row['item'])) as Item), seq: Number(row['seq']) }))
                .reverse();
        },
        countItemsOf(roomId: string): number {
            const row = db.prepare('SELECT COUNT(*) AS n FROM entity_items WHERE entity_id = ?').get(roomId) as
                | { n: number }
                | undefined;
            return row?.n ?? 0;
        },
        seqOf(roomId: string): number {
            const row = db.prepare('SELECT MAX(seq) AS max FROM entity_items WHERE entity_id = ?').get(roomId) as
                | { max: number | null }
                | undefined;
            return row?.max ?? 0;
        },
        listDrafts(roomId: string): Draft[] {
            const rows = db
                .prepare('SELECT field, value, updated_at FROM drafts WHERE owner_id = ? ORDER BY updated_at ASC')
                .all(roomId) as Array<Record<string, unknown>>;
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
        putDraft(roomId: string, field: string, value: unknown): Draft | undefined {
            if (isEmptyDraft(value)) {
                db.prepare('DELETE FROM drafts WHERE owner_id = ? AND field = ?').run(roomId, field);
                return undefined;
            }
            const updatedAt = Date.now();
            const serialized = JSON.stringify(value);
            db.prepare(
                'INSERT INTO drafts (owner_id, field, value, updated_at) VALUES (?,?,?,?) ' +
                    'ON CONFLICT(owner_id, field) DO UPDATE SET value=?, updated_at=?',
            ).run(roomId, field, serialized, updatedAt, serialized, updatedAt);
            return { field, value, updatedAt };
        },
        deleteDraft(roomId: string, field: string): void {
            db.prepare('DELETE FROM drafts WHERE owner_id = ? AND field = ?').run(roomId, field);
        },
        lastItemAtByRoom(roomIds?: readonly string[]): Record<string, number> {
            // 逐房间 seek（2026-11-28）：`GROUP BY entity_id` 要扫完整条 `(entity_id, at)` 索引，
            // 真库 4 万条时 9ms 起步且随历史线性涨；而每个房间只要最后一条的时刻，
            // `ORDER BY at DESC LIMIT 1` 天然是 items_entity_at 的 seek（40 个房间 0.7ms）。
            stmts.lastAtOfRoom ??= db.prepare(
                'SELECT at FROM entity_items WHERE entity_id = ? ORDER BY at DESC LIMIT 1',
            );
            const out: Record<string, number> = {};
            for (const roomId of roomIdsOf(roomIds)) {
                const row = stmts.lastAtOfRoom.get(roomId) as { at: number } | undefined;
                if (row === undefined) continue;
                const at = Number(row.at);
                if (Number.isFinite(at) && at > 0) out[roomId] = at;
            }
            return out;
        },
        maxSeqOf(roomId: string): number | undefined {
            const row = db.prepare('SELECT MAX(seq) AS seq FROM entity_items WHERE entity_id = ?').get(roomId) as
                | Record<string, unknown>
                | undefined;
            const seq = row === undefined ? NaN : Number(row['seq']);
            return Number.isFinite(seq) && seq > 0 ? seq : undefined;
        },
        markRead(roomId: string, seq?: number): void {
            // 不传 seq = 推到这个房间当前的最后一条（见接口注释）。
            // 不用 `this.maxSeqOf`：store 可能被解构使用（`const { markRead } = store`），
            // 那样 this 就丢了 —— 直接写一段同样的查询，5 行重复换一个不会静的磊。
            let target = seq;
            if (target === undefined) {
                const row = db.prepare('SELECT MAX(seq) AS seq FROM entity_items WHERE entity_id = ?').get(roomId) as
                    | Record<string, unknown>
                    | undefined;
                const max = row === undefined ? NaN : Number(row['seq']);
                target = Number.isFinite(max) && max > 0 ? max : undefined;
            }
            if (target === undefined) return;
            db.prepare(
                `INSERT INTO entity_read (entity_id, last_read_seq, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(entity_id) DO UPDATE SET
                     last_read_seq = MAX(entity_read.last_read_seq, excluded.last_read_seq),
                     updated_at = excluded.updated_at`,
            ).run(roomId, Math.floor(target), Date.now());
        },
        readSeqOf(roomId: string): number | undefined {
            const row = db.prepare('SELECT last_read_seq FROM entity_read WHERE entity_id = ?').get(roomId) as
                | Record<string, unknown>
                | undefined;
            if (row === undefined) return undefined;
            const seq = Number(row['last_read_seq']);
            return Number.isFinite(seq) ? seq : undefined;
        },
        unreadByRoom(): Record<string, number> {
            // **只数 `chat`**：tool / notice / error 都是“过程”，按它们计数会炸成几千
            // （用户 2026-11-26 报的）；`author.role <> 'human'` 排掉我自己刚打的。
            // 没水位记录的房间算 0（历史不算未读，见接口注释）。
            //
            // 逐房间 seek（2026-11-28）：原来的全实例 GROUP BY 要扫全部 chat 行并逐行比对
            // 水位，真库 4 万条时到过 199ms（生产日志）。而侧栏要的只是「每个房间还有几条」，
            // 每个房间 `(entity_id, type='chat', role, seq)` 走 items_chat_role 的 seek，
            // 只扫该房间 chat 行、且只扫水位之后那一小段（40 个房间实测 6.4ms → 0.7ms）。
            stmts.unreadOfRoom ??= db.prepare(
                `SELECT COUNT(*) AS n FROM entity_items
                  WHERE entity_id = ? AND seq > ?
                    AND json_extract(item, '$.type') = 'chat'
                    AND COALESCE(json_extract(item, '$.author.role'), '') <> 'human'`,
            );
            const reads = new Map<string, number>();
            for (const row of db.prepare('SELECT entity_id, last_read_seq FROM entity_read').all() as Array<
                Record<string, unknown>
            >) {
                reads.set(String(row['entity_id']), Number(row['last_read_seq']));
            }
            const out: Record<string, number> = {};
            for (const [roomId, water] of reads) {
                const row = stmts.unreadOfRoom.get(roomId, water) as { n: number } | undefined;
                const n = row === undefined ? 0 : Number(row.n);
                if (Number.isFinite(n) && n > 0) out[roomId] = n;
            }
            return out;
        },
        queuedByRoom(): Record<string, number> {
            /*
             * 一条 GROUP BY 查完（不是逐房间循环）：`deliveries` 只在未完结时才留行
             * （完结的由 `pruneDeliveries` 清），所以这张候选集天然很小 ——
             * 真库实测远小于 `entity_items`，值得直接整表聚合。
             *
             * 只数 `pending`：`working` 是「正在处理」，不是「还在排队」。
             */
            const rows = db
                .prepare(
                    "SELECT entity_id, COUNT(*) AS n FROM deliveries WHERE state = 'pending' GROUP BY entity_id",
                )
                .all() as Array<Record<string, unknown>>;
            const out: Record<string, number> = {};
            for (const row of rows) {
                const n = Number(row['n']);
                if (Number.isFinite(n) && n > 0) out[String(row['entity_id'])] = n;
            }
            return out;
        },
        pendingAsksByRoom(): Record<string, string[]> {
            /*
             * 每个房间「还在等你回答」的提问题干（侧栏角标 + tooltip）。
             *
             * 2026-12-11（u242）：直接读 `asks` 状态表 —— 「pending」就是 `state = 'pending'`。
             * 以前从 `ask.*` 事件折（u233），而「有没有终态」本该是状态的属性，不必靠事件推。
             *
             * 解析失败不丢这一条（给空串）：数量本身有意义（角标），标题只是锦上添花。
             */
            const rows = db
                .prepare(
                    "SELECT entity_id, request FROM asks WHERE state = 'pending' ORDER BY at ASC, ask_id ASC",
                )
                .all() as Array<{ entity_id: string; request: string }>;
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
                (out[row.entity_id] ??= []).push(title);
            }
            return out;
        },
        lastItemPerBot(roomIds?: readonly string[]): Array<{ roomId: string; item: Item }> {
            // 没有 author 的条目（system 之类）不属于任何 bot，SQL 里就排掉：
            // 让它们自成一组只会给调用方多一份要过滤的垃圾。
            const filter = "json_extract(item, '$.author.id') IS NOT NULL";
            const sql =
                'SELECT entity_id, MAX(seq) AS seq, item FROM entity_items ' +
                (roomIds === undefined
                    ? `WHERE ${filter} `
                    : `WHERE entity_id IN (SELECT value FROM json_each(?)) AND ${filter} `) +
                "GROUP BY entity_id, json_extract(item, '$.author.id')";
            const rows = (
                roomIds === undefined ? db.prepare(sql).all() : db.prepare(sql).all(JSON.stringify(roomIds))
            ) as Array<Record<string, unknown>>;
            const out: Array<{ roomId: string; item: Item }> = [];
            for (const row of rows) {
                try {
                    const item = JSON.parse(String(row['item'])) as Item;
                    out.push({ roomId: String(row['entity_id']), item: { ...item, seq: Number(row['seq']) } });
                } catch {
                    // 坏行不该让整张表都读不出来（与 itemsOf 同策）
                }
            }
            return out;
        },
        lastFactPerTurn(roomIds?: readonly string[]): Array<{ roomId: string; owner: string; item: Item }> {
            const owner = "COALESCE(json_extract(item, '$.data.botId'), json_extract(item, '$.turnId'))";
            const sql =
                `SELECT entity_id, ${owner} AS owner, MAX(seq) AS seq, item FROM entity_items ` +
                "WHERE json_extract(item, '$.author.id') IS NULL " +
                "AND json_extract(item, '$.type') IN ('notice','error') " +
                (roomIds === undefined ? '' : 'AND entity_id IN (SELECT value FROM json_each(?)) ') +
                `GROUP BY entity_id, ${owner}`;
            const rows = (
                roomIds === undefined ? db.prepare(sql).all() : db.prepare(sql).all(JSON.stringify(roomIds))
            ) as Array<Record<string, unknown>>;
            const out: Array<{ roomId: string; owner: string; item: Item }> = [];
            for (const row of rows) {
                try {
                    const item = JSON.parse(String(row['item'])) as Item;
                    out.push({
                        roomId: String(row['entity_id']),
                        owner: String(row['owner']),
                        item: { ...item, seq: Number(row['seq']) },
                    });
                } catch {
                    // 坏行不该让整张表都读不出来（与 itemsOf / lastItemPerBot 同策）
                }
            }
            return out;
        },
        lastItemOfBot(roomId: string, botId: string): Item | undefined {
            // 预编译一次、用一辈子：这条每几秒被问上百次，每次 `db.prepare` 都要重新编译 SQL。
            stmts.lastItemOfBot ??= db.prepare(
                'SELECT seq, item FROM entity_items ' +
                    "WHERE entity_id = ? AND json_extract(item, '$.author.id') = ? " +
                    'ORDER BY seq DESC LIMIT 1',
            );
            return itemOfRow(stmts.lastItemOfBot.get(roomId, botId));
        },
        lastHumanChatAt(roomId: string): number {
            stmts.lastHumanChatAt ??= db.prepare(
                'SELECT at FROM entity_items ' +
                    'WHERE entity_id = ? ' +
                    "AND json_extract(item, '$.type') = 'chat' " +
                    "AND json_extract(item, '$.author.role') = 'human' " +
                    'ORDER BY seq DESC LIMIT 1',
            );
            const row = stmts.lastHumanChatAt.get(roomId) as Record<string, unknown> | undefined;
            return row === undefined ? 0 : Number(row['at']);
        },
        lastFactOfOwner(roomId: string, owner: string): Item | undefined {
            stmts.lastFactOfOwner ??= db.prepare(
                'SELECT seq, item FROM entity_items ' +
                    'WHERE entity_id = ? ' +
                    "AND COALESCE(json_extract(item, '$.data.botId'), json_extract(item, '$.turnId')) = ? " +
                    "AND json_extract(item, '$.author.id') IS NULL " +
                    "AND json_extract(item, '$.type') IN ('notice','error') " +
                    'ORDER BY seq DESC LIMIT 1',
            );
            return itemOfRow(stmts.lastFactOfOwner.get(roomId, owner));
        },
        draftOwnersByKind(): { input: string[]; ask: string[] } {
            const rows = db.prepare('SELECT owner_id, field, value FROM drafts').all() as Array<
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
        pruneAskDrafts(roomId: string, keepAskIds: ReadonlySet<string>, olderThan: number): number {
            const stale = db
                .prepare("SELECT field FROM drafts WHERE owner_id = ? AND field LIKE ? || '%' AND updated_at < ?")
                .all(roomId, ASK_DRAFT_PREFIX, olderThan) as Array<Record<string, unknown>>;
            const remove = db.prepare('DELETE FROM drafts WHERE owner_id = ? AND field = ?');
            let count = 0;
            for (const row of stale) {
                const field = String(row['field']);
                if (keepAskIds.has(field.slice(ASK_DRAFT_PREFIX.length))) continue;
                remove.run(roomId, field);
                count += 1;
            }
            return count;
        },
        pruneDraftOwners(ownerPrefix: string, olderThan: number): number {
            const result = db
                .prepare("DELETE FROM drafts WHERE owner_id LIKE ? ESCAPE '\\' AND updated_at < ?")
                .run(likePrefix(ownerPrefix), olderThan);
            return Number(result.changes);
        },
    };
}

// ── flow_runs 行映射（2026-12-04）────────────────────────

function flowRunOfRow(row: Record<string, unknown>): FlowRun {
    const roomId = row['id'];
    const currentStage = row['current_stage'];
    /*
     * 单 bot（2026-12-11）：以前是「阶段 → bot」的 JSON 映射，现在只有一列 `bot_id`。
     * 迁移 091 把老映射折叠成一个 id（映射里本来就是同一个值）。
     */
    const botId = String(row['bot_id'] ?? '');
    return {
        id: String(row['id']),
        title: String(row['title']),
        specId: String(row['template_id']),
        // 0 = 版本未知（迁移 057 之前起的 run、或从内置模版起步还没落盘的）
        specVersion: Number(row['spec_version'] ?? 0),
        stages: parseStages(flowJson(row['stages'])),
        currentStage: typeof currentStage === 'string' ? currentStage : null,
        status: String(row['status']) as FlowRun['status'],
        reason: typeof row['reason'] === 'string' ? (row['reason'] as FlowRun['reason']) : null,
        ownerType: row['owner_type'] === 'project' ? 'project' : 'task',
        ownerId: String(row['owner_id'] ?? ''),
        gear: row['gear'] === 'manual' ? 'manual' : 'auto',
        doc: String(row['doc'] ?? ''),
        acceptance: parseAcceptance(flowJson(row['acceptance'])),
        history: parseHistory(flowJson(row['history'])),
        roomId: typeof roomId === 'string' ? roomId : null,
        botId,
        round: Number(row['round'] ?? 0),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
    };
}

/** flow_specs 一行 → FlowSpec（stages 存的是 JSON 文本） */
function flowSpecOfRow(row: Record<string, unknown>): FlowSpec {
    let stages: FlowStage[] = [];
    try {
        stages = parseStages(JSON.parse(String(row['stages'] ?? '[]')));
    } catch {
        stages = [];
    }
    return {
        id: String(row['id']),
        name: String(row['name'] ?? row['id']),
        stages,
        builtin: Number(row['builtin'] ?? 0) === 1,
        version: Number(row['version'] ?? 1),
        createdAt: Number(row['created_at'] ?? 0),
        updatedAt: Number(row['updated_at'] ?? 0),
    };
}

function flowStepRunOfRow(row: Record<string, unknown>): FlowStepRun {
    const output = row['output'];
    const input = row['input'];
    const finishedAt = row['finished_at'];
    return {
        id: String(row['id']),
        runId: String(row['run_id']),
        stage: String(row['stage']),
        status: String(row['status']) as FlowStepRun['status'],
        output: output === null || output === undefined ? null : flowJson(output),
        input: typeof input === 'string' ? input : null,
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
        finishedAt: typeof finishedAt === 'number' ? finishedAt : null,
    };
}

function flowJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}
