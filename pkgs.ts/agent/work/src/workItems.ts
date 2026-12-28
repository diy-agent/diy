/**
 * workItems.ts —— Work 内「WorkItem 账本」的**派生量**（纯函数，无 IO）。
 *
 * 2026-12-28：批（work_batches）彻底退役 —— WorkItem 直接挂 Work（`work_items.task_id`），
 * 不再分批。上下文 `vars.workItems` 恢复成 Work 全量 WorkItem 列表（附 Work 级 flow 视图）。
 *
 *   · 只有一级（2026-12-09 用户裁）：一条工作就是一个条目。
 *   · 状态：open（未做）/ done（bot 标完成，待人验收）/ closed（人验收过）。
 *   · 验收 / 打回是 WorkItem 级动作（人操作）；flow 游标在 Work 级（`work_tasks.flow_current`）。
 */
import { toYaml } from '@diy-agent/context';
import { effectiveApprovalMode, type ApprovalMode, type FlowCatalog, type FlowEventRecord, type Item } from '@diy-agent/protocol';
import { flowView } from './flows.js';

// ── 消费方自己的最小形状（2026-12-14 #73 搬包时窄化）─────────────────
export type WorkItemStatus = 'open' | 'done' | 'closed';

/** 算 board 要用到的 workitem 字段（测试里可以直接造这几项，不用凑齐完整记录） */
export interface WorkItemFacts {
    readonly id: string;
    readonly status: WorkItemStatus;
    readonly seq: number;
    readonly workitem?: string;
    readonly source?: string;
    readonly sourceSeq?: number;
    readonly taskId?: string;
    readonly number?: number;
    readonly createdAt?: number;
    readonly updatedAt?: number;
}

/**
 * 一条 workitem 的**来源原话**（`source` 那个消息 id 解开之后的样子）。
 */
export interface SourceQuote {
    /** 发言人名字（`Item.author.name`）；空串 = 那条消息没有署名（notice / 老数据） */
    author: string;
    /** 说话人身份：`human` 才是「人提的」；`bot` / `system` 是 agent 自己或系统触发 */
    role: 'human' | 'bot' | 'system' | '';
    /** 原话（**已截断**，`…` 结尾 = 还有下文；全文点那个按钮跳过去看） */
    text: string;
}

/**
 * 一条工作的**短形态**：WorkItem 全文的第一行、截到 `max` 字（超出加省略号）。
 *
 * 2026-12-09 用户裁「不要 title，按视图宽度截取 WorkItem 前几个字即可」。
 */
export function workItemLabel(workitem: string, max: number): string {
    const firstLine = workitem.trim().split('\n')[0] ?? '';
    const text = firstLine.trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一个节点 + 它在账本上的位置 */
export interface WorkItemBoardRow {
    id: string;
    /** 给人看的任务内编号（`#3`，创建时分配、永不复用）；0 = 老数据没回填 */
    number: number;
    workitem: string;
    /** 来自哪句人话（`chat_entries.item_id`；空串 = 不知道 —— 不编造来源） */
    source: string;
    /** 来源消息的可靠行身份（`chat_entries.seq`；与 `source` 同源，老数据可能没有） */
    sourceSeq?: number;
    /** `source` 解开后的原话（谁 + 说了什么）；没有就不带这个键 */
    sourceQuote?: SourceQuote;
    /** 状态：open / done / closed */
    status: WorkItemStatus;
    /** 书写顺序（整个 Work 一把号） */
    seq: number;
}

export interface WorkItemBoard {
    /** 全部条目，按 `seq`（书写顺序）—— 视图照这个顺序平铺即可 */
    rows: WorkItemBoardRow[];
    /** 现在能挑的：open（还没做完） */
    ready: string[];
    /** @deprecated 2026-12-13 退役（批级 notes 已随批删除），恒空，留键给老调用兜底 */
    toFix: string[];
    /** @deprecated 同上 */
    toCheck: string[];
    /** 已经关闭的（界面上叫「历史」） */
    closed: string[];
}

/**
 * 算一张 board。输入顺序不敏感；输出顺序稳定（书写顺序 → id）。
 */
export function workItemBoard(allWorkItems: readonly WorkItemFacts[]): WorkItemBoard {
    const sorted = [...allWorkItems].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
    const workItemUpdated = new Map(sorted.map((workitem) => [workitem.id, workitem.updatedAt ?? 0]));
    const rows: WorkItemBoardRow[] = sorted.map((workitem) => ({
        id: workitem.id,
        number: workitem.number ?? 0,
        workitem: workitem.workitem ?? '',
        source: workitem.source ?? '',
        ...(workitem.sourceSeq === undefined ? {} : { sourceSeq: workitem.sourceSeq }),
        status: workitem.status,
        seq: workitem.seq,
    }));
    return {
        rows,
        ready: rows.filter((row) => row.status === 'open').map((row) => row.id),
        toFix: [],
        toCheck: [],
        closed: rows
            .filter((row) => row.status === 'closed')
            .sort((a, b) => (workItemUpdated.get(b.id) ?? 0) - (workItemUpdated.get(a.id) ?? 0))
            .map((row) => row.id),
    };
}

/** 原话截断上限：80 字足够认出「是不是我要的那句」 */
export const SOURCE_QUOTE_MAX_CHARS = 80;

/**
 * 把一条消息解成「来源原话」（纯函数）。
 */
export function sourceQuoteOf(item: Item): SourceQuote | undefined {
    const text =
        item.type === 'chat' || item.type === 'notice'
            ? item.data.text
            : item.type === 'error'
              ? item.data.message
              : '';
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat === '') return undefined;
    const chars = [...flat];
    const clipped =
        chars.length > SOURCE_QUOTE_MAX_CHARS ? `${chars.slice(0, SOURCE_QUOTE_MAX_CHARS).join('')}…` : flat;
    const role = item.author?.role;
    return {
        author: item.author?.name ?? '',
        role: role === 'human' || role === 'bot' || role === 'system' ? role : '',
        text: clipped,
    };
}

