// store.ts —— WorkItem账本（workitem）与 Work（work）的持久化：work_items / work_works / work_flow_events 的读写。
//
// 2026-12-15（#73）：从 entity-runtime 的 db.ts 整块搬出来 —— 域逻辑属于 @diy-agent/work，
// 上游（entity-runtime 的 Store 门面）只做委托。
// 2026-12-28：批（work_batches）彻底退役 —— WorkItem 直接挂 Work；flow 游标迁到 `work_works.flow_current`。

import type { DbWriter } from '@diy-agent/sqlite';
import {
    isWorkItemPriority,
    type ApprovalMode,
    type FlowCatalog,
    type FlowEventRecord,
    type FlowMove,
    type WorkItemPriority,
} from '@diy-agent/protocol';

// 优先级的枚举与排序口径住在 protocol（api.ts 的 zod schema 也用同一套值）；
export {
    WORKITEM_PRIORITIES,
    isWorkItemPriority,
    maxWorkItemPriority,
    workItemPriorityRank,
} from '@diy-agent/protocol';
export type { WorkItemPriority } from '@diy-agent/protocol';

import { flowById, flowInSpec, flowView, specOfProject, transitionFlow, typeById } from './flows.js';
import {
    appendFlowEventRow,
    listFlowEventRows,
    type WorkReviewState,
} from './workEvents.js';
// 动态步骤（work_steps）的持久化与纯类型：2026-12-30 Work #283 试验。
export * from './steps.js';
export * from './stepStore.js';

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
 * 任务内的工作单元（`work_items` 一行）—— **work 私有**，不是实体：
 * 不占 #号、不进侧栏、不被 `entity_links` 引用。`id` 形如 `u1`、`u2`，**只在同一 work 内唯一**，
 * 所以所有读写入口都必须带上 `workId`（跨 work 会重号，这是刻意的：人读短、agent 引用短）。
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
 * （Work 级 `works.accept`）。为什么不再共用 `FlowAcceptanceItem`：工作流那边的两个勾是给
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
    workId: string;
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
    /** worker 的交付正文（写校验走 fencing token） */
    deliverable: string;
    /** worker 的回执（做了什么 + 证据） */
    receipt: string;
    /**
     * 优先级（2026-12-30 Work #278）：`P0` 最高 → `P3` 最低；`null` = 未设（**没有默认值**）。
     * 挂在 WorkItem 上；Work 级优先级 = 它的 WorkItems 的最大优先级投影（不落列）。
     */
    priority: WorkItemPriority | null;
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
    | 'deliverable'
    | 'receipt'
    | 'priority'
