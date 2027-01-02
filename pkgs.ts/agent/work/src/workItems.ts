/**
 * workItems.ts —— Work 内「WorkItem 账本」的**派生量**（纯函数，无 IO）。
 *
 * 2026-12-28：批（work_batches）彻底退役 —— WorkItem 直接挂 Work（`work_items.work_id`），
 * 不再分批。上下文唯一账本是 `vars.works`（进行中 Work 的 map，附 items / counts / flow）；
 * 不再有「聚焦 Work」（2026-12-28 u80）：全部进行中 Work 平权，工具一律显式传 workId。
 *
 *   · 只有一级（2026-12-09 用户裁）：一条工作就是一个条目。
 *   · 状态：open（未做）/ done（bot 标完成，待人验收）/ closed（人验收过）。
 *   · 验收 / 打回是 WorkItem 级动作（人操作）；flow 游标在 Work 级（`work_works.flow_current`）。
 */
import { toYaml } from '@diy-agent/context';
import {
    maxWorkItemPriority,
    resolveApprovalMode,
    type ApprovalMode,
    type FlowCatalog,
    type FlowEventRecord,
    type Item,
    type WorkItemPriority,
} from '@diy-agent/protocol';
import { flowView } from './flows.js';
import { requestIdOf, type WorkStepRecord } from './steps.js';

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
    readonly workId?: string;
    readonly number?: number;
    readonly createdAt?: number;
    readonly updatedAt?: number;
    /** 优先级（2026-12-30 Work #278）：P0 最高；null / 未设 = 未定级 */
    readonly priority?: WorkItemPriority | null;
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
    /** 优先级（P0 最高…）；**没有这个键 = 未设** */
    priority?: WorkItemPriority;
    /** 书写顺序（整个 Work 一把号） */
    seq: number;
}

export interface WorkItemBoard {
    /** 全部条目，按 `seq`（书写顺序）—— 视图照这个顺序平铺即可 */
    rows: WorkItemBoardRow[];
    /**
     * **Work 级优先级 = 本 Work 的 WorkItems 的最大优先级投影**（P0 最高；2026-12-30 Work #278）。
     * 不落列，实时算；所有 WorkItem 都未设时没有这个键。
     */
    priority?: WorkItemPriority;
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
        ...(workitem.priority === undefined || workitem.priority === null ? {} : { priority: workitem.priority }),
        seq: workitem.seq,
    }));
    const priority = maxWorkItemPriority(rows);
    return {
        rows,
        ...(priority === undefined ? {} : { priority }),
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

// ── 进 system 上下文的 `works` 节（模型读的文本由它决定）───────────────
//
// 2026-12-28 u74 修订：不再另开 `workItems` 单元 —— `vars.works` 是唯一账本上下文。
// 2026-12-28 u80：取消「聚焦 Work」—— 每个 Work 都是独立条目（没有 focused 标志），
// 提醒 hint 挂在该 Work 条目自己身上。

/** 全量形态的硬线：过线就退化成摘要（只给计数，全量按需 `workitem_list`）。 */
const WORKITEMS_FULL_MAX_BYTES = 4096;
const WORKITEMS_FULL_MAX_LINES = 40;
/** 上下文里每条 Work 最多给几条 step 摘要行（超过只给计数，全量用 api.works.steps.list） */
const WORK_STEPS_CONTEXT_MAX_LINES = 12;

/**
 * 动态步骤 → 上下文摘要行（只含 open / waiting，按创建序）。
 * 格式：`<id> (<type>/<status> [r<rev>] [after=…] [dueAt=…]): <title> [→ to] [· requestId=…]`
 * waiting 带 requestId（回执直接抄它，不用自己拼）。
 */
export function workStepLines(steps: readonly WorkStepRecord[]): string[] {
    const active = steps
        .filter((step) => step.status === 'open' || step.status === 'waiting')
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    if (active.length === 0) return [];
    const lines = active.slice(0, WORK_STEPS_CONTEXT_MAX_LINES).map((step) => {
        const meta: string[] = [`${step.type}/${step.status}`];
        if (step.rev > 1) meta.push(`r${step.rev}`);
        if (step.after.length > 0) meta.push(`after=${step.after.join(',')}`);
        if (step.status === 'open' && step.dueAt !== null) meta.push(`dueAt=${step.dueAt}`);
        const data = step.data as { to?: unknown };
        const to = typeof data.to === 'string' && data.to !== '' ? ` → ${data.to}` : '';
        const requestId = step.type === 'wait' && step.status === 'waiting' ? ` · requestId=${requestIdOf(step)}` : '';
        return `${step.id} (${meta.join(' ')}): ${step.title}${to}${requestId}`;
    });
    if (active.length > WORK_STEPS_CONTEXT_MAX_LINES) {
        lines.push(`… 另有 ${String(active.length - WORK_STEPS_CONTEXT_MAX_LINES)} 条未结步骤（api.works.steps.list 看全量）`);
    }
    return lines;
}

/** 上下文里 Work 级 flow 视图（来自 `flowView`；无 flow = 不出这个键） */
export interface WorksFlowValue {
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

function flowValueOf(input: {
    catalog?: FlowCatalog;
    workFlowId?: string | null;
    flowCurrent?: string | null;
    flowEvents?: readonly FlowEventRecord[];
}): WorksFlowValue | undefined {
    const view = flowView(input.catalog, input.workFlowId ?? null, input.flowCurrent ?? null, input.flowEvents);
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
        // 优先级只在设了的时候画（P0 最高）；未设不占位
        const priority = row.priority === undefined ? '' : `${row.priority} `;
        return `- [${row.status}] ${priority}${num}${workItemLabel(row.workitem, 30)} (${row.id})`;
    });
}

