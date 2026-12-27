// store.ts —— WorkItem账本（workitem / batch）的持久化：work_items / work_batches / counters 的读写。
//
// 2026-12-15（#73）：从 entity-runtime 的 db.ts 整块搬出来 —— 域逻辑属于 @diy-agent/work，
// 上游（entity-runtime 的 Store 门面）只做委托。字段语义、判据与历史都随注释原文搬移，行为未改。

import type { DbWriter } from '@diy-agent/sqlite';
import type { ApprovalMode, BatchFlowState, FlowCatalog, FlowEventRecord, FlowMove } from '@diy-agent/protocol';

import {
    batchFlowView,
    flowGateError,
    deriveBatchStatus as deriveBatchStatusOf,
    flowById,
    parseBatchFlowState,
    transitionFlow,
} from './flows.js';

/**
 * WorkItem三态（2026-12-16 用户裁：bot 标注完成、人只验收整批）：
 *   · `open`   —— 还没做完
 *   · `done`   —— **bot 标注完成**（人看界面上就是「打勾」；人不再逐条标）
 *   · `closed` —— **人验收收口**（只来自 `acceptBatch`；关闭权仍在人）
 */
export const WORKITEM_STATUSES = ['open', 'done', 'closed'] as const;
export type WorkItemStatus = (typeof WORKITEM_STATUSES)[number];

function isWorkItemStatus(value: string): value is WorkItemStatus {
    return (WORKITEM_STATUSES as readonly string[]).includes(value);
}

/**
 * 任务内的工作单元（`work_items` 一行）—— **task 私有**，不是实体：
 * 不占 #号、不进侧栏、不被 `entity_links` 引用。`id` 形如 `u1`、`u2`，**只在同一 task 内唯一**，
 * 所以所有读写入口都必须带上 `taskId`（跨 task 会重号，这是刻意的：人读短、agent 引用短）。
 *
 * 2026-11-25 用户裁：这里只记**WorkItem**（要做成什么样），不记执行规划。
 * 2026-12-09 起**连父子也不要**了：一条工作就是一个条目，没有依赖边、没有分层。
 * 为什么：人的对齐只到「要做哪些事」，而「先做哪个、一次做几条」是执行时的判断，写进账本
 * 反而要人提前排一遍序，排完还得维护。bot 每次自己从清单里挑（见 `workItems.ts` 的 `ready`）。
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
 * （`workItems.accept`）。为什么不再共用 `FlowAcceptanceItem`：工作流那边的两个勾是给
 * 人逐步走查用的，而账本上 916 条验收里人勾过 0 条 —— 同一列里塞两种东西是死锁的根。
 * 落库时老数据的 `humanDone` 直接忽略（读时丢掉，不迁移）。
 */
export interface WorkItemTodo {
    id: string;
    text: string;
    /** bot 勾的「这件做完了」（2026-12-10 起这是唯一的勾：人不再逐条点） */
    done: boolean;
    note: string;
}

/** 解析批次上的 `todos` 列（JSON 数组）—— 2026-12-12 起勾只属于批次 */