/** `sourceQuoteOf` 的批量形态：按**消息 id** 建表，直接喂 `withSourceQuotes`。 */
export function sourceQuotesOf(items: readonly Item[]): Map<string, SourceQuote> {
    const quotes = new Map<string, SourceQuote>();
    for (const item of items) {
        const quote = sourceQuoteOf(item);
        if (quote === undefined) continue;
        quotes.set(item.id, quote);
        if (item.seq !== undefined) quotes.set(`seq:${String(item.seq)}`, quote);
    }
    return quotes;
}

/** 给 board 的每一行附上「来源原话」（纯函数：`quotes` 由调用方从 store 取） */
export function withSourceQuotes(board: WorkItemBoard, quotes: ReadonlyMap<string, SourceQuote>): WorkItemBoard {
    if (quotes.size === 0) return board;
    const rows = board.rows.map((row) => {
        const quote =
            (row.sourceSeq === undefined ? undefined : quotes.get(`seq:${String(row.sourceSeq)}`)) ??
            (row.source === '' ? undefined : quotes.get(row.source));
        return quote === undefined ? row : { ...row, sourceQuote: quote };
    });
    return { ...board, rows };
}

// ── 进 system 上下文的 `workItems` 节（模型读的文本由它决定）───────────────

/** 全量形态的硬线：过线就退化成摘要（只给计数，全量按需 `workitem_list`）。 */
const WORKITEMS_FULL_MAX_BYTES = 4096;
const WORKITEMS_FULL_MAX_LINES = 40;

/** 上下文里 Work 级 flow 视图（来自 `flowView`；无 flow = 不出这个键） */
export interface WorkItemsFlowValue {
    id: string;
    name: string;
    spec?: { id: string; name: string };
    steps: Array<{
        id: string;
        title: string;
        state: 'done' | 'current' | 'pending';
        hint?: string;
        at?: number | null;
        skipped?: boolean;
    }>;
    current: string | null;
    assess: boolean;
    done: boolean;
    reject?: { at: number; from: string | null; to: string; reason?: string; by?: string };
}

export interface WorkItemsContextSource {
    readonly workItems: readonly WorkItemFacts[];
    /** 工作规范 + 工作流目录（`<home>/flow/`）；不给 = 没有 flow 视图 */
    readonly catalog?: FlowCatalog;
    /** 这个 Work 的 flowId；null / 缺省 = 普通态 */
    readonly taskFlowId?: string | null;
    /** flow 游标（`work_tasks.flow_current`）：阶段 id | '__assess__' | null */
    readonly flowCurrent?: string | null;
    /** 生效的审批挡（auto = 自动挡，默认；human = 人参与） */
    readonly approvalMode?: ApprovalMode;
    /** 这个 Work 的执行事件（时间正序；补最近打回 / 步骤时间 / 跳过标记 —— 可选） */
    readonly flowEvents?: readonly FlowEventRecord[];
}