// ── `vars.works`：进行中 Work 的 map（2026-12-28 u74；唯一账本上下文）────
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
    /** 动态步骤（work_steps，可选）：只有 open/waiting 的进上下文（摘要行，见 workStepLines） */
    readonly steps?: readonly WorkStepRecord[];
    /**
     * 工作目录（taskDir：`<数据根>/tasks/<日期>/<Work id>/`，纯派生不落库；Work #352 u8）：
     * 白板 / 数据交换（brief.md 工作定义真源 / notes/ 白板 / files/ 数据交换）。
     */
    readonly workDir?: string;
    /** brief.md 前 N 字截断摘要（文件不存在就没有；要全文自己读文件） */
    readonly brief?: string;
    /** 工作目录顶层小清单（少量文件名；超量截断加总数） */
    readonly files?: readonly string[];
    /** 这个 Work 的 B 档提醒（账本空 / 有 done 待验收 / 有 open / flow 没走完 / 上一轮有人发言）；无则不投 */
    readonly hint?: string;
}

export interface WorksContextSource {
    readonly works: readonly WorkContextFacts[];
    /** 工作规范 + 工作流目录；不给 = 没有 flow 视图 */
    readonly catalog?: FlowCatalog;
    /** 全局审批挡默认（`<home>/flow/settings.json`） */
    readonly defaultApprovalMode?: ApprovalMode;
    /** project bot 的审批挡覆盖（2026-12-30 Work #276）：未设 / null = 跟随全局 */
    readonly projectApprovalMode?: ApprovalMode | null;
}