function parseWorkItemTodos(value: unknown): WorkItemTodo[] {
    const raw = typeof value === 'string' ? workItemChecksJson(value) : value;
    if (!Array.isArray(raw)) return [];
    const out: WorkItemTodo[] = [];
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

function workItemChecksJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

export interface WorkItemRecord {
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
     * **用户WorkItem**全文（2026-12-09）：人写的那段话 —— 也是这条工作唯一的「名字」。
     *
     * 2026-12-09 用户裁：**不要 title**。它以前是短名（列表 / 指代 / 工具输出），
     * 但那是同一个意思的第二份写法：改一处忘一处就分叉，还得额外维护「短名与全文同步」。
     * 现在需要短形态时**现截**（卡片按视图宽度截前几字、上下文取首行 30 字），不再存一份。
     */
    workitem: string;
    /**
     * 这条WorkItem来自**哪句人话**（`entity_items.id`，形如 `u-mwwtvgiy-1`）；空串 = 不知道
     * （老数据 / 非人类触发）。
     *
     * 为什么要它（2026-11-26 用户）：人核对账本时第一个问题永远是「这是我要的吗」，
     * 而现在只能翻聊天记录去猜。由宿主在**本轮触发消息**上自动盖章 —— 不靠模型填
     * （模型根本看不到消息 id，让它编只会编错）。
     */
    source: string;
    /** 来源消息的可靠行身份（`chat_entries.seq`；与 `source` 同源，空/老数据可能没有） */
    sourceSeq?: number;
    status: WorkItemStatus;
    /** 创建序：只用于稳定排序（同父兄弟的先后也按它），不随状态变化重排 */
    seq: number;
    createdAt: number;
    updatedAt: number;
    /** 当前被指派的 worker bot（= active 租约的 worker_bot_id）；null = 未指派（批 11 / u42） */
    assigneeBotId: string | null;
    /** worker 的交付正文（写校验走 fencing token） */
    deliverable: string;
    /** worker 的回执（做了什么 + 证据） */
    receipt: string;
}

/** 写 workitem：`id` / `seq` / 时间戳缺省由 store 补（新 workitem 的 id 走 counters，永不回收） */
export type WorkItemInput = Omit<
    WorkItemRecord,
    | 'id'
    | 'number'
    | 'seq'
    | 'createdAt'
    | 'updatedAt'
    | 'source'
    | 'workitem'
    | 'assigneeBotId'
    | 'deliverable'
    | 'receipt'
> & {
    id?: string;
    /** 用户WorkItem全文（这条工作唯一的「名字」）。更新时缺省沿用库里已有的 */
    workitem?: string;
    /**
     * 来自哪句人话（`entity_items.id`）。缺省沿用库里已有的；新建缺省空串。
     * 同样**不设成必填**：宿主盖章是锦上添花，缺了不该让写入失败。
     */
    source?: string;
    createdAt?: number;
    updatedAt?: number;
    /**
     * 显式给的 id 允许**是新的**（agent 自起的 key，见 `tools/workItems.ts` 的 `workitem_upsert`）。
     * 缺省 false：`u<n>` 号只能由 counters 发，否则「不回收」就破了。
     * 已存在的 id 永远走更新，`allowNewId` 不影响它。
     */
    allowNewId?: boolean;
};

/**
 * 批次的**派生状态**（2026-12-20 用户裁：状态按内容派生，删 prep / active 手工二态）：
 *   · `closed`          —— 已收（落库：`closed_at` 非空）
 *   · `awaiting_accept` —— 未关闭 + 批内WorkItem全 done（等人点验收）
 *   · `in_progress`     —— 未关闭 + 还有WorkItem是 open
 *   · `not_started`     —— 未关闭 + 批里还没有WorkItem
 *
 * 多条批可以同时 `in_progress` / `awaiting_accept`（不再有「唯一进行中」槽位）。
 * 「最近在做」不是状态 —— 由 `updatedAt` 派生（UI 置顶显示），不排他。
 */
const BATCH_STATUSES = ['not_started', 'in_progress', 'awaiting_accept', 'closed'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

/** 批次的一个 git 现场（三个空串 = 还没填） */
export interface BatchGit {
    worktree: string;
    branch: string;
    pr: string;
}

/** 写批时的现场项：字段缺省按空串归一（整列替换） */
export type BatchGitInput = Partial<BatchGit>;

/**
 * 当前工作包（`task_batches` 一行）—— **批级内容的唯一落脚处**（2026-12-12 用户定）。
 *
 * 与 workitem 的分工：workitem 只回答「要什么」；「这几条怎么做 / 一起勾的 todo / 一次验完的场景 /
 * 跨条不变量 / worktree 与 PR」只写在这里一份。改一处就改到位 —— 不再往某一条 workitem 里塞。
 *
 * 地基（逐条见下面的字段注释；用法与判据见 `.diy/knowledge/rule/workItems.md`）：
 *   · 状态按内容派生（2026-12-20）：closed 落库，其余由批内WorkItem算 —— 不再有「唯一 active」。
 *   · 引用**单向**：批次持有 `workItems`（workitem id，有序 = 做的顺序），workitem 不存 batch。
 *   · 批次不是父节点，workitem 不升级成容器（账本仍然只有一级）。
 */
/** 批次上一条「人的修改要求」的三态（2026-12-13 用户裁：修改要求只挂在批次上） */
export type BatchNoteState = 'todo' | 'check' | 'done';

export interface BatchNote {
    /** 批内唯一（`n1` / `n2`…）：bot 盖章、人收掉都靠它 */
    id: string;
    /** 人写的那句「哪里不行」 */
    text: string;
    /** todo = 等 bot 改；check = bot 说改完了、等人复查；done = 人收掉 */
    state: BatchNoteState;
    /** bot 的答复（改在哪）；空 = 还没答 */
    reply: string;
    at: number;
}

export interface BatchRecord {
    taskId: string;
    /** 任务内递增的批号（`1` / `2`…，界面显示「批 1」）；已关的批号不回收 */
    id: string;
    /** 这批的一句话（「执行视图的表格重做」） */
    title: string;
    /** 批只记当前阶段（批 24）：`{ current: stageId | '__assess__' | null }`；NULL = 无 flow（任务未启用工作） */
    flow: BatchFlowState | null;
    /** 这一批是哪几条 workitem：**有序 = 做的顺序**（不是集合，顺序是信息） */
    workItems: string[];
    /** 这几条怎么做（整批一份：步骤 / 改哪片代码 / 怎么验） */
    plan: string;
    /** 整批统一的勾（形状同 workitem 的 todos）：bot 勾完、人一次验收 */
    todos: WorkItemTodo[];
    /** 这批活落在哪些 git 现场（可多个：跨仓库 / 多 worktree）；空数组 = 还没填 */
    git: BatchGit[];
    /** 人的修改要求（一批一份；按写的时间正序）。没收掉的会挡住收批 */
    notes: BatchNote[];
    status: BatchStatus;
    createdAt: number;
    /** 最后一次活动（写批 / 批内WorkItem变更）—— 「最近在做」的排序依据（u35） */
    updatedAt: number;
    /** 收批时刻；`null` = 还开着 */
    closedAt: number | null;
    /** 收批原因：accept = 验收收口（人点验收 / 自动挡 accept）；cancel = 取消（可 restore）；null = 开着 / 旧数据 */
    closedReason: BatchCloseReason | null;
}

export type BatchCloseReason = 'accept' | 'cancel';

/**
 * 写一批：`id` 不给 = 开新的一批（由 counters 发号）；给了 = 改已有的（键不存在就报错）。
 * 其余字段缺省 = **沿用库里已有的**（改一处不该把别的抹掉）。
 */
export interface BatchInput {
    taskId: string;
    id?: string;
    /** 整列替换（只有修改要求的写手该动它：`annotateBatchNote` / `replyBatchNote` / `resolveBatchNote`） */
    notes?: BatchNote[];
    title?: string;
    /** flow 状态整份替换（`{ current }`）；`null` = 清空；缺省 = 沿用 */
    flow?: BatchFlowState | null;
    workItems?: readonly string[];
    plan?: string;
    todos?: WorkItemTodo[];
    /** 整列替换；空项（三字段全空）会被丢掉 */
    git?: readonly BatchGitInput[];
    closedAt?: number | null;
    closedReason?: BatchCloseReason | null;
    createdAt?: number;
}


/** WorkItem / 批次写入的旁路钩子（2026-12-20：账本变更改走房间事件订阅，不再轮询） */
export interface WorkItemStoreHooks {
    /** WorkItem / 批次真的写入了（任何路径：工具 / RPC / 测试）—— 宿主拿它广播 `ledger.changed` */
    onLedgerChange?: (taskId: string) => void;
}

export * from './leases.js';

export function createWorkItemStore(db: DbWriter, hooks: WorkItemStoreHooks = {}) {
    const notifyLedger = (taskId: string): void => {
        hooks.onLedgerChange?.(taskId);
    };
    // ── workitem（任务私有的WorkItem账本树）──────────────────────────
    //
    // 与 entity_links 是**两套结构**：实体关系图（task ↔ task，有外键）和任务内部的父子树。
    // 不复用 entity_links 是因为 workitem 不是实体（无 identity 行 / 不进侧栏 / 不占 #号）——
    // 而 entity_links 有 `REFERENCES entities(id)` 外键。

    const readWorkItemRow = (row: Record<string, unknown>): WorkItemRecord => ({
        taskId: String(row['task_id']),
        id: String(row['id']),
        workitem: row['workitem'] === null || row['workitem'] === undefined ? '' : String(row['workitem']),
        source:
            row['source_message_id'] === null || row['source_message_id'] === undefined
                ? ''
                : String(row['source_message_id']),
        ...(row['source_entry_seq'] === null || row['source_entry_seq'] === undefined
            ? {}
            : { sourceSeq: Number(row['source_entry_seq']) }),
        status: String(row['status']) as WorkItemStatus,
        number: Number(row['number'] ?? 0),
        seq: Number(row['seq']),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
        assigneeBotId:
            row['assignee_bot_id'] === null || row['assignee_bot_id'] === undefined
                ? null
                : String(row['assignee_bot_id']),
        deliverable: row['deliverable'] == null ? '' : String(row['deliverable']),
        receipt: row['receipt'] == null ? '' : String(row['receipt']),
    });

    const readWorkItem = (taskId: string, workItemId: string): WorkItemRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_items WHERE task_id = ? AND id = ?').get(taskId, workItemId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readWorkItemRow(row);
    };

    /**
     * 分配 workitem id（`u1` / `u2`…）。scope 按 task 分开 —— 删掉的号**不会被后来者顶替**
     *（同 task 内 u3 永远是 u3），这也是「聊天里引用过的号还能对得上」的前提。
     */
    /** 任务内递增的**号**（`#3`）；scope 与 id 分开，号一旦发出永不回收。
     *
     * 号必须与库里**已有的号**对齐（不能只看计数器）：迁移 / 导入进来的旧号（`1,6,12,17,25`…）
     * 没走过计数器，计数器还停在起点 —— 这时只按计数器发就会重新发出 `u6`（id = `u<号>`），
     * `ON CONFLICT(task_id, id) DO UPDATE` 于是**覆盖掉已有的那条WorkItem**（实测 2026-12-17：
     * 批 1 的 u1 被一条新WorkItem顶掉）。所以取 `max(计数器 + 1, MAX(number) + 2)`：
     * 既保持「删掉的号不回收」（计数器单调），又保证新号 ≥ 库里最大号 + 1。
     */
    const allocateWorkItemNumber = (taskId: string): number => {
        const row = db
            .prepare(
                'INSERT INTO work_counters (scope, next) VALUES (?, COALESCE((SELECT MAX(number) FROM work_items WHERE task_id = ?), 0) + 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next + 1, excluded.next) ' +
                    'RETURNING next - 1 AS n',
            )
            .get(`workitemnum:${taskId}`, taskId) as { n: number };
        return Number(row.n);
    };

    const _allocateWorkItemId = (taskId: string): string => {
        const row = db
            .prepare(
                'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`workitem:${taskId}`) as { n: number };
        return `u${Number(row.n)}`;
    };

    /** 从 chat_entries 解来源消息的行号（同 task 房内按 item.id 取最新一条；没有就 undefined） */
    const resolveSourceSeq = (taskId: string, source: string): number | undefined => {
        if (source === '') return undefined;
        try {
            const row = db
                .prepare('SELECT seq FROM chat_entries WHERE chat_id = ? AND item_id = ? ORDER BY seq DESC LIMIT 1')
                .get(taskId, source) as { seq?: number } | undefined;
            return row?.seq === undefined ? undefined : Number(row.seq);
        } catch {
            return undefined; // work 单测可能只建了 work_* 表（没有 chat_entries）
        }
    };

    const writeWorkItem = (input: WorkItemInput): WorkItemRecord => {
        // WorkItem全文是这条工作唯一的名字：空串等于「没有这条工作」，不该被写进去。
        const explicitWorkItem = input.workitem;
        const workItemText = (explicitWorkItem ?? '').trim();
        if (!isWorkItemStatus(input.status)) {
            throw new Error(`workitem 状态不合法：${input.status}（只有 ${WORKITEM_STATUSES.join(' / ')}）`);
        }
        const previous = input.id === undefined ? undefined : readWorkItem(input.taskId, input.id);
        // 新建必须带WorkItem：`workitem` 是这条工作唯一的名字，空串等于「没有这条工作」
        if (workItemText === '' && previous === undefined) {
            throw new Error('workitem 的 workitem（WorkItem全文）不能为空');
        }
        // 显式给的 id 必须已存在 —— 除非调用方声明它就是新 key（`allowNewId`）。
        // 默认严格：`u<n>` 的「不回收」靠这条守住，随手传 id 不该悄悄建节点。
        if (input.id !== undefined && previous === undefined) {
            if (input.allowNewId !== true) {
                throw new Error(`workitem 不存在：${input.id}（新 workitem 不要传 id，由 store 分配）`);
            }
            if (input.id.trim() === '') throw new Error('workitem 的 id 不能为空');
        }
        const now = Date.now();
        // seq 的作用域 = **整个任务**（2026-12-09 一级账本：没有父，也就没有「同父兄弟」这层）
        const nextSeq = (
            db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM work_items WHERE task_id = ?').get(input.taskId) as {
                n: number;
            }
        ).n;
        const source = input.source ?? previous?.source ?? '';
        const sourceSeq =
            input.sourceSeq ??
            (source === previous?.source && previous?.sourceSeq !== undefined
                ? previous.sourceSeq
                : resolveSourceSeq(input.taskId, source));
        const record: WorkItemRecord = {
            taskId: input.taskId,
            // 号只在**新建**时分配；改标题/换挂点都不动它（否则「#3」会漂成别的WorkItem）
            // 号用**计数器**分配（不是 `MAX(number)+1`）：删掉的号不能回收 ——
            // 「#3 是那条WorkItem」这句话得永远成立，否则聊天里引用过的号会指到别人身上。
            number: previous?.number ?? allocateWorkItemNumber(input.taskId),
            // id **与号同源**（`u3` ⇔ `#3`）：身份只有一个，显示由号承担（2026-12-01 用户裁：
            // 「迁移到 number 吧」）。测试/导入可以显式给 id（`allowNewId`），其余一律系统分配。
            id: previous?.id ?? input.id ?? '',
            // WorkItem全文：显式给的优先，其次沿用库里的
            workitem: explicitWorkItem ?? previous?.workitem ?? workItemText,
            // 来源同理：只在显式给的时候覆盖（重跑一遍 workitem_upsert 不会把来源抹成空）
            source,
            ...(sourceSeq === undefined ? {} : { sourceSeq }),
            status: input.status,
            seq: previous === undefined ? Number(nextSeq) : previous.seq,
            createdAt: previous?.createdAt ?? input.createdAt ?? now,
            updatedAt: input.updatedAt ?? now,
            assigneeBotId: previous?.assigneeBotId ?? null,
            deliverable: previous?.deliverable ?? '',
            receipt: previous?.receipt ?? '',
        };
        record.id = record.id === '' ? `u${record.number}` : record.id;
        db.prepare(
            'INSERT INTO work_items (task_id, id, number, workitem, source_message_id, source_entry_seq, status, seq, created_at, updated_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?) ' +
                // number 不进 UPDATE 子句：号是身份，不是可变属性
                'ON CONFLICT(task_id, id) DO UPDATE SET workitem=?, source_message_id=?, source_entry_seq=?, status=?, updated_at=?',
        ).run(
            record.taskId,
            record.id,
            record.number,
            record.workitem,
            record.source,
            record.sourceSeq ?? null,
            record.status,
            record.seq,
            record.createdAt,
            record.updatedAt,
            record.workitem,
            record.source,
            record.sourceSeq ?? null,
            record.status,
            record.updatedAt,
        );
        // 「最近活动」自动派生（u35）：WorkItem一写，包含它的批 updated_at 跟着走（「最近在做」置顶用）
        const batchRows = db.prepare('SELECT id, work_items FROM work_batches WHERE task_id = ?').all(input.taskId) as Array<{
            id: string;
            work_items: string;
        }>;
        for (const batch of batchRows) {
            if (!parseBatchWorkItems(batch.work_items).includes(record.id)) continue;
            db.prepare('UPDATE work_batches SET updated_at = ? WHERE task_id = ? AND id = ?').run(now, input.taskId, batch.id);
        }
        notifyLedger(input.taskId);
        return record;
    };

    /** 删一条 workitem（2026-12-09 起账本只有一级：没有子项要处理，删就是删这一条） */
    const dropWorkItem = (taskId: string, workItemId: string): boolean => {
        const result = db.prepare('DELETE FROM work_items WHERE task_id = ? AND id = ?').run(taskId, workItemId);
        const removed = Number(result.changes) > 0;
        if (removed) notifyLedger(taskId);
        return removed;
    };

    // ── 当前工作包（task_batches）──────────────────────────────
    //
    // 为什么单开一套读写而不是继续用 `work_items.batch` 标签（2026-12-12 用户定）：
    // 批级内容（这批怎么做 / 统一的勾 / 一次验完的场景 / 跨条不变量 / worktree 与 PR）
    // 在标签模型里只能塞进某一条 workitem，同一句话抄几份。

    /** `work_batches.work_items` 列：JSON 数组，**有序**（顺序就是做的先后） */
    const parseBatchWorkItems = (value: unknown): string[] => {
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

    /** 一个现场项：非对象 / 三字段全空 → undefined（丢掉） */
    const readGitSite = (value: unknown): BatchGit | undefined => {
        if (typeof value !== 'object' || value === null) return undefined;
        const row = value as Record<string, unknown>;
        const pick = (key: string): string => (typeof row[key] === 'string' ? String(row[key]) : '');
        const site = { worktree: pick('worktree'), branch: pick('branch'), pr: pick('pr') };
        return site.worktree === '' && site.branch === '' && site.pr === '' ? undefined : site;
    };

    /**
     * 库里的 git JSON → 现场列表。
     * **兼容旧数据**：2026-12-22 之前存的是单个对象 `{worktree,branch,pr}` → 读成单元素数组。
     */
    const parseBatchGit = (value: unknown): BatchGit[] => {
        if (value === undefined || value === null) return [];
        let raw: unknown = value;
        if (typeof value === 'string') {
            if (value.trim() === '') return [];
            try {
                raw = JSON.parse(value);
            } catch {
                return [];
            }
        }
        const items = Array.isArray(raw) ? raw : [raw];
        const out: BatchGit[] = [];
        for (const item of items) {
            const site = readGitSite(item);
            if (site !== undefined) out.push(site);
        }
        return out;
    };

    const normalizeBatchGit = (sites: readonly BatchGitInput[]): BatchGit[] => parseBatchGit(sites);

    const readBatchNotes = (raw: unknown): BatchNote[] => {
        if (typeof raw !== 'string' || raw === '') return [];
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return [];
        }
        if (!Array.isArray(parsed)) return [];
        const out: BatchNote[] = [];
        for (const item of parsed) {
            if (typeof item !== 'object' || item === null) continue;
            const row = item as Record<string, unknown>;
            const state = String(row['state'] ?? 'todo');
            out.push({
                id: String(row['id'] ?? ''),
                text: String(row['text'] ?? ''),
                state: (state === 'check' || state === 'done' ? state : 'todo') as BatchNoteState,
                reply: String(row['reply'] ?? ''),
                at: Number(row['at'] ?? 0),
            });
        }
        return out.filter((note) => note.id !== '');
    };

    /** 任务里WorkItem的状态表（派生批状态 / 触碰批 updated_at 用） */
    const workItemStatusMap = (taskId: string): Map<string, WorkItemStatus> =>
        new Map(
            (
                db.prepare('SELECT id, status FROM work_items WHERE task_id = ?').all(taskId) as Array<{
                    id: string;
                    status: string;
                }>
            ).map((row) => [row.id, row.status as WorkItemStatus] as const),
        );

    /**
     * 批状态的**唯一算法**（2026-12-20 用户裁：按内容派生）。落库只有 open / closed，
     * 展示态从「是不是已收 + 批内WorkItem有没有 open」算出来。
     *
     * 批 22 / u69：真正算法已搬到 protocol 的 `deriveBatchStatus`（多一个 flowDone 入参）。
     * store 不认识 flows 配置（在装配层），所以这里 flowDone 恒传 true；
     * 带 flow 的边界（RPC / 上下文 / 工具摘要）再用 `statusWithFlow` 补上。
     */
    const deriveBatchStatus = (
        closedAt: number | null,
        workItems: readonly string[],
        statusOf: ReadonlyMap<string, WorkItemStatus>,
    ): BatchStatus => {
        const present = workItems.filter((id) => statusOf.has(id));
        return deriveBatchStatusOf({
            closed: closedAt !== null,
            workItemStatuses: present.map((id) => statusOf.get(id) ?? 'open'),
            flowDone: true,
        });
    };

    const readBatchRow = (row: Record<string, unknown>, statusOf: ReadonlyMap<string, WorkItemStatus>): BatchRecord => {
        const workItems = parseBatchWorkItems(row['work_items']);
        const closedAt = row['closed_at'] === null || row['closed_at'] === undefined ? null : Number(row['closed_at']);
        const rawReason = row['closed_reason'];
        const closedReason: BatchCloseReason | null =
            rawReason === 'accept' || rawReason === 'cancel' ? rawReason : null;
        const createdAt = Number(row['created_at']);
        return {
            taskId: String(row['task_id']),
            id: String(row['id']),
            title: String(row['title'] ?? ''),
            flow: parseBatchFlowState(row['flow']),
            workItems,
            plan: String(row['plan'] ?? ''),
            todos: parseWorkItemTodos(row['todos']),
            git: parseBatchGit(row['git']),
            notes: readBatchNotes(row['notes']),
            status: deriveBatchStatus(closedAt, workItems, statusOf),
            createdAt,
            updatedAt: Number(row['updated_at'] ?? createdAt),
            closedAt,
            closedReason,
        };
    };

    const readBatch = (taskId: string, batchId: string): BatchRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_batches WHERE task_id = ? AND id = ?').get(taskId, batchId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readBatchRow(row, workItemStatusMap(taskId));
    };

    /** 批号（`1` / `2`…）：按任务递增，已关的号不回收（和 `#号` 同一个道理） */
    const allocateBatchId = (taskId: string): string => {
        const row = db
            .prepare(
                'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`batch:${taskId}`) as { n: number };
        return String(row.n);
    };

    /**
     * `workItems` 清洗：去空白 / 去重（保首次出现的顺序）/ 每一条都必须是这个任务里存在的 workitem。
     *
     * 为何在这里校验而不是只在 RPC：开批的入口有好几条（工具 / RPC / 测试脚本），
     * 只挡一条就是只挡了 UI 那条。
     */
    const normalizeWorkItems = (taskId: string, ids: readonly string[]): string[] => {
        const out: string[] = [];
        for (const raw of ids) {
            const id = raw.trim();
            if (id === '' || out.includes(id)) continue;
            if (readWorkItem(taskId, id) === undefined) throw new Error(`批次里引用了不存在的WorkItem：${id}`);
            out.push(id);
        }
        return out;
    };

    const writeBatch = (input: BatchInput): BatchRecord => {
        const previous = input.id === undefined ? undefined : readBatch(input.taskId, input.id);
        if (input.id !== undefined && previous === undefined) {
            throw new Error(`批次不存在：${input.id}（开新的一批不要传 id）`);
        }
        const now = Date.now();
        const id = previous?.id ?? allocateBatchId(input.taskId);
        const workItems =
            input.workItems === undefined
                ? previous?.workItems ?? []
                : normalizeWorkItems(input.taskId, input.workItems);
        // 落库只记 closed_at（null = 开着）；展示态在读出时派生。改 closedAt = 收 / 恢复。
        const closedAt = input.closedAt !== undefined ? input.closedAt : previous?.closedAt ?? null;
        // 收批原因：开着（closedAt=null）不记；恢复时不删原因（保持与 closedAt 同进同退）
        const closedReason =
            closedAt === null ? null : input.closedReason !== undefined ? input.closedReason : previous?.closedReason ?? null;
        const flow = input.flow === undefined ? previous?.flow ?? null : input.flow;
        const record: BatchRecord = {
            taskId: input.taskId,
            id,
            title: input.title ?? previous?.title ?? '',
            flow,
            workItems,
            plan: input.plan ?? previous?.plan ?? '',
            todos: input.todos ?? previous?.todos ?? [],
            git: input.git === undefined ? previous?.git ?? [] : normalizeBatchGit(input.git),
            notes: input.notes ?? previous?.notes ?? [],
            status: deriveBatchStatus(closedAt, workItems, workItemStatusMap(input.taskId)),
            createdAt: previous?.createdAt ?? input.createdAt ?? now,
            updatedAt: now,
            closedAt,
            closedReason,
        };
        db.prepare(
            'INSERT INTO work_batches (task_id, id, title, flow, work_items, plan, todos, git, notes, status, created_at, closed_at, closed_reason, updated_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
                'ON CONFLICT(task_id, id) DO UPDATE SET title=?, flow=?, work_items=?, plan=?, todos=?, ' +
                'git=?, notes=?, status=?, closed_at=?, closed_reason=?, updated_at=?',
        ).run(
            record.taskId,
            record.id,
            record.title,
            record.flow === null ? null : JSON.stringify(record.flow),
            JSON.stringify(record.workItems),
            record.plan,
            JSON.stringify(record.todos),
            JSON.stringify(record.git),
            JSON.stringify(record.notes),
            record.closedAt === null ? 'open' : 'closed',
            record.createdAt,
            record.closedAt,
            record.closedReason,
            record.updatedAt,
            record.title,
            record.flow === null ? null : JSON.stringify(record.flow),
            JSON.stringify(record.workItems),
            record.plan,
            JSON.stringify(record.todos),
            JSON.stringify(record.git),
            JSON.stringify(record.notes),
            record.closedAt === null ? 'open' : 'closed',
            record.closedAt,
            record.closedReason,
            record.updatedAt,
        );
        notifyLedger(input.taskId);
        return record;
    };

    /** 找要操作的那一批：batchId 必填（2026-12-20：没有「当前批」了 —— 可以有多批同时进行中） */
    const batchOrThrow = (taskId: string, batchId?: string): BatchRecord => {
        if (batchId === undefined) throw new Error('要给 batch：哪一批（现在可以有多批同时进行，没有「当前批」了）');
        const batch = readBatch(taskId, batchId);
        if (batch === undefined) throw new Error(`批次不存在：${batchId}`);
        return batch;
    };

    /**
     * 验收收批（2026-12-16 用户裁：**人只对整批点验收**）：
     *   · 这道闸看的是**WorkItem是否都被 bot 标成 `done`**（不再看 todo —— todo 是 bot 的内部记录）；
     *   · 没收掉的修改要求仍挡收批（人的修改要求没闭环）；
     *   · 通过后把 `done` 的条目全部 `closed`、这批 `closed`。
     */
    const acceptBatchWorkItems = (
        taskId: string,
        batchId: string | undefined,
        flow?: { catalog: FlowCatalog | null | undefined; taskFlowId: string | null | undefined },
    ): { batch: BatchRecord; closed: string[] } => {
        const batch = batchOrThrow(taskId, batchId);
        if (batch.status === 'closed') throw new Error(`批 ${batch.id} 已经收过了`);
        // 任何未关闭的批都能直接验收（2026-12-17 用户）—— 只按WorkItem是否全 done + 修改要求是否收掉两道闸判。
        const pendingNotes = batch.notes.filter((note) => note.state !== 'done');
        if (pendingNotes.length > 0) {
            throw new Error(
                `批 ${batch.id} 还有 ${String(pendingNotes.length)} 条修改要求没收掉（「${(pendingNotes[0]?.text ?? '').slice(0, 40)}」）` +
                    '——先按修改要求改完、人复查收掉，再收批',
            );
        }
        const pendingWorkItems = batch.workItems.filter((workItemId) => {
            const workitem = readWorkItem(taskId, workItemId);
            return workitem !== undefined && workitem.status === 'open';
        });
        if (pendingWorkItems.length > 0) {
            const first = readWorkItem(taskId, pendingWorkItems[0]!);
            throw new Error(
                `批 ${batch.id} 还有 ${String(pendingWorkItems.length)} 条WorkItem没标完成（「${(first?.workitem ?? '').trim().split('\n')[0]?.slice(0, 30) ?? ''}」）` +
                    '——bot 标完成（status: done）后，人才能验收',
            );
        }
        // 第三道闸（批 24）：flow 侧要求 current === null（走完；不做的阶段用 skip 跳过）
        const view = batchFlowView(flow?.catalog, flow?.taskFlowId ?? null, batch.flow);
        const flowError = flowGateError(view);
        if (flowError !== undefined) {
            throw new Error(`批 ${batch.id} ${flowError}`);
        }
        const closed: string[] = [];
        for (const workItemId of batch.workItems) {
            const workitem = readWorkItem(taskId, workItemId);
            if (workitem === undefined || workitem.status === 'closed') continue;
            writeWorkItem({ ...workitem, status: 'closed' });
            closed.push(workItemId);
        }
        const next = writeBatch({ taskId, id: batch.id, closedAt: Date.now(), closedReason: 'accept' });
        return { batch: next, closed };
    };

    // ── 执行事件（work_flow_events，批 24）：只追加历史，不作闸门 ──────────────

    const appendFlowEvent = (event: FlowEventRecord): void => {
        db.prepare(
            'INSERT INTO work_flow_events (task_id, batch_id, at, kind, from_stage, to_stage, flow_id, "by", reason) VALUES (?,?,?,?,?,?,?,?,?)',
        ).run(
            event.taskId,
            event.batchId,
            event.at,
            event.kind,
            event.from,
            event.to,
            event.flowId,
            event.by,
            event.reason ?? null,
        );
    };

    const readFlowEventRow = (row: Record<string, unknown>): FlowEventRecord => ({
        taskId: String(row['task_id']),
        batchId: String(row['batch_id']),
        at: Number(row['at']),
        kind: String(row['kind']) as FlowEventRecord['kind'],
        from: row['from_stage'] === null ? null : String(row['from_stage']),
        to: row['to_stage'] === null ? null : String(row['to_stage']),
        flowId: String(row['flow_id']),
        by: String(row['by']) as FlowEventRecord['by'],
        ...(row['reason'] === null || row['reason'] === undefined ? {} : { reason: String(row['reason']) }),
    });

    const listFlowEvents = (taskId: string, batchId?: string): FlowEventRecord[] => {
        const cols =
            'SELECT task_id, batch_id, at, kind, from_stage, to_stage, flow_id, "by", reason FROM work_flow_events';
        const rows = (
            batchId === undefined
                ? db.prepare(`${cols} WHERE task_id = ? ORDER BY at ASC, rowid ASC`).all(taskId)
                : db.prepare(`${cols} WHERE task_id = ? AND batch_id = ? ORDER BY at ASC, rowid ASC`).all(taskId, batchId)
        ) as Array<Record<string, unknown>>;
        return rows.map(readFlowEventRow);
    };

    /**
     * 阶段动作（批 24）：advance / skip / reject / assess —— 纯判据在 protocol.transitionFlow；
     * 一次落库：改 `work_batches.flow = { current }` + 追加一条执行事件（只追加，不作闸门）。
     */
    const moveBatchFlow = (
        taskId: string,
        batchId: string,
        action: FlowMove,
        opts: { target?: string; reason?: string; by?: 'human' | 'bot' },
        ctx: { catalog: FlowCatalog | null | undefined; taskFlowId: string | null | undefined },
    ): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        if (batch.status === 'closed') throw new Error(`批 ${batch.id} 已经收过了`);
        const flowDef = flowById(ctx.catalog, ctx.taskFlowId ?? null);
        if (flowDef === undefined) throw new Error(`批 ${batch.id} 没有 flow（任务未启用工作）——没有阶段可操作`);
        const before = batchFlowView(ctx.catalog, ctx.taskFlowId, batch.flow);
        const next = transitionFlow(flowDef, batch.flow, action, opts.target);
        const updated = writeBatch({ taskId, id: batch.id, flow: { current: next } });
        appendFlowEvent({
            taskId,
            batchId: batch.id,
            at: Date.now(),
            kind: action,
            from: before.current,
            to: next,
            flowId: flowDef.id,
            by: opts.by ?? 'human',
            ...(opts.reason === undefined || opts.reason === '' ? {} : { reason: opts.reason }),
        });
        return updated;
    };

    /** 批内下一个修改要求号（`n1` / `n2`…）：号不回收，已收掉的也占着 */
    const nextBatchNoteId = (notes: readonly BatchNote[]): string =>
        `n${String(notes.reduce((max, note) => Math.max(max, Number(note.id.replace(/\D/g, '') || 0)), 0) + 1)}`;

    /**
     * 人写一条修改要求（2026-12-13 用户裁：只在批次卡上写，永远对整批）。
     *
     * 顺手把批里**还 open 的条目**退回去？不退 —— 修改要求是「这批的活没验收通过」，
     * 收批本来就被它挡着；单条状态只跟着「做没做完」，不跟「验收过没过」。
     */
    const annotateBatchNoteRow = (taskId: string, text: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        const body = text.trim();
        if (body === '') throw new Error('修改要求不能为空 —— 说清楚哪里不行');
        const note: BatchNote = {
            id: nextBatchNoteId(batch.notes),
            text: body,
            state: 'todo',
            reply: '',
            at: Date.now(),
        };
        return writeBatch({ taskId, id: batch.id, notes: [...batch.notes, note] });
    };

    /** bot 盖章：`todo → check`（不许跳级：没改完就不能说改完了） */
    const replyBatchNoteRow = (taskId: string, noteId: string, reply: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        const note = batch.notes.find((item) => item.id === noteId);
        if (note === undefined) throw new Error(`批 ${batch.id} 没有这条修改要求：${noteId}`);
        if (note.state !== 'todo') throw new Error(`这条修改要求不在「待改」状态（现在是 ${note.state}），不用再盖章`);
        const body = reply.trim();
        if (body === '') throw new Error('盖章要写一句「改在哪」—— 人抬头才知道回来复查什么');
        return writeBatch({
            taskId,
            id: batch.id,
            notes: batch.notes.map((item) => (item.id === noteId ? { ...item, state: 'check', reply: body } : item)),
        });
    };

    /** 人收掉：`check → done`（收掉是人的动作，bot 动不了） */
    const resolveBatchNoteRow = (taskId: string, noteId: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        const note = batch.notes.find((item) => item.id === noteId);
        if (note === undefined) throw new Error(`批 ${batch.id} 没有这条修改要求：${noteId}`);
        if (note.state === 'done') throw new Error('这条修改要求已经收掉了');
        return writeBatch({
            taskId,
            id: batch.id,
            notes: batch.notes.map((item) => (item.id === noteId ? { ...item, state: 'done' } : item)),
        });
    };

    /**
     * 人删掉一条修改要求（2026-12-20 用户裁）：自己提的修改要求作废了（写错 / 不需要了）就删掉，
     * 不再挡验收。只删这一条，批里其他内容不动。
     */
    const removeBatchNoteRow = (taskId: string, noteId: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        const note = batch.notes.find((item) => item.id === noteId);
        if (note === undefined) throw new Error(`批 ${batch.id} 没有这条修改要求：${noteId}`);
        return writeBatch({
            taskId,
            id: batch.id,
            notes: batch.notes.filter((item) => item.id !== noteId),
        });
    };

    const dropBatchWorkItemRow = (taskId: string, workItemId: string, batchId?: string): BatchRecord => {
        const batch = batchOrThrow(taskId, batchId);
        if (!batch.workItems.includes(workItemId)) throw new Error(`${workItemId} 不在批 ${batch.id} 里`);
        return writeBatch({
            taskId,
            id: batch.id,
            workItems: batch.workItems.filter((id) => id !== workItemId),
        });
    };


    const listWorkItems = (taskId: string): WorkItemRecord[] => {
        const rows = db.prepare('SELECT * FROM work_items WHERE task_id = ? ORDER BY seq ASC').all(taskId) as Array<
            Record<string, unknown>
        >;
        return rows.map(readWorkItemRow);
    };

    const listBatches = (taskId: string): BatchRecord[] => {
        const rows = db.prepare('SELECT * FROM work_batches WHERE task_id = ? ORDER BY created_at ASC, rowid ASC').all(taskId) as Array<
            Record<string, unknown>
        >;
        const statusOf = workItemStatusMap(taskId);
        return rows.map((row) => readBatchRow(row, statusOf));
    };

    return {
        listWorkItems,
        listBatches,
        readWorkItem,
        writeWorkItem,
        dropWorkItem,
        readBatch,
        writeBatch,
        acceptBatch: acceptBatchWorkItems,
        appendFlowEvent,
        listFlowEvents,
        moveBatchFlow,
        annotateBatchNote: annotateBatchNoteRow,
        replyBatchNote: replyBatchNoteRow,
        resolveBatchNote: resolveBatchNoteRow,
        removeBatchNote: removeBatchNoteRow,
        dropBatchWorkItem: dropBatchWorkItemRow,
    };
}