/** `workItems` 节的**值**（= 模型在上下文树里看到的那一节） */
export interface WorkItemsContextValue {
    /** Work 级 flow（有 flow 才出这个键） */
    flow?: WorkItemsFlowValue;
    /**
     * **全量 WorkItem 列表**（seq 序；一行一条：`- [status] #号 WorkItem首行 (id)`）。
     * 超过硬线退化成摘要（不给清单，只给 counts + note）。
     */
    items?: string[];
    /** 条数：`open` / `done` / `closed` */
    counts?: { open: number; done: number; closed: number };
    /** 生效的审批挡（auto = 自动挡，默认；human = 人参与） */
    approvalMode?: ApprovalMode;
    note?: string;
    /**
     * 提醒（`workItems-remind.ts` 的 B 档）：只在有触发条件时出现。
     */
    hint?: string;
}

function flowValueOf(src: WorkItemsContextSource): WorkItemsFlowValue | undefined {
    const view = flowView(src.catalog, src.taskFlowId ?? null, src.flowCurrent ?? null, src.flowEvents);
    if (view.flow === null) return undefined;
    return {
        id: view.flow.id,
        name: view.flow.name,
        ...(view.spec === null ? {} : { spec: { id: view.spec.id, name: view.spec.name } }),
        steps: view.steps.map((step) => ({
            id: step.id,
            title: step.title,
            state: step.state,
            ...(step.hint === undefined ? {} : { hint: step.hint }),
            ...(step.at === undefined || step.at === null ? {} : { at: step.at }),
            ...(step.skipped === true ? { skipped: true } : {}),
        })),
        current: view.current,
        assess: view.assess,
        done: view.done,
        ...(view.reject === undefined ? {} : { reject: view.reject }),
    };
}

function workItemLines(rows: readonly WorkItemBoardRow[]): string[] {
    return rows.map((row) => {
        const num = row.number > 0 ? `#${row.number} ` : '';
        return `- [${row.status}] ${num}${workItemLabel(row.workitem, 30)} (${row.id})`;
    });
}

/**
 * `workItems` 节的**唯一**算法：模型读的上下文、界面「目标」视图的源码形态都调这一个函数。
 * 空账本且无 flow 且无 hint → `undefined`（整节缺席）。
 */
export function workItemsContextValue(
    src: WorkItemsContextSource,
    hint?: string,
): WorkItemsContextValue | undefined {
    const flow = flowValueOf(src);
    const sorted = [...src.workItems].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
    const rows: WorkItemBoardRow[] = sorted.map((workitem) => ({
        id: workitem.id,
        number: workitem.number ?? 0,
        workitem: workitem.workitem ?? '',
        source: workitem.source ?? '',
        ...(workitem.sourceSeq === undefined ? {} : { sourceSeq: workitem.sourceSeq }),
        status: workitem.status,
        seq: workitem.seq,
    }));
    if (rows.length === 0 && flow === undefined && hint === undefined && src.approvalMode === undefined) {
        return undefined;
    }
    const counts = { open: 0, done: 0, closed: 0 };
    for (const row of rows) counts[row.status] += 1;
    const lines = workItemLines(rows);
    const tooBig = lines.length > WORKITEMS_FULL_MAX_LINES || lines.join('\n').length > WORKITEMS_FULL_MAX_BYTES;
    return {
        ...(flow === undefined ? {} : { flow }),
        ...(counts.open + counts.done + counts.closed === 0 ? {} : { counts }),
        ...(rows.length === 0
            ? {}
            : tooBig
              ? {
                    note: `WorkItem 较多（${String(lines.length)} 行），这节不给清单；全量用 workitem_list`,
                }
              : { items: lines }),
        ...(src.approvalMode === undefined ? {} : { approvalMode: src.approvalMode }),
        ...(hint === undefined ? {} : { hint }),
    };
}

/**
 * `workItems` 节**落成文本**（YAML）。界面「源码」开关与调试入口都调它。
 */
export interface WorkItemsContextText {
    text: string;
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    /** 清单行数（`summary` 退化后为 0） */
    poolLines: number;
}

export function workItemsContextText(
    src: WorkItemsContextSource,
    hint?: string,
): WorkItemsContextText {
    const value = workItemsContextValue(src, hint);
    if (value === undefined) return { text: '', chars: 0, mode: 'empty', poolLines: 0 };
    const text = toYaml({ workItems: value }, 0);
    return {
        text,
        chars: text.length,
        mode: value.items === undefined ? 'summary' : 'full',
        poolLines: value.items?.length ?? 0,
    };
}