> & {
    id?: string;
    /** 用户WorkItem全文（这条工作唯一的「名字」）。更新时缺省沿用库里已有的 */
    workitem?: string;
    /**
     * 优先级：`undefined` = 不改（新建 = null）｜ `null` = 清成未设 ｜ `P0`~`P3` = 设定。
     * 与 `source` 同口径：只在显式给的时候覆盖，缺省沿用库里已有的。
     */
    priority?: WorkItemPriority | null;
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

/** WorkItem 写入的旁路钩子（2026-12-20：账本变更改走房间事件订阅，不再轮询） */
export interface WorkItemStoreHooks {
    /** WorkItem 真的写入了（任何路径：工具 / RPC / 测试）—— 宿主拿它广播 `ledger.changed` */
    onLedgerChange?: (workId: string) => void;
    /** 可重入事务（宿主注入；不传 = 不开事务，单测 / 假 store 可用） */
    transaction?: <T>(fn: () => T) => T;
}

export * from './worker.js';
export * from './workEvents.js';
export * from './review.js';

export function createWorkItemStore(db: DbWriter, hooks: WorkItemStoreHooks = {}) {
    const notifyLedger = (workId: string): void => {
        hooks.onLedgerChange?.(workId);
    };
    // ── workitem（任务私有的WorkItem账本树）──────────────────────────
    //
    // 与 entity_links 是**两套结构**：实体关系图（work ↔ work，有外键）和任务内部的父子树。
    // 不复用 entity_links 是因为 workitem 不是实体（无 identity 行 / 不进侧栏 / 不占 #号）——
    // 而 entity_links 有 `REFERENCES entities(id)` 外键。

    const readWorkItemRow = (row: Record<string, unknown>): WorkItemRecord => ({
        workId: String(row['work_id']),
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
        deliverable: row['deliverable'] == null ? '' : String(row['deliverable']),
        receipt: row['receipt'] == null ? '' : String(row['receipt']),
        priority: isWorkItemPriority(row['priority']) ? row['priority'] : null,
    });

    const readWorkItem = (workId: string, workItemId: string): WorkItemRecord | undefined => {
        const row = db.prepare('SELECT * FROM work_items WHERE work_id = ? AND id = ?').get(workId, workItemId) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : readWorkItemRow(row);
    };

    /**
     * 分配 workitem id（`u1` / `u2`…）。scope 按 work 分开 —— 删掉的号**不会被后来者顶替**
     *（同 work 内 u3 永远是 u3），这也是「聊天里引用过的号还能对得上」的前提。
     */
    /** 任务内递增的**号**（`#3`）；scope 与 id 分开，号一旦发出永不回收。
     *
     * 号必须与库里**已有的号**对齐（不能只看计数器）：迁移 / 导入进来的旧号（`1,6,12,17,25`…）
     * 没走过计数器，计数器还停在起点 —— 这时只按计数器发就会重新发出 `u6`（id = `u<号>`），
     * `ON CONFLICT(work_id, id) DO UPDATE` 于是**覆盖掉已有的那条WorkItem**（实测 2026-12-17：
     * 批 1 的 u1 被一条新WorkItem顶掉）。所以取 `max(计数器 + 1, MAX(number) + 2)`：
     * 既保持「删掉的号不回收」（计数器单调），又保证新号 ≥ 库里最大号 + 1。
     */
    const allocateWorkItemNumber = (workId: string): number => {
        const row = db
            .prepare(
                'INSERT INTO work_counters (scope, next) VALUES (?, COALESCE((SELECT MAX(number) FROM work_items WHERE work_id = ?), 0) + 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next + 1, excluded.next) ' +
                    'RETURNING next - 1 AS n',
            )
            .get(`workitemnum:${workId}`, workId) as { n: number };
        return Number(row.n);
    };

    const _allocateWorkItemId = (workId: string): string => {
        const row = db
            .prepare(
                'INSERT INTO work_counters (scope, next) VALUES (?, 2) ' +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get(`workitem:${workId}`) as { n: number };
        return `u${Number(row.n)}`;
    };

    /** 从 chat_entries 解来源消息的行号（同 work 房内按 item.id 取最新一条；没有就 undefined） */
    const resolveSourceSeq = (workId: string, source: string): number | undefined => {
        if (source === '') return undefined;
        try {
            const row = db
                .prepare('SELECT seq FROM chat_entries WHERE chat_id = ? AND item_id = ? ORDER BY seq DESC LIMIT 1')
                .get(workId, source) as { seq?: number } | undefined;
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
        const previous = input.id === undefined ? undefined : readWorkItem(input.workId, input.id);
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
            db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM work_items WHERE work_id = ?').get(input.workId) as {
                n: number;
            }
        ).n;
        const source = input.source ?? previous?.source ?? '';
        const sourceSeq =
            input.sourceSeq ??
            (source === previous?.source && previous?.sourceSeq !== undefined
                ? previous.sourceSeq
                : resolveSourceSeq(input.workId, source));
        // 优先级：undefined = 不改（新建 = null）；null = 清除；其它值必须是合法枚举
        const priorityInput = input.priority === undefined ? (previous?.priority ?? null) : input.priority;
        if (priorityInput !== null && !isWorkItemPriority(priorityInput)) {
            throw new Error(`workitem 优先级不合法：${String(priorityInput)}（只有 P0 / P1 / P2 / P3 或 null）`);
        }
        const priority: WorkItemPriority | null = priorityInput;
        const record: WorkItemRecord = {
            workId: input.workId,
            // 号只在**新建**时分配；改标题/换挂点都不动它（否则「#3」会漂成别的WorkItem）
            // 号用**计数器**分配（不是 `MAX(number)+1`）：删掉的号不能回收 ——
            // 「#3 是那条WorkItem」这句话得永远成立，否则聊天里引用过的号会指到别人身上。
            number: previous?.number ?? allocateWorkItemNumber(input.workId),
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
            deliverable: previous?.deliverable ?? '',
            receipt: previous?.receipt ?? '',
            priority,
        };
        record.id = record.id === '' ? `u${record.number}` : record.id;
        db.prepare(
            'INSERT INTO work_items (work_id, id, number, workitem, source_message_id, source_entry_seq, status, seq, created_at, updated_at, priority) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?) ' +
                // number 不进 UPDATE 子句：号是身份，不是可变属性
                'ON CONFLICT(work_id, id) DO UPDATE SET workitem=?, source_message_id=?, source_entry_seq=?, status=?, priority=?, updated_at=?',
        ).run(
            record.workId,
            record.id,
            record.number,
            record.workitem,
            record.source,
            record.sourceSeq ?? null,
            record.status,
            record.seq,
            record.createdAt,
            record.updatedAt,
            record.priority,
            record.workitem,
            record.source,
            record.sourceSeq ?? null,
            record.status,
            record.priority,
            record.updatedAt,
        );
        notifyLedger(input.workId);
        return record;
    };

    /**
     * 跨 Work 移动一条 WorkItem（2026-12-31 Work #311）：原 Work 删行、目标 Work 建行。
     *
     * 身份（id / number）按目标 Work 的计数器重新分配 —— 号只在 Work 内唯一且永不回收，
     * 直接改 work_id 会和目标 Work 已有的号 / id 撞；正文、状态、优先级、来源、交付与回执原样带走。
     * 挂在 WorkItem 名下的产物（`work_artifacts` 按 `(chat_id=workId, workitem_id=id)` 归属）一起搬；
     * 历史 `work_journal` / `work_events` 引用保持原 Work（已发生的事实不跟着改名）。
     *
     * 校验在这里统一做（RPC 与工具共用一条路）：源 / 目标 Work 存在、目标未归档、必须先同项目；
     * 整段（work_items + work_artifacts）在一个事务里，失败全回滚。
     */
    const moveWorkItem = (fromWorkId: string, workItemId: string, toWorkId: string): WorkItemRecord => {
        const run = hooks.transaction ?? ((fn: () => WorkItemRecord): WorkItemRecord => fn());
        const moved = run(() => {
            if (fromWorkId === toWorkId) {
                throw new Error(`WorkItem 已经在目标 Work：${workItemId}`, {
                    cause: { code: 'workitem/same-work' },
                });
            }
            const readWorkRow = (workId: string): { projectId: string; status: string } | undefined => {
                const row = db
                    .prepare('SELECT project_id, status FROM work_works WHERE id = ?')
                    .get(workId) as { project_id?: string; status?: string } | undefined;
                return row === undefined
                    ? undefined
                    : { projectId: String(row.project_id ?? ''), status: String(row.status ?? '') };
            };
            const fromWork = readWorkRow(fromWorkId);
            if (fromWork === undefined) {
                throw new Error(`来源 Work 不存在：${fromWorkId}`, { cause: { code: 'work/not-found' } });
            }
            const toWork = readWorkRow(toWorkId);
            if (toWork === undefined) {
                throw new Error(`目标 Work 不存在：${toWorkId}`, { cause: { code: 'work/not-found' } });
            }
            if (toWork.status === 'closed') {
                throw new Error(`目标 Work 已归档，不能移入：${toWorkId}`, { cause: { code: 'work/closed' } });
            }
            if (fromWork.projectId !== toWork.projectId) {
                throw new Error(`只能在同一项目下移动 WorkItem（${fromWork.projectId} → ${toWork.projectId}）`, {
                    cause: { code: 'workitem/cross-project' },
                });
            }
            const current = readWorkItem(fromWorkId, workItemId);
            if (current === undefined) {
                throw new Error(`WorkItem不存在：${workItemId}`, { cause: { code: 'agent/workitem-not-found' } });
            }
            const number = allocateWorkItemNumber(toWorkId);
            const id = `u${number}`;
            if (readWorkItem(toWorkId, id) !== undefined) {
                throw new Error(`目标 Work 已有同号 WorkItem：${id}`, { cause: { code: 'workitem/number-conflict' } });
            }
            const nextSeq = (
                db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM work_items WHERE work_id = ?').get(toWorkId) as {
                    n: number;
                }
            ).n;
            db.prepare(
                'UPDATE work_items SET work_id = ?, id = ?, number = ?, seq = ?, updated_at = ? WHERE work_id = ? AND id = ?',
            ).run(toWorkId, id, number, Number(nextSeq), Date.now(), fromWorkId, workItemId);
            // 挂在 WorkItem 名下的产物跟着搬（按原 (chat_id, workitem_id) 定位，改到目标 Work + 新 id）
            db.prepare(
                'UPDATE work_artifacts SET chat_id = ?, workitem_id = ? WHERE chat_id = ? AND workitem_id = ?',
            ).run(toWorkId, id, fromWorkId, workItemId);
            const record = readWorkItem(toWorkId, id);
            if (record === undefined) {
                throw new Error(`WorkItem 移动失败：${workItemId}`, { cause: { code: 'workitem/move-failed' } });
            }
            return record;
        });
        notifyLedger(fromWorkId);
        notifyLedger(toWorkId);
        return moved;
    };

    /** 删一条 workitem（2026-12-09 起账本只有一级：没有子项要处理，删就是删这一条） */
    const dropWorkItem = (workId: string, workItemId: string): boolean => {
        const result = db.prepare('DELETE FROM work_items WHERE work_id = ? AND id = ?').run(workId, workItemId);
        const removed = Number(result.changes) > 0;
        if (removed) notifyLedger(workId);
        return removed;
    };

    /** 收一条 WorkItem（Work 级验收 / 自动挡用）：done → closed；open 的不能验收（还没标完成） */
    const acceptWorkItem = (workId: string, workItemId: string): WorkItemRecord => {
        const current = readWorkItem(workId, workItemId);
        if (current === undefined) throw new Error(`WorkItem不存在：${workItemId}`);
        if (current.status === 'closed') throw new Error(`WorkItem #${String(current.number)} 已经验收过了`);
        if (current.status !== 'done') {
            throw new Error(`WorkItem #${String(current.number)} 还没标完成（done）——等 bot 标 done 后再验收`);
        }
        return writeWorkItem({ ...current, status: 'closed' });
    };

    /** 打回一条 WorkItem：done → open（原因由调用方写 journal） */
    const rejectWorkItem = (workId: string, workItemId: string): WorkItemRecord => {
        const current = readWorkItem(workId, workItemId);
        if (current === undefined) throw new Error(`WorkItem不存在：${workItemId}`);
        if (current.status !== 'done') {
            throw new Error(
                current.status === 'closed'
                    ? `WorkItem #${String(current.number)} 已经验收过了，不能打回`
                    : `WorkItem #${String(current.number)} 还没标完成，没什么可打回的`,
            );
        }
        return writeWorkItem({ ...current, status: 'open' });
    };

    /** 收掉这个 Work 下全部 done 的 WorkItem（flow-loop 自动挡用）—— 返回被收掉的 id */
    const acceptDoneWorkItems = (workId: string): string[] => {
        const closed: string[] = [];
        for (const item of listWorkItems(workId)) {
            if (item.status !== 'done') continue;
            writeWorkItem({ ...item, status: 'closed' });
            closed.push(item.id);
        }
        return closed;
    };

    const listWorkItems = (workId: string): WorkItemRecord[] => {
        const rows = db.prepare('SELECT * FROM work_items WHERE work_id = ? ORDER BY seq ASC').all(workId) as Array<
            Record<string, unknown>
        >;
        return rows.map(readWorkItemRow);
    };

    return {
        listWorkItems,
        readWorkItem,
        writeWorkItem,
        moveWorkItem,
        dropWorkItem,
        acceptWorkItem,
        rejectWorkItem,
        acceptDoneWorkItems,
    };
}