// ── 任务 / 项目域（tasks / projects / counters）──────────────────────────────
//
// 2026-12-15（#73）：从 entity-runtime 的 db.ts 搬来。写入口带两个宿主依赖：
// `transaction`（可重入事务）与 `writeLegacyIdentity`（老库搬家期补身份行，新库里是空操作）。
// 本包不碰文件系统（任务行不再导 `task.md`，2026-12-21）。

export interface TaskStoreDeps {
    transaction<T>(fn: () => T): T;
    writeLegacyIdentity(id: string, type: string, createdAt: number): void;
}

const TASK_STATUSES = ['open', 'closed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STATUS_SET = new Set<string>(TASK_STATUSES);

/** 历史三态 → 两态。只给迁移与老库搬家（`rooms.data`）用，写入路径不再认这些词 */
export const LEGACY_TASK_STATUS: Readonly<Record<string, TaskStatus>> = {
    todo: 'open',
    doing: 'open',
    done: 'closed',
};

/** 任务域记录（`tasks` 一行）—— 真源。`Chat` 只是它的线上投影（给旧 UI 用） */
export interface TaskRecord {
    id: string;
    /** 实例内的显示号：不回收、不重分配（换项目 / 换目录都不变） */
    number: number;
    title: string;
    /**
     * 所属项目。**必填**（2026-12-02 起）：没有项目就不成一个任务。
     *
     * 以前这里是 `string | null`，类型允许「没有归属」，于是一路 `?? null` 落库，
     * 侧栏只能拿「未归属」分组兜底显示。现在三处一起收紧：建表 NOT NULL + 外键、
     * `writeTask` 先校验、迁移 039 把存量归到收容项目。类型跟着收，是为了让
     * 「没归属」这种状态**根本写不出来**，而不是写在注释里靠人记。
     */
    projectId: string;
    /** 工作目录（项目目录的覆盖，可指向任意 worktree）；列名 `dir` */
    dir: string | null;
    status: string;
    closedAt: number | null;
    /**
     * 置顶时刻：有值 = 被 pin 到侧栏顶部「置顶」区，值就是 pin 的那一刻（侧栏按它倒序）。
     *
     * 与 `closedAt` 同一形状（时刻当状态，NULL = 没置顶），不是布尔 —— 侧栏要拿它排序。
     * 关闭任务时由 UI 一并清掉（`setChatStatus` 写 `pinnedAt: null`）：置顶区只列未关闭的，
     * 留一个看不见的 pin 会让「重开后突然又回到顶上」。
     */
    pinnedAt: number | null;
    createdAt: number;
    /** 最后一次**内容变化**的时刻（启动时的重复保存不算） */
    updatedAt: number;
    /** 工作流（批 24）：task 级统一；null = 普通态（默认工作态；有值 = 工作流态） */
    flowId?: string | null;
    /** 审批挡覆写（批 24 v3）：null = 跟随全局默认；'auto' 自动挡（agent 自行决定）| 'human' 人参与 */
    approvalMode?: ApprovalMode | null;
}

/** 写任务：`number` / `createdAt` / `updatedAt` 缺省由 store 补（number 走 counters，永不回收） */
export type TaskInput = Omit<TaskRecord, 'number' | 'createdAt' | 'updatedAt' | 'flowId' | 'approvalMode'> & {
    number?: number;
    createdAt?: number;
    updatedAt?: number;
    flowId?: string | null;
    approvalMode?: ApprovalMode | null;
};

/**
 * workitem 的两种状态（2026-12-09 用户裁：「卡和任务同构，open/closed」）。
 *
 * 「在做」不是卡上的状态（2026-12-13）：工作范围是**当前批次**，批内 todo 的勾表达在做什么。
 * **没有 cancelled** —— 取消仍是真删（原因进 journal）。
 */
export interface ProjectRecord {
    id: string;
    name: string;
    /** 项目目录；任务新建时可继承，但不是外键关系 */
    dir: string | null;
    createdAt: number;
    /** 工作规范（批 24 v3）：项目选一种，其下任务只能选该规范里的 flow；null = 用系统默认演示规范 */
    workSpecId?: string | null;
}

export type ProjectInput = Omit<ProjectRecord, 'createdAt' | 'workSpecId'> & {
    createdAt?: number;
    workSpecId?: string | null;
};

/** 一条实体关系（有向）：`from --kind--> to` */

/** 表名（2026-12-16 表名前缀改名：默认走 `work_*`；老库迁移途中还叫原名时由宿主显式传旧名） */
export interface TaskStoreTables {
    tasks: string;
    projects: string;
    counters: string;
    /** 目录列名；默认 `dir`（老库搬家 013 在 137 改名之前，表里还叫 `workspace`） */
    dirColumn?: string;
}

/** 运行时表名（`work_*`）；老库迁移途中由调用方显式传旧名 */
export const TASK_STORE_TABLES: TaskStoreTables = {
    tasks: 'work_tasks',
    projects: 'work_projects',
    counters: 'work_counters',
};

export function createTaskStore(db: DbWriter, deps: TaskStoreDeps, tables: TaskStoreTables) {
    const dirColumn = tables.dirColumn ?? 'dir';
    /** 旧库迁移途中表还没 ALTER 出新列（批 24：flow_id / work_form_id 在迁移 144 才加）→ 写语句去掉那一列 */
    const hasColumn = (table: string, column: string): boolean => {
        try {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
            return cols.some((col) => col.name === column);
        } catch {
            return false;
        }
    };
    const allocateTaskNumber = (): number => {
        const row = db
            .prepare(
                `INSERT INTO ${tables.counters} (scope, next) VALUES ('task', 2) ` +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get() as { n: number };
        return Number(row.n);
    };

    const readTaskRow = (row: Record<string, unknown>): TaskRecord => ({
        id: String(row['id']),
        number: Number(row['number']),
        title: String(row['title']),
        projectId: String(row['project_id']),
        dir: row[dirColumn] === null ? null : String(row[dirColumn]),
        status: String(row['status']),
        closedAt: row['closed_at'] === null ? null : Number(row['closed_at']),
        // `pinned_at` 可空（NULL = 没置顶），不是老库兜底：023 之后这一列一直在
        pinnedAt: typeof row['pinned_at'] === 'number' ? (row['pinned_at'] as number) : null,
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
        flowId: row['flow_id'] === null || row['flow_id'] === undefined ? null : String(row['flow_id']),
        ...(row['approval_mode'] === 'auto' || row['approval_mode'] === 'human'
            ? { approvalMode: row['approval_mode'] as ApprovalMode }
            : {}),
    });

    const readProjectRow = (row: Record<string, unknown>): ProjectRecord => ({
        id: String(row['id']),
        name: String(row['name']),
        dir: row[dirColumn] === null ? null : String(row[dirColumn]),
        createdAt: Number(row['created_at']),
        ...(row['work_spec_id'] === null || row['work_spec_id'] === undefined
            ? {}
            : { workSpecId: String(row['work_spec_id']) }),
    });

    const readTask = (id: string): TaskRecord | undefined => {
        const row = db.prepare(`SELECT * FROM ${tables.tasks} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readTaskRow(row);
    };

    /** 内容是否真的变了（changed 才盖 updated_at） */
    const sameTaskContent = (a: TaskRecord, b: TaskRecord): boolean =>
        a.title === b.title &&
        a.projectId === b.projectId &&
        a.dir === b.dir &&
        a.status === b.status &&
        a.closedAt === b.closedAt &&
        // 置顶也算内容：不改这里的话，pin 落库后 `updatedAt` 不动（看着像没生效），
        // 而且启动重存时的「没变就不写」会把刚 pin 的那次静默跳过。
        a.pinnedAt === b.pinnedAt &&
        (a.flowId ?? null) === (b.flowId ?? null) &&
        (a.approvalMode ?? null) === (b.approvalMode ?? null);

    const writeTask = (task: TaskInput): TaskRecord => {
        // 归属是硬约束（2026-12-02）：没有项目就不成一个任务。
        // 校验放在这条写入路径上，而不是 RPC —— 老库搬家 / 迁移回填 / seed / 测试脚本
        // 全都走 writeTask；只放在 chats.create 里就是只挡了 UI 那一条，其余照样能造出孤儿。
        // 类型上 projectId 已经不是可空，但**运行时**还有别的入口：老调用方传 undefined、
        // JSON 里少这个键、JS 调用点绕过类型检查。所以照样判 —— 这里判的是「值对不对」，
        // 不是「类型对不对」；少了它就会变成 `bind undefined` 那种看不出因果的底层错。
        const projectId = task.projectId;
        if (typeof projectId !== 'string' || projectId === '') {
            throw new Error(`任务「${task.title}」没有所属项目：projectId 必填（侧栏按它分组，缺了等于隐身）`);
        }
        if (db.prepare(`SELECT 1 AS x FROM ${tables.projects} WHERE id = ?`).get(projectId) === undefined) {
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
            updatedAt: task.updatedAt ?? Date.now(),
            flowId: task.flowId ?? null,
            approvalMode: task.approvalMode ?? null,
        };
        // 启动时会把所有任务重存一遍：内容没变就不该盖「最后更新」、也不该重写文件
        const changed = previous === undefined || !sameTaskContent(previous, draft);
        const updatedAt = changed ? draft.updatedAt : previous.updatedAt;
        const record: TaskRecord = { ...draft, updatedAt };

        deps.transaction(() => {
            // 同 writeProject：老库搬家期补一行身份（新库里没有那张表，直接跳过）
            deps.writeLegacyIdentity(task.id, 'task', createdAt);
            if (hasColumn(tables.tasks, 'flow_id') && hasColumn(tables.tasks, 'approval_mode')) {
                db.prepare(
                    `INSERT INTO ${tables.tasks} (id, number, title, project_id, ${dirColumn}, status, closed_at, pinned_at, created_at, updated_at, flow_id, approval_mode) ` +
                        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
                        `title=excluded.title, project_id=excluded.project_id, ` +
                        `${dirColumn}=excluded.${dirColumn}, status=excluded.status, closed_at=excluded.closed_at, ` +
                        'pinned_at=excluded.pinned_at, updated_at=excluded.updated_at, flow_id=excluded.flow_id, approval_mode=excluded.approval_mode',
                ).run(
                    task.id,
                    number,
                    task.title,
                    projectId,
                    task.dir ?? null,
                    task.status,
                    task.closedAt ?? null,
                    task.pinnedAt ?? null,
                    createdAt,
                    updatedAt,
                    task.flowId ?? null,
                    task.approvalMode ?? null,
                );
            } else if (hasColumn(tables.tasks, 'flow_id')) {
                db.prepare(
                    `INSERT INTO ${tables.tasks} (id, number, title, project_id, ${dirColumn}, status, closed_at, pinned_at, created_at, updated_at, flow_id) ` +
                        'VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
                        `title=excluded.title, project_id=excluded.project_id, ` +
                        `${dirColumn}=excluded.${dirColumn}, status=excluded.status, closed_at=excluded.closed_at, ` +
                        'pinned_at=excluded.pinned_at, updated_at=excluded.updated_at, flow_id=excluded.flow_id',
                ).run(
                    task.id,
                    number,
                    task.title,
                    projectId,
                    task.dir ?? null,
                    task.status,
                    task.closedAt ?? null,
                    task.pinnedAt ?? null,
                    createdAt,
                    updatedAt,
                    task.flowId ?? null,
                );
            } else {
                db.prepare(
                    `INSERT INTO ${tables.tasks} (id, number, title, project_id, ${dirColumn}, status, closed_at, pinned_at, created_at, updated_at) ` +
                        'VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
                        `title=excluded.title, project_id=excluded.project_id, ` +
                        `${dirColumn}=excluded.${dirColumn}, status=excluded.status, closed_at=excluded.closed_at, ` +
                        'pinned_at=excluded.pinned_at, updated_at=excluded.updated_at',
                ).run(
                    task.id,
                    number,
                    task.title,
                    projectId,
                    task.dir ?? null,
                    task.status,
                    task.closedAt ?? null,
                    task.pinnedAt ?? null,
                    createdAt,
                    updatedAt,
                );
            }
        });
        return record;
    };

    const writeProject = (project: ProjectInput): ProjectRecord => {
        const existing = db.prepare(`SELECT created_at FROM ${tables.projects} WHERE id = ?`).get(project.id) as
            | { created_at: number }
            | undefined;
        const createdAt = existing?.created_at ?? project.createdAt ?? Date.now();

        deps.transaction(() => {
            // 老库的外键还指着 `entities`（093 才删它）—— 搬家期先补身份，新库里这句是空操作
            deps.writeLegacyIdentity(project.id, 'project', createdAt);
            if (hasColumn(tables.projects, 'work_spec_id')) {
                db.prepare(
                    `INSERT INTO ${tables.projects} (id, name, ${dirColumn}, created_at, work_spec_id) VALUES (?,?,?,?,?) ` +
                        `ON CONFLICT(id) DO UPDATE SET name=excluded.name, ${dirColumn}=excluded.${dirColumn}, work_spec_id=excluded.work_spec_id`,
                ).run(project.id, project.name, project.dir ?? null, createdAt, project.workSpecId ?? null);
            } else {
                db.prepare(
                    `INSERT INTO ${tables.projects} (id, name, ${dirColumn}, created_at) VALUES (?,?,?,?) ` +
                        `ON CONFLICT(id) DO UPDATE SET name=excluded.name, ${dirColumn}=excluded.${dirColumn}`,
                ).run(project.id, project.name, project.dir ?? null, createdAt);
            }
        });
        return { ...project, createdAt, ...(project.workSpecId == null ? {} : { workSpecId: project.workSpecId }) };
    };


    const readProject = (id: string): ProjectRecord | undefined => {
        const row = db.prepare(`SELECT * FROM ${tables.projects} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readProjectRow(row);
    };

    const listTasks = (): TaskRecord[] => {
        const rows = db.prepare(`SELECT * FROM ${tables.tasks} ORDER BY created_at ASC, rowid ASC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map(readTaskRow);
    };

    const listProjects = (): ProjectRecord[] => {
        const rows = db.prepare(`SELECT * FROM ${tables.projects} ORDER BY created_at ASC, rowid ASC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map(readProjectRow);
    };

    return {
        listTasks,
        listProjects,
        allocateTaskNumber,
        readTask,
        readProject,
        writeTask,
        writeProject,
        sameTaskContent,
    };
}