export interface WorksContextEntry {
    /** Work id（调用 Work 级工具时要显式传的 workId） */
    id: string;
    title: string;
    /**
     * **Work 级优先级 = 它的 WorkItems 的最大优先级投影**（P0 最高；2026-12-30 Work #278）。
     * 真实时算（不落列）；所有 WorkItem 都未设时没有这个键。
     */
    priority?: WorkItemPriority;
    /**
     * 生效的审批挡（Work 覆写 → project bot → 全局 → auto）：
     * auto = 系统自动验收归档（不用等人）；human = 人接管（等人验收 / 打回）。
     */
    approvalMode?: ApprovalMode;
    flow?: WorksFlowValue;
    /** 工作目录路径（taskDir；白板 / 数据交换：brief.md 真源 / notes/ / files/） */
    workDir?: string;
    /** brief.md 前 N 字截断摘要（要全文自己读文件） */
    brief?: string;
    /** 工作目录顶层小清单（少量文件名；目录带子项数） */
    files?: string[];
    /** 动态步骤摘要行（只有 open / waiting 的；work_steps 全结后不出这个键） */
    steps?: string[];
    /** 未 closed 的 WorkItem 行（open / done）；全部 closed 或为空时不出这个键 */
    items?: string[];
    counts?: { open: number; done: number; closed: number };
    note?: string;
    /** 账本提醒（B 档）：这个 Work 自己触发了才出（不再只挂聚焦项） */
    hint?: string;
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
            ...(src.catalog === undefined ? {} : { catalog: src.catalog }),
            workFlowId: work.flowId ?? null,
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
                ...(workitem.priority === undefined || workitem.priority === null
                    ? {}
                    : { priority: workitem.priority }),
                seq: workitem.seq,
            }));
        const counts = { open: 0, done: 0, closed: 0 };
        for (const row of rows) counts[row.status] += 1;
        const activeRows = rows.filter((row) => row.status !== 'closed');
        const lines = workItemLines(activeRows);
        const tooBig = lines.length > WORKITEMS_FULL_MAX_LINES || lines.join('\n').length > WORKITEMS_FULL_MAX_BYTES;
        const approvalMode = resolveApprovalMode({
            work: work.approvalMode ?? null,
            projectBot: src.projectApprovalMode ?? null,
            global: src.defaultApprovalMode ?? null,
        });
        const workPriority = maxWorkItemPriority(rows);
        const stepLines = workStepLines(work.steps ?? []);
        const entry: WorksContextEntry = {
            id: work.id,
            title: work.title,
            ...(workPriority === undefined ? {} : { priority: workPriority }),
            approvalMode,
            ...(flow === undefined ? {} : { flow }),
            ...(work.workDir === undefined || work.workDir === '' ? {} : { workDir: work.workDir }),
            ...(work.brief === undefined || work.brief === '' ? {} : { brief: work.brief }),
            ...(work.files === undefined || work.files.length === 0 ? {} : { files: [...work.files] }),
            ...(stepLines.length === 0 ? {} : { steps: stepLines }),
            counts,
            ...(activeRows.length === 0
                ? {}
                : tooBig
                  ? { note: `WorkItem 较多（${String(lines.length)} 行），只给计数；要全量用 workitem_list（带 workId）` }
                  : { items: lines }),
            ...(work.hint !== undefined && work.hint !== ''
                ? { hint: work.hint }
                : {}),
        };
        const baseKey = work.number > 0 ? String(work.number) : work.id;
        const key = out[baseKey] === undefined ? baseKey : `${baseKey}-${work.id}`;
        out[key] = entry;
    }
    return out;
}

/** `vars.works` 落成文本（YAML）—— 界面「源码」面板 / 调试入口用；与上下文注入同一份算法。 */
export interface WorksContextText {
    text: string;
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    poolLines: number;
}

export function worksContextText(src: WorksContextSource): WorksContextText {
    const value = worksContextValue(src);
    if (value === undefined) return { text: '', chars: 0, mode: 'empty', poolLines: 0 };
    const text = toYaml({ works: value }, 0);
    const entries = Object.values(value);
    const poolLines = entries.reduce(
        (sum, entry) => sum + (entry.items?.length ?? 0) + (entry.steps?.length ?? 0),
        0,
    );
    const mode = entries.some((entry) => entry.items !== undefined || entry.steps !== undefined) ? 'full' : 'summary';
    return { text, chars: text.length, mode, poolLines };
}