// ── dir bot 房：进行中 Work 的 map（2026-12-28 u74）────────────────────────
//
// 旧批量时代的 `vars.batches` 是「未完成批次 map」；批退役后改成按 Work 挂：
//   · `vars.works`：map（key = Work 号）→ 进行中（open）的 Work 各自带 flow / items / counts；
//   · 已归档（closed）的 Work 不在 map 里（归档 = 不再进 context）。
// 只列 open / done 的 WorkItem 行（closed 只进 counts）——最重项目实测全列 closed 会到
// 282 条，只列未 closed 减到 32 条，上下文体量可控。

export interface WorkContextFacts {
    readonly id: string;
    readonly number: number;
    readonly title: string;
    /** open / closed（closed = 归档，不进上下文） */
    readonly status: string;
    readonly updatedAt?: number;
    readonly flowId?: string | null;
    readonly flowCurrent?: string | null;
    readonly approvalMode?: ApprovalMode | null;
    readonly workItems: readonly WorkItemFacts[];
    readonly flowEvents?: readonly FlowEventRecord[];
}

export interface WorksContextSource {
    readonly works: readonly WorkContextFacts[];
    /** 工作规范 + 工作流目录；不给 = 没有 flow 视图 */
    readonly catalog?: FlowCatalog;
    /** 全局审批挡默认（Work 没覆写时用它算生效挡） */
    readonly defaultApprovalMode?: ApprovalMode;
    /** 当前聚焦的 Work id（给对应条目挂 focused: true） */
    readonly focusedWorkId?: string | null;
}

export interface WorksContextEntry {
    /** Work id（聚焦 / 任务操作时用） */
    id: string;
    title: string;
    /** 当前聚焦的 Work（vars.work 与域工具指向它） */
    focused?: true;
    /** 生效的审批挡（auto 自动挡 / human 人参与） */
    approvalMode?: ApprovalMode;
    flow?: WorkItemsFlowValue;
    /** 未 closed 的 WorkItem 行（open / done）；全部 closed 或为空时不出这个键 */
    items?: string[];
    counts?: { open: number; done: number; closed: number };
    note?: string;
}

export type WorksContextValue = Record<string, WorksContextEntry>;

/**
 * `vars.works` 节的**唯一**算法（dir bot 房）：只含 open 的 Work（closed 归档脱开 context）。
 * 空 = 没有进行中 Work → `undefined`（整节缺席）。
 */
export function worksContextValue(src: WorksContextSource): WorksContextValue | undefined {
    const active = [...src.works]
        .filter((work) => work.status !== 'closed')
        .sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
    if (active.length === 0) return undefined;
    const out: WorksContextValue = {};
    for (const work of active) {
        const flow = flowValueOf({
            workItems: work.workItems,
            ...(src.catalog === undefined ? {} : { catalog: src.catalog }),
            taskFlowId: work.flowId ?? null,
            flowCurrent: work.flowCurrent ?? null,
            ...(work.flowEvents === undefined ? {} : { flowEvents: work.flowEvents }),
        });
        const rows = [...work.workItems]
            .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
            .map((workitem) => ({
                id: workitem.id,
                number: workitem.number ?? 0,
                workitem: workitem.workitem ?? '',
                source: workitem.source ?? '',
                ...(workitem.sourceSeq === undefined ? {} : { sourceSeq: workitem.sourceSeq }),
                status: workitem.status,
                seq: workitem.seq,
            }));
        const counts = { open: 0, done: 0, closed: 0 };
        for (const row of rows) counts[row.status] += 1;
        const activeRows = rows.filter((row) => row.status !== 'closed');
        const lines = workItemLines(activeRows);
        const tooBig = lines.length > WORKITEMS_FULL_MAX_LINES || lines.join('\n').length > WORKITEMS_FULL_MAX_BYTES;
        const approvalMode = effectiveApprovalMode(work.approvalMode ?? null, {
            approvalMode: src.defaultApprovalMode ?? 'auto',
        });
        const entry: WorksContextEntry = {
            id: work.id,
            title: work.title,
            ...(src.focusedWorkId === work.id ? { focused: true as const } : {}),
            approvalMode,
            ...(flow === undefined ? {} : { flow }),
            counts,
            ...(activeRows.length === 0
                ? {}
                : tooBig
                  ? { note: `WorkItem 较多（${String(lines.length)} 行），只给计数；聚焦后用 workitem_list 看全量` }
                  : { items: lines }),
        };
        const baseKey = work.number > 0 ? String(work.number) : work.id;
        const key = out[baseKey] === undefined ? baseKey : `${baseKey}-${work.id}`;
        out[key] = entry;
    }
    return out;
}