// ── 任务 / 项目域（works / projects / counters）──────────────────────────────
//
// 2026-12-15（#73）：从 entity-runtime 的 db.ts 搬来。写入口带两个宿主依赖：
// `transaction`（可重入事务）与 `writeLegacyIdentity`（老库搬家期补身份行，新库里是空操作）。
// 本包不碰文件系统（任务行不再导 `task.md`，2026-12-21）。

export interface WorkStoreDeps {
    transaction<T>(fn: () => T): T;
    writeLegacyIdentity(id: string, type: string, createdAt: number): void;
    /**
     * Work / 项目行真的变了（创建 / 内容变更 / flow 游标 / 流事件 / 评审态）—— 宿主拿它广播
     * `ledger.changed`（到达对应房间与所属项目房，2026-12-30 补全广播面）。
     */
    onLedgerChange?: (workId: string) => void;
}

const WORK_STATUSES = ['open', 'closed'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** Work 意图（Work #347 u1）：active = 在办（watch 巡检它）；parked = 已搁置（watch 不扫） */
export type WorkIntent = 'active' | 'parked';

export const WORK_STATUS_SET = new Set<string>(WORK_STATUSES);

/** 历史三态 → 两态。只给迁移与老库搬家（`rooms.data`）用，写入路径不再认这些词 */
export const LEGACY_WORK_STATUS: Readonly<Record<string, WorkStatus>> = {
    todo: 'open',
    doing: 'open',
    done: 'closed',
};

/** 任务域记录（`works` 一行）—— 真源。`Chat` 只是它的线上投影（给旧 UI 用） */
export interface WorkRecord {
    id: string;
    /** 实例内的显示号：不回收、不重分配（换项目 / 换目录都不变） */
    number: number;
    title: string;
    /**
     * 所属项目。**必填**（2026-12-02 起）：没有项目就不成一个任务。
     *
     * 以前这里是 `string | null`，类型允许「没有归属」，于是一路 `?? null` 落库，
     * 侧栏只能拿「未归属」分组兜底显示。现在三处一起收紧：建表 NOT NULL + 外键、
     * `writeWork` 先校验、迁移 039 把存量归到收容项目。类型跟着收，是为了让
     * 「没归属」这种状态**根本写不出来**，而不是写在注释里靠人记。
     */
    projectId: string;
    /** 工作目录（项目目录的覆盖，可指向任意 worktree）；列名 `dir` */
    dir: string | null;
    status: string;
    closedAt: number | null;
    createdAt: number;
    /** 最后一次**内容变化**的时刻（启动时的重复保存不算） */
    updatedAt: number;
    /**
     * 工作类型 id（2027-01-02 Work #352：项目规范 `types` 里的 id；null = 未选类型）。
     * 换 type 时按该 type 的 `flowId` 直接切 flow（当前 flow id 落 `flow_id`，游标重置到首步）。
     */
    typeId?: string | null;
    /**
     * 当前 flow id（currentFlowId）：由 type 派生（或旧数据直接存）；null = 无 flow。
     * 列仍叫 `flow_id`（旧 work_works.flow_id 读兼容）。
     */
    flowId?: string | null;
    /** flow 游标（2026-12-28 批退役后从批迁到 Work 级）：阶段 id | '__assess__' | null（走完 / 无 flow） */
    flowCurrent?: string | null;
    /** 意图（Work #347 u1）：active = 在办（默认）| parked = 搁置（watch 只扫 active） */
    intent?: WorkIntent;
    // ── 执行者（2026-12-30 执行者建模 v3：executor = worker_bot_id ?? owner_bot_id；
    //    2026-12-31 合并 worker_session_id：session 由 worker bot 反查 agent_bots.domain_id（不落列）；
    //    不再有 worker_status / 心跳 / TTL 等生命周期列（老库列仍在，不读不写））──
    workerBotId?: string | null;
    /** 第几次执行 / 换人（每 Work 单调递增，不回收；内部写保护 fencing token） */
    fencingToken?: number;
    /** Work 级评审态（当前值投影；历史在 work_events） */
    reviewState?: WorkReviewState;
    reviewRequestId?: string | null;
    reviewRevision?: number;
    /** 审批挡覆写（批 24 v3）：null = 跟随全局默认；'auto' 自动挡（agent 自行决定）| 'human' 人参与 */
    approvalMode?: ApprovalMode | null;
    /**
     * 责任归属 bot（批 11 / u43 work bot 收敛）：work bot 退场后 = 所属 project 的 dir bot。
     * 可空只为兼容迁移前的库 / 测试（迁移 150 会全部回填）。
     */
    ownerBotId?: string | null;
}

/** 写任务：`number` / `createdAt` / `updatedAt` 缺省由 store 补（number 走 counters，永不回收） */
export type WorkInput = Omit<WorkRecord, 'number' | 'createdAt' | 'updatedAt' | 'flowId' | 'flowCurrent' | 'approvalMode'> & {
    number?: number;
    createdAt?: number;
    updatedAt?: number;
    flowId?: string | null;
    flowCurrent?: string | null;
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
    /** 本机实例内唯一的短编号（2027-01-01 Work #274 u8：实体页 URL `/project/<number>`；不回收） */
    number: number;
    name: string;
    /** 项目目录；任务新建时可继承，但不是外键关系 */
    dir: string | null;
    createdAt: number;
    /** 工作规范（批 24 v3）：项目选一种，其下任务只能选该规范里的 flow；null = 用系统默认演示规范 */
    workSpecId?: string | null;
}

export type ProjectInput = Omit<ProjectRecord, 'number' | 'createdAt' | 'workSpecId'> & {
    /** 缺省分配新号（迁移 / 导入可显式给）；已有项目保存时会保留原号 */
    number?: number;
    createdAt?: number;
    workSpecId?: string | null;
};

/** 一条实体关系（有向）：`from --kind--> to` */

/** 表名（2026-12-16 表名前缀改名：默认走 `work_*`；老库迁移途中还叫原名时由宿主显式传旧名） */
export interface WorkStoreTables {
    works: string;
    projects: string;
    counters: string;
    /** 目录列名；默认 `dir`（老库搬家 013 在 137 改名之前，表里还叫 `workspace`） */
    dirColumn?: string;
    /** Work 编号游标在 `work_counters.scope` 里的键；默认 `work`（老库迁移途中还是 `task`，由 157 改名） */
    numberScope?: string;
}

/** 运行时表名（`work_*`）；老库迁移途中由调用方显式传旧名 */
export const WORK_STORE_TABLES: WorkStoreTables = {
    works: 'work_works',
    projects: 'work_projects',
    counters: 'work_counters',
};

export function createWorkStore(db: DbWriter, deps: WorkStoreDeps, tables: WorkStoreTables) {
    const notifyLedger = (workId: string): void => {
        deps.onLedgerChange?.(workId);
    };
    const dirColumn = tables.dirColumn ?? 'dir';
    const numberScope = tables.numberScope ?? 'work';
    /** 旧库迁移途中表还没 ALTER 出新列（批 24：flow_id / work_form_id 在迁移 144 才加）→ 写语句去掉那一列 */
    const hasColumn = (table: string, column: string): boolean => {
        try {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
            return cols.some((col) => col.name === column);
        } catch {
            return false;
        }
    };
    const allocateWorkNumber = (): number => {
        const row = db
            .prepare(
                `INSERT INTO ${tables.counters} (scope, next) VALUES ('${numberScope}', 2) ` +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get() as { n: number };
        return Number(row.n);
    };
    /** 项目短编号（Work #274 u8）：同样走计数器，永不回收。 */
    const allocateProjectNumber = (): number => {
        const row = db
            .prepare(
                `INSERT INTO ${tables.counters} (scope, next) VALUES ('project-number', 2) ` +
                    'ON CONFLICT(scope) DO UPDATE SET next = next + 1 RETURNING next - 1 AS n',
            )
            .get() as { n: number };
        return Number(row.n);
    };

    const optionalText = (row: Record<string, unknown>, key: string): string | null =>
        row[key] === null || row[key] === undefined ? null : String(row[key]);

    const readWorkRow = (row: Record<string, unknown>): WorkRecord => ({
        id: String(row['id']),
        number: Number(row['number']),
        title: String(row['title']),
        projectId: String(row['project_id']),
        dir: row[dirColumn] === null ? null : String(row[dirColumn]),
        status: String(row['status']),
        closedAt: row['closed_at'] === null ? null : Number(row['closed_at']),
        createdAt: Number(row['created_at']),
        updatedAt: Number(row['updated_at']),
        typeId: optionalText(row, 'type_id'),
        flowId: row['flow_id'] === null || row['flow_id'] === undefined ? null : String(row['flow_id']),
        intent: row['intent'] === 'parked' ? 'parked' : 'active',
        ...(row['approval_mode'] === 'auto' || row['approval_mode'] === 'human'
            ? { approvalMode: row['approval_mode'] as ApprovalMode }
            : {}),
        ownerBotId: optionalText(row, 'owner_bot_id'),
        flowCurrent: optionalText(row, 'flow_current'),
        workerBotId: optionalText(row, 'worker_bot_id'),
        fencingToken: Number(row['fencing_token'] ?? 0),
        reviewState: (() => {
            const value = row['review_state'];
            return value === 'pending' ||
                value === 'approved' ||
                value === 'rejected' ||
                value === 'merged' ||
                value === 'abandoned'
                ? value
                : 'not_requested';
        })(),
        reviewRequestId: optionalText(row, 'review_request_id'),
        reviewRevision: Number(row['review_revision'] ?? 1),
    });

    const readProjectRow = (row: Record<string, unknown>): ProjectRecord => ({
        id: String(row['id']),
        number: Number(row['number'] ?? 0),
        name: String(row['name']),
        dir: row[dirColumn] === null ? null : String(row[dirColumn]),
        createdAt: Number(row['created_at']),
        ...(row['work_spec_id'] === null || row['work_spec_id'] === undefined
            ? {}
            : { workSpecId: String(row['work_spec_id']) }),
    });

    const readWork = (id: string): WorkRecord | undefined => {
        const row = db.prepare(`SELECT * FROM ${tables.works} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readWorkRow(row);
    };

    /** 内容是否真的变了（changed 才盖 updated_at） */
    const sameWorkContent = (a: WorkRecord, b: WorkRecord): boolean =>
        a.title === b.title &&
        a.projectId === b.projectId &&
        a.dir === b.dir &&
        a.status === b.status &&
        a.closedAt === b.closedAt &&
        (a.typeId ?? null) === (b.typeId ?? null) &&
        (a.flowId ?? null) === (b.flowId ?? null) &&
        (a.flowCurrent ?? null) === (b.flowCurrent ?? null) &&
        (a.approvalMode ?? null) === (b.approvalMode ?? null) &&
        (a.ownerBotId ?? null) === (b.ownerBotId ?? null) &&
        (a.intent ?? 'active') === (b.intent ?? 'active');

    const writeWork = (work: WorkInput): WorkRecord => {
        // 归属是硬约束（2026-12-02）：没有项目就不成一个任务。
        // 校验放在这条写入路径上，而不是 RPC —— 老库搬家 / 迁移回填 / seed / 测试脚本
        // 全都走 writeWork；只放在 chats.create 里就是只挡了 UI 那一条，其余照样能造出孤儿。
        // 类型上 projectId 已经不是可空，但**运行时**还有别的入口：老调用方传 undefined、
        // JSON 里少这个键、JS 调用点绕过类型检查。所以照样判 —— 这里判的是「值对不对」，
        // 不是「类型对不对」；少了它就会变成 `bind undefined` 那种看不出因果的底层错。
        const projectId = work.projectId;
        if (typeof projectId !== 'string' || projectId === '') {
            throw new Error(`任务「${work.title}」没有所属项目：projectId 必填（侧栏按它分组，缺了等于隐身）`);
        }
        if (db.prepare(`SELECT 1 AS x FROM ${tables.projects} WHERE id = ?`).get(projectId) === undefined) {
            throw new Error(`任务「${work.title}」的 projectId「${projectId}」不存在：不能挂在已删或不存在的项目下`);
        }
        const status = work.status;
        if (!WORK_STATUS_SET.has(status)) {
            // 只认 open / closed：归一留给**迁移**（LEGACY_WORK_STATUS），不留给写入
            throw new Error(`任务「${work.title}」的 status「${status}」不是合法值（只认 ${WORK_STATUSES.join(' / ')}）`);
        }
        const previous = readWork(work.id);
        const createdAt = previous?.createdAt ?? work.createdAt ?? Date.now();
        const number = previous?.number ?? work.number ?? allocateWorkNumber();

        const draft: WorkRecord = {
            ...work,
            projectId,
            status,
            number,
            createdAt,
            updatedAt: work.updatedAt ?? Date.now(),
            typeId: work.typeId ?? null,
            flowId: work.flowId ?? null,
            flowCurrent: work.flowCurrent ?? null,
            approvalMode: work.approvalMode ?? null,
            ownerBotId: work.ownerBotId ?? null,
            intent: work.intent === 'parked' ? 'parked' : 'active',
        };
        // 启动时会把所有任务重存一遍：内容没变就不该盖「最后更新」、也不该重写文件
        const changed = previous === undefined || !sameWorkContent(previous, draft);
        const updatedAt = changed ? draft.updatedAt : previous.updatedAt;
        const record: WorkRecord = { ...draft, updatedAt };

        deps.transaction(() => {
            // 同 writeProject：老库搬家期补一行身份（新库里没有那张表，直接跳过）
            deps.writeLegacyIdentity(work.id, 'task', createdAt);
            // 列按「库里有没有」剪裁（老库搬家途中 flow_id / approval_mode 在 144 才加；
            // u43 的 owner_bot_id / model_key / reasoning_effort / instructions 在 146 / 150 才加）
            const columns: string[] = [
                'id',
                'number',
                'title',
                'project_id',
                dirColumn,
                'status',
                'closed_at',
                'created_at',
                'updated_at',
            ];
            const values: Array<string | number | null> = [
                work.id,
                number,
                work.title,
                projectId,
                work.dir ?? null,
                work.status,
                work.closedAt ?? null,
                createdAt,
                updatedAt,
            ];
            const optional: Array<[string, string | number | null]> = [
                ['type_id', draft.typeId ?? null],
                ['flow_id', work.flowId ?? null],
                ['flow_current', draft.flowCurrent ?? null],
                ['approval_mode', work.approvalMode ?? null],
                ['owner_bot_id', draft.ownerBotId ?? null],
                ['intent', draft.intent ?? 'active'],
            ];
            for (const [column, value] of optional) {
                if (!hasColumn(tables.works, column)) continue;
                columns.push(column);
                values.push(value);
            }
            const updates = columns.filter((column) => column !== 'id').map((column) => `${column}=excluded.${column}`);
            db.prepare(
                `INSERT INTO ${tables.works} (${columns.join(', ')}) ` +
                    `VALUES (${columns.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')}`,
            ).run(...values);
        });
        // 内容真的变了（或新建）才通知：启动时的重复保存不广播（否则启动就刷一串事件）
        if (changed) notifyLedger(work.id);
        return record;
    };

    const writeProject = (project: ProjectInput): ProjectRecord => {
        const hasSpec = hasColumn(tables.projects, 'work_spec_id');
        const hasNumber = hasColumn(tables.projects, 'number');
        const specExpr = hasSpec ? 'work_spec_id' : 'NULL';
        const numberExpr = hasNumber ? 'number' : 'NULL';
        const existing = db
            .prepare(
                `SELECT created_at, name, ${dirColumn} AS dir, ${specExpr} AS spec, ${numberExpr} AS number FROM ${tables.projects} WHERE id = ?`,
            )
            .get(project.id) as
            | { created_at: number; name?: string; dir?: string | null; spec?: string | null; number?: unknown }
            | undefined;
        const createdAt = existing?.created_at ?? project.createdAt ?? Date.now();
        const existingNumber = Number(existing?.number);
        const number =
            Number.isFinite(existingNumber) && existingNumber > 0
                ? existingNumber
                : (project.number ?? (hasNumber ? allocateProjectNumber() : 0));
        const changed =
            existing === undefined ||
            existing.name !== project.name ||
            (existing.dir ?? null) !== (project.dir ?? null) ||
            (existing.spec ?? null) !== (project.workSpecId ?? null);

        deps.transaction(() => {
            // 老库的外键还指着 `entities`（093 才删它）—— 搬家期先补身份，新库里这句是空操作
            deps.writeLegacyIdentity(project.id, 'project', createdAt);
            if (hasSpec && hasNumber) {
                db.prepare(
                    `INSERT INTO ${tables.projects} (id, number, name, ${dirColumn}, created_at, work_spec_id) VALUES (?,?,?,?,?,?) ` +
                        `ON CONFLICT(id) DO UPDATE SET name=excluded.name, ${dirColumn}=excluded.${dirColumn}, work_spec_id=excluded.work_spec_id`,
                ).run(project.id, number, project.name, project.dir ?? null, createdAt, project.workSpecId ?? null);
            } else if (hasSpec) {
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
        if (changed) notifyLedger(project.id);
        return {
            ...project,
            number,
            createdAt,
            ...(project.workSpecId == null ? {} : { workSpecId: project.workSpecId }),
        };
    };


    const readProject = (id: string): ProjectRecord | undefined => {
        const row = db.prepare(`SELECT * FROM ${tables.projects} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : readProjectRow(row);
    };

    const listWorks = (): WorkRecord[] => {
        const rows = db.prepare(`SELECT * FROM ${tables.works} ORDER BY created_at ASC, rowid ASC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map(readWorkRow);
    };

    const listProjects = (): ProjectRecord[] => {
        const rows = db.prepare(`SELECT * FROM ${tables.projects} ORDER BY created_at ASC, rowid ASC`).all() as Array<
            Record<string, unknown>
        >;
        return rows.map(readProjectRow);
    };

    // ── Work 级 flow 游标与执行事件（work_flow_events，2026-12-28 批退役后从批迁到 Work 级）──

    // 工作流阶段事件并入统一 `work_events`（kind 前缀 `flow.`；2026-12-30 Work #281）
    const appendFlowEvent = (event: FlowEventRecord): void => {
        appendFlowEventRow(db, event);
        notifyLedger(event.workId);
    };

    const listFlowEvents = (workId: string): FlowEventRecord[] => listFlowEventRows(db, workId);

    /**
     * 阶段动作（Work 级 flow）：改 `work_works.flow_current` + 追加一条执行事件（只追加，不作闸门）。
     * 纯判据在 protocol.transitionFlow；这里只管落库。
     */
    const moveWorkFlow = (
        workId: string,
        action: FlowMove,
        opts: { target?: string; reason?: string; by?: 'human' | 'bot' | 'system' | 'client' },
        ctx: { catalog: FlowCatalog | null | undefined },
    ): { work: WorkRecord; flowCurrent: string | null } => {
        const work = readWork(workId);
        if (work === undefined) throw new Error(`Work 不存在：${workId}`);
        const flowId = work.flowId ?? null;
        const flowDef = flowById(ctx.catalog, flowId);
        if (flowDef === undefined) throw new Error('这个 Work 没有 flow（未启用工作流）——没有阶段可操作');
        const before = flowView(ctx.catalog, flowId, work.flowCurrent ?? null);
        const next = transitionFlow(flowDef, work.flowCurrent ?? null, action, opts.target);
        db.prepare(`UPDATE ${tables.works} SET flow_current = ?, updated_at = ? WHERE id = ?`).run(
            next,
            Date.now(),
            workId,
        );
        appendFlowEvent({
            workId,
            at: Date.now(),
            kind: action,
            from: before.current,
            to: next,
            flowId: flowDef.id,
            by: opts.by ?? 'human',
            ...(opts.reason === undefined || opts.reason === '' ? {} : { reason: opts.reason }),
        });
        const updated = readWork(workId) ?? { ...work, flowCurrent: next };
        return { work: updated, flowCurrent: next };
    };

    /**
     * 换 Work 的 type（2027-01-02 Work #352）：直接切到该 type 的 flow，游标**重置到首步**。
     *
     * 不做「按 flow 保留旧游标」的字典 —— 用户口径「先简单，就存 currentFlowId」：
     * 换回旧 type 也从头走（不恢复上次进度）。typeId = null → 无 flow（flowId / flowCurrent 清空）。
     *
     * 类型来自 Work 所属项目选定的工作规范（`types: [{id,name,flowId}]`，多个 type 可指同一条 flow）；
     * 旧数据（只有 flow_id / flow_current、没有 type）照旧按旧值解析（读兼容）。
     */
    const setWorkType = (
        workId: string,
        typeId: string | null,
        ctx: { catalog: FlowCatalog | null | undefined; by?: 'human' | 'bot' | 'system' | 'client' },
    ): { work: WorkRecord; flowId: string | null; flowCurrent: string | null } => {
        const work = readWork(workId);
        if (work === undefined) throw new Error(`Work 不存在：${workId}`);
        if ((work.typeId ?? null) === typeId) {
            return { work, flowId: work.flowId ?? null, flowCurrent: work.flowCurrent ?? null };
        }
        const project = readProject(work.projectId);
        const spec = specOfProject(ctx.catalog, project?.workSpecId ?? null);
        let flowId: string | null = null;
        let flowCurrent: string | null = null;
        if (typeId !== null) {
            const type = typeById(spec, typeId);
            if (type === undefined) {
                throw new Error(`这个工作规范里没有工作类型：${typeId}`, { cause: { code: 'work/bad-type' } });
            }
            const flow = flowInSpec(ctx.catalog, spec, type.flowId);
            if (flow === undefined) {
                const exists = flowById(ctx.catalog, type.flowId);
                if (exists === undefined) {
                    throw new Error(`工作类型「${type.name}」绑定的工作流不存在：${type.flowId}`, {
                        cause: { code: 'agent/flow-not-found' },
                    });
                }
                if (exists.archived === true) {
                    throw new Error(`工作流「${exists.name}」已归档：先取消归档再选这个类型`, {
                        cause: { code: 'agent/flow-archived' },
                    });
                }
                throw new Error(
                    `工作类型「${type.name}」的工作流不属于项目的工作规范（${spec?.name ?? '默认规范'}）：${type.flowId}`,
                    { cause: { code: 'agent/flow-spec-mismatch' } },
                );
            }
            flowId = flow.id;
            flowCurrent = flow.steps[0]?.id ?? null;
        }
        const now = Date.now();
        const patch: Array<[string, string | number | null]> = [
            ['type_id', typeId],
            ['flow_id', flowId],
            ['flow_current', flowCurrent],
            ['updated_at', now],
        ];
        const columns = patch.filter(([column]) => column === 'updated_at' || hasColumn(tables.works, column));
        db.prepare(`UPDATE ${tables.works} SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`).run(
            ...columns.map(([, value]) => value),
            workId,
        );
        const updated = readWork(workId) ?? {
            ...work,
            typeId,
            flowId,
            flowCurrent,
            updatedAt: now,
        };
        if (flowId !== null) {
            const before = flowView(ctx.catalog, work.flowId ?? null, work.flowCurrent ?? null);
            appendFlowEvent({
                workId,
                at: now,
                kind: 'switch',
                from: before.current,
                to: flowCurrent,
                flowId,
                by: ctx.by ?? 'human',
                reason: '切换工作类型',
            });
        } else {
            notifyLedger(workId);
        }
        return { work: updated, flowId, flowCurrent };
    };

    return {
        listWorks,
        listProjects,
        allocateWorkNumber,
        readWork,
        readProject,
        writeWork,
        writeProject,
        sameWorkContent,
        appendFlowEvent,
        listFlowEvents,
        moveWorkFlow,
        setWorkType,
    };
}
