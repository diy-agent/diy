/**
 * workItems.ts —— 任务内「WorkItem账本」的**派生量**（纯函数，无 IO）。
 *
 * # 它是什么（2026-11-25 收窄一次，2026-12-09 又收一次）
 *
 * workitem 只做一件事：**和人对齐「这件事要做成哪些东西」的账本**。
 *
 *   · **只有一级**（2026-12-09 用户裁「子项WorkItem和验收这一层级去掉，只有一级了」）：
 *     一条工作就是一个条目。父子那套（`parent` / 容器 / 由子派生状态）全部退役 ——
 *     子项文字并进父条（迁移 `064-workitem-single-level`），之后不可能再产生层级。
 *   · 只有**状态**：open / closed（2026-12-09 与任务同构；「在做」= 任务级的一条聚焦指针）。
 *   · **没有执行规划**：谁先谁后、一次做几个、怎么并行 —— 那是 bot 自己每轮决定的，
 *     不进这个账本。
 *
 * # 派生（一级之后简单到没有分支）
 *
 *   · `batch` = **当前工作包**（批级内容的唯一落点；单条WorkItem的焦点已于 2026-12-13 退役）
 *   · `pool` = open 且**不在当前批里**（进批的那几条归拢到 `batch.workItems`）
 *   · `closed` = closed（界面上叫「历史」）
 *
 * 以前这几条要按「叶子 / 容器」分流、容器状态由子派生 —— 现在每个条目自己说了算。
 */
import { toYaml } from '@diy-agent/context';
import type { ApprovalMode, BatchFlowState, BatchStatus, FlowCatalog, FlowEventRecord, Item } from '@diy-agent/protocol';
import { batchFlowView, statusWithFlow } from './flows.js';
export type { BatchStatus };

// ── 消费方自己的最小形状（2026-12-14 #73 搬包时窄化）─────────────────
//
// 本文件是**纯函数**：只要「算 board 用到的那几个字段」。原先 import 了 store 的
// `WorkItemRecord` / `BatchRecord`，等于让一个渲染模块反向依赖存储层 —— 搬到独立包时顺手
// 窄化成下面几个接口。TS 是结构类型，store 的真记录原样传得进来，不用改调用方。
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

/** 批次的**一个** git 现场（三个空串 = 还没填） */
export interface BatchGitFacts {
    readonly worktree: string;
    readonly branch: string;
    readonly pr: string;
}

/** 批上的一条勾 */
export interface BatchTodoFacts {
    readonly id: string;
    readonly text: string;
    readonly done: boolean;
}

/** 批上的一条人的修改要求 */
export interface BatchNoteFacts {
    readonly id: string;
    readonly text: string;
    readonly state: 'todo' | 'check' | 'done';
    readonly reply: string;
}

/** 算上下文那一节要用到的批次字段（状态按内容派生，2026-12-20） */

export interface BatchFacts {
    readonly id: string;
    readonly title: string;
    /** 批状态（派生：closed / awaiting_accept / in_progress / not_started）；缺省当 `in_progress` */
    readonly status?: BatchStatus;
    /** 批只记当前阶段（`{ current }`；缺省 / null = 无 flow 状态） */
    readonly flow?: BatchFlowState | null;
    readonly workItems: readonly string[];
    readonly plan: string;
    readonly todos: readonly BatchTodoFacts[];
    /** 这批活落在哪些 git 现场（可多个：跨仓库 / 多 worktree）；空 = 还没填 */
    readonly git: readonly BatchGitFacts[];
    readonly notes: readonly BatchNoteFacts[];
}

/**
 * 一条 workitem 的**来源原话**（`source` 那个消息 id 解开之后的样子）。
 *
 * 为什么要拆成「谁 + 原话」（2026-11-26 用户）：「这是我要的吗」这个问题，光有消息 id
 * 答不了 —— id 要人再点一下、还得自己找是谁说的。发言人 + 原话摆在同一行才叫可核对。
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
 * 一条工作的**短形态**：WorkItem全文的第一行、截到 `max` 字（超出加省略号）。
 *
 * 2026-12-09 用户裁「不要 title，按视图宽度截取WorkItem前几个字即可」——
 * 所以任何「列表 / 行内 / 工具输出」需要短名的地方，都用这里现截，不存第二份。
 */
export function workItemLabel(workitem: string, max: number): string {
    const firstLine = workitem.trim().split('\n')[0] ?? '';
    const text = firstLine.trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一个节点 + 它在树上的位置 */
export interface WorkItemBoardRow {
    id: string;
    /** 给人看的任务内编号（`#3`，创建时分配、永不复用）；0 = 老数据没回填 */
    number: number;
    /**
     * WorkItem全文 —— 这条工作**唯一的名字**（2026-12-09 用户裁：不要 title）。
     * 需要短形态时现截：`workItemLabel()` / 卡片按视图宽度截断，不存第二份。
     */
    workitem: string;
    /** 来自哪句人话（`chat_entries.item_id`；空串 = 不知道 —— 不编造来源） */
    source: string;
    /** 来源消息的可靠行身份（`chat_entries.seq`；与 `source` 同源，老数据可能没有） */
    sourceSeq?: number;
    /**
     * `source` 解开后的原话（谁 + 说了什么）；**没有就不带这个键**（老数据 / 消息已删 / 非人类触发）。
     *
     * 为什么不塞进 `workItemBoard`：它是纯函数、不碰 IO；解开消息是 store 的活，
     * 由服务端拼好后经 `withSourceQuotes` 附上。
     */
    sourceQuote?: SourceQuote;
    /** 状态：open / closed（落库值就是有效值） */
    status: WorkItemStatus;
    /** 书写顺序（整个任务一把号：一级之后没有「同父兄弟」这层） */
    seq: number;
}

export interface WorkItemBoard {
    /** 全部条目，按 `seq`（书写顺序）—— 视图照这个顺序平铺即可 */
    rows: WorkItemBoardRow[];
    /**
     * 现在能挑的：open、**也不在当前批里**（批内成员在 `batch.workItems` 里列，
     * 同一条不在两处出现 —— 2026-12-12 用户：「进了批的归拢到批次卡，池子里不再单列」）。
     */
    ready: string[];
    /**
     * 只给了一条批时它就在这里（兼容老调用）；多条批时不给这个键（看 `batches` RPC）。
     *
     * 批级内容（做法 / 统一的勾 / 验收 / 不变量）只在这里一份 —— workitem 行上已经没有它们。
     */
    batch?: BatchFacts;
    /**
     * @deprecated 2026-12-13：修改要求搬去批次（`batch.notes`）之后，按**单条**算的
     * 「待改 / 待复查」没有意义了（修改要求永远对整批）。两列留空一版给老前端兜底。
     */
    toFix: string[];
    toCheck: string[];
    /** 已经关闭的（界面上叫「历史」） */
    closed: string[];
}

/**
 * 算一张 board。输入顺序不敏感；输出顺序稳定（书写顺序 → id）。
 *
 * `batches` 由调用方（store / 工具宿主）给：2026-12-20 起可以有**多条批同时进行**（状态按内容派生，
 * 不再有唯一 active）—— 传数组时 `ready` 就是「open 且不在任何批里」；单条 / 缺省保持兼容。
 * 单条WorkItem上的「焦点」已于 2026-12-13 退役（`tasks.focus_workitem` 删列）。
 */
export function workItemBoard(
    allWorkItems: readonly WorkItemFacts[],
    batches?: BatchFacts | readonly BatchFacts[] | null,
): WorkItemBoard {
    // 一级账本：排序只看 seq（书写顺序），同 seq 用 id 兜底保证稳定
    const sorted = [...allWorkItems].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));

    // 行上没有 updatedAt（那是库内字段，不往界面透）：历史排序要用它，先建个 id→时间 的表
    const workItemUpdated = new Map(sorted.map((workitem) => [workitem.id, workitem.updatedAt ?? 0]));
    const rows: WorkItemBoardRow[] = sorted.map((workitem) => ({
        id: workitem.id,
        // 老数据 / 测试只给了 id 时按 0（「没有号」）：schema 里 number 是必填的整数
        number: workitem.number ?? 0,
        workitem: workitem.workitem ?? '',
        source: workitem.source ?? '',
        ...(workitem.sourceSeq === undefined ? {} : { sourceSeq: workitem.sourceSeq }),
        status: workitem.status,
        seq: workitem.seq,
    }));

    /*
     * 批内成员取给定批的并集；批里引用了已删的 workitem 时自然就过滤掉了。
     */
    const batchList: readonly BatchFacts[] =
        batches === undefined || batches === null
            ? []
            : Array.isArray(batches)
              ? (batches as readonly BatchFacts[])
              : [batches as BatchFacts];
    const members = new Set(batchList.flatMap((batch) => batch.workItems));
    return {
        rows,
        ready: rows.filter((row) => row.status === 'open' && !members.has(row.id)).map((row) => row.id),
        ...(batchList.length === 1 ? { batch: batchList[0] } : {}),
        // 修改要求归批次：按单条算的两档恒空（字段留一版给老前端）
        toFix: [],
        toCheck: [],
        /*
         * 历史按**最后关闭时间**倒序（2026-12-10 用户：「一完成/取消就找不到了」）——
         * 关那一下会刷新 `updated_at`，所以它等于「刚关的排最前」。没有单独的 closed_at 列：
         * 重开再关会让时间往后走，那正是想要的。
         */
        closed: rows
            .filter((row) => row.status === 'closed')
            .sort((a, b) => (workItemUpdated.get(b.id) ?? 0) - (workItemUpdated.get(a.id) ?? 0))
            .map((row) => row.id),
    };
}

/**
 * 原话截断上限：树上它只是一行注解，80 字足够认出「是不是我要的那句」；
 * 剩下的点那一行跳回原消息看全文。
 */
export const SOURCE_QUOTE_MAX_CHARS = 80;

/**
 * 把一条消息解成「来源原话」（纯函数）。
 *
 * 只认**有正文**的消息：chat / notice 取 `data.text`，error 取 `data.message`；
 * tool 条目没有正文、author 缺失的也不编造 —— 返回 `undefined`，界面上就是「不知道是谁提的」。
 *
 * 原话先压成一行（消息里的换行到树行上只会把树撑散），再按**码点**截断：
 * 按 UTF-16 下标切会把 emoji / 生僻字切成半个字符。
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
        // `seq:<n>` 是可靠行身份键（item.id 历史上有重复；调用方有 seq 时优先查它）
        if (item.seq !== undefined) quotes.set(`seq:${String(item.seq)}`, quote);
    }
    return quotes;
}

/**
 * 给 board 的每一行附上「来源原话」（纯函数：`quotes` 由调用方从 store 取）。
 *
 * 没有 quote 的行原样返回 —— 不编造来源；`source` 为空的行走不到这里（本来就没来源）。
 * 输入 board 不改（返回新对象），方便在 handler 里 `workItemBoard(...)` 之后接着拼。
 */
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

/**
 * 把 board 渲染成**平面清单文本**（一行一条）—— 给人看、也直接进 system 上下文。
 *
 * 一级账本之后没有缩进这回事（2026-12-09）：所有条目同一层，行首的号就是身份。
 *
 * 只列 **open 且不在当前批里** 的条目（2026-12-13 人评「ready / tree 两份重叠、u3 去哪了」）：
 *   · 进批的 → `batch.workItems`（带状态）；
 *   · 已关闭的 → 只进 `counts.closed`（要名单用 `workitem_list`）。
 *
 * 每行：`- [>] #号 WorkItem首行 (id)`。**不接修改要求尾巴**（2026-12-13：修改要求只挂在批次上，
 * 修改要求在 `batch.notes` 里，池子里的条目没有可说的修改要求）。
 */
export function workItemPoolLines(board: WorkItemBoard): string[] {
    const workItems = new Set(board.batch?.workItems ?? []);
    return board.rows
        .filter((row) => row.status === 'open' && !workItems.has(row.id))
        .map((row) => {
            // 行首给**号**（`#3`）：模型对人复述时用「标题（#3）」即可，id 仍是工具参数
            const num = row.number > 0 ? `#${row.number} ` : '';
            return `- [>] ${num}${workItemLabel(row.workitem, 30)} (${row.id})`;
        });
}

// ── 进 system 上下文的 `workItems` 节（模型读的文本由它决定）───────────────

/**
 * 全量形态的硬线：过线就退化成摘要（只给名字 + 计数，全树按需 `workitem_list`）。
 *
 * 树行一行一个节点（缩进即层级），所以线按**行数**给更直观：40 行树 ≈ 3KB，
 * 正好是「常见 10~20 条账本天天读得起」的量级；超了才退摘要。
 */
const WORKITEMS_FULL_MAX_BYTES = 4096;
const WORKITEMS_FULL_MAX_LINES = 40;

/** `workItems` 节里的**当前批次**（批级内容的唯一落点：做法 / 统一的勾 / 验收 / 不变量） */
export interface WorkItemsBatchHead {
    /** 批号（`1` / `2`…，人话里叫「批 2」） */
    id: string;
    title: string;
    /** 这批是哪几条（**有序 = 做的顺序**）+ 各自状态；与仓储列同名，不另造词 */
    workItems: Array<{ id: string; number: number; workitem: string; status: WorkItemStatus }>;
    plan?: string;
    todos?: Array<{ id: string; text: string; done: boolean }>;
    /** 这批活落在哪些 git 现场（空的不出这个键；可多个） */
    git?: readonly BatchGitFacts[];
    /**
     * 人的修改要求（2026-12-13 用户裁：**只挂在批次上**，永远对整批）：
     * 只给没收掉的（`todo` 等 bot 改 / `check` 等人复查），收掉的只进计数。
     */
    notes?: Array<{ id: string; text: string; state: string; reply?: string }>;
    /** 还没收掉的修改要求条数（收批会被它挡住，所以模型要能一眼看到） */
    notesPending?: number;
}

/** `workItems` 节的**值**（= 模型在上下文树里看到的那一节） */
export interface WorkItemsContextValue {
    /**
     * **当前工作包**（2026-12-12 用户裁「批次是容器」）：进批的几条归拢在这里，
     * 做法 / todo / 验收只在这一份 —— workitem 行上再也没有它们。没开批就不出这个键。
     */
    batch?: WorkItemsBatchHead;
    /**
     * **待选池**：一行一条（`- [>] #5 WorkItem首行 (u5)  待复查 1`）。
     *
     * 只含 **open 且不在当前批里**的条目 —— 进批的归 `batch.workItems`、
     * 已关闭的只进 `counts.closed`。**同一条WorkItem在这节里只出现一次**，
     * 不再另给一份 JSON 形态的清单（2026-12-13 人评「数据乱的很、两份重叠」）。
     */
    pool?: string[];
    /** 条数（全账本）：`open` 含批内与池子，`closed` 只给数不给名单（要全量用 workitem_list） */
    counts?: { open: number; closed: number };
    note?: string;
    /**
     * 提醒（`workItems-remind.ts` 的 B 档）：只在**有触发条件**时出现 ——
     * 账本还空着 / 上一轮之后有人发言。空树时它是整节唯一的内容，所以空树也会因此
     * 从「整节缺席」变成「一节带 hint 的值」。
     */
    hint?: string;
}

/**
 * 当前批次 → 上下文里那一节。
 *
 * 空字段不出键（不造 `plan: ''` 这种空壳）：模型读到空串会当成「有，但没写」，
 * 而事实是「这批没这条内容」。`workItems` 的顺序就是做的顺序，所以不去重也不重排。
 */
function batchHead(batch: BatchFacts, rowOf: ReadonlyMap<string, WorkItemBoardRow>): WorkItemsBatchHead {
    // 收掉的修改要求不进上下文（历史；人想看整批的修改要求记录在界面里翻）
    const openNotes = batch.notes.filter((note) => note.state !== 'done');
    const git = batch.git.filter((site) => site.worktree !== '' || site.branch !== '' || site.pr !== '');
    const workItems = batch.workItems.map((id) => {
        const row = rowOf.get(id);
        return {
            id,
            number: row?.number ?? 0,
            workitem: workItemLabel(row?.workitem ?? '', 30),
            status: row?.status ?? 'closed',
        };
    });
    return {
        id: batch.id,
        title: batch.title,
        workItems,
        ...(batch.plan === '' ? {} : { plan: batch.plan }),
        ...(batch.todos.length === 0
            ? {}
            : { todos: batch.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })) }),
        ...(git.length === 0 ? {} : { git }),
        ...(openNotes.length === 0
            ? {}
            : {
                  notes: openNotes.map((note) => ({
                      id: note.id,
                      text: note.text,
                      state: note.state,
                      ...(note.reply === '' ? {} : { reply: note.reply }),
                  })),
                  notesPending: openNotes.length,
              }),
    };
}

/**
 * `workItems` 节的**唯一**算法：模型读的上下文、界面「目标」视图的源码形态都调这一个函数。
 *
 * 为什么单独抽出来：它是「同一份事实只设计一次」的落点 —— 界面若自己再拼一遍文本，
 * 两边迟早在某个开关（溢出退化、行尾注释）上分叉，而人看界面时恰恰是在核对
 * 「模型到底读到了什么」。空树返回 `undefined`（= 整节缺席）。
 *
 * 去冗余（2026-12-13）：每条WorkItem只出现在一处 —— 进批的在 `batch.workItems`，
 * 其余 open 的在 `pool`，已关闭的只进 `counts.closed`。不再另给一份 JSON 形态的清单。
 */
export function workItemsContextValue(board: WorkItemBoard, hint?: string): WorkItemsContextValue | undefined {
    // 空树：没有 hint 就是整节缺席（不造空壳）；有 hint 时它就是这一节的**唯一**内容
    if (board.rows.length === 0) return hint === undefined ? undefined : { hint };
    const rowOf = new Map(board.rows.map((row) => [row.id, row] as const));
    /*
     * 当前批次：批级内容是唯一的一份，所以这里给全（做法 / 勾 / 验收 / 不变量）——
     * 模型要能把「这一批怎么做」直接读出来，不必再调一次工具。
     */
    const batch = board.batch === undefined ? {} : { batch: batchHead(board.batch, rowOf) };
    const count = (status: WorkItemStatus): number => board.rows.filter((row) => row.status === status).length;
    const counts = { open: count('open'), closed: count('closed') };
    const pool = workItemPoolLines(board);
    const tooBig = pool.length > WORKITEMS_FULL_MAX_LINES || pool.join('\n').length > WORKITEMS_FULL_MAX_BYTES;
    const extra = hint === undefined ? {} : { hint };
    if (!tooBig) return { ...batch, pool, counts, ...extra };
    return {
        ...batch,
        counts,
        note: `待选池较大（${String(pool.length)} 行），这节不给清单；全量用 workitem_list`,
        ...extra,
    };
}

/**
 * `workItems` 节**落成文本**（YAML）。界面「源码」开关与调试入口都调它。
 *
 * 为什么不留下调用方自己 `toYaml`：文本与值必须同一份 —— 值这边一变（比如给 `pool`
 * 加字段），文本自动跟上；否则「界面显示的和模型读的」会静默分叉。
 *
 * `mode` 区分 `full` / `summary`（超过硬线退化）/ `empty`（还没建账本，整节缺席）：
 * 界面要能说清「为什么我看得到全量、模型只看到待选池」，不然容易被当成上下文丢了。
 */
export interface WorkItemsContextText {
    text: string;
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    /** 待选池行数（`summary` 退化后为 0） */
    poolLines: number;
}

export function workItemsContextText(board: WorkItemBoard): WorkItemsContextText {
    const value = workItemsContextValue(board);
    if (value === undefined) return { text: '', chars: 0, mode: 'empty', poolLines: 0 };
    const text = toYaml({ workItems: value }, 0);
    return {
        text,
        chars: text.length,
        mode: value.pool === undefined ? 'summary' : 'full',
        poolLines: value.pool?.length ?? 0,
    };
}

// ── 批次为中心的上下文（2026-12-16，u21）──────────────────────────────────
//
// 用户裁：**当前未完成的批次进入 vars，以 map 形式更新批次信息**。
//   · `vars.batches`：map（key = 批号）→ 只含未收的批；每个批是一个原子单元
//     （`batches['1']`）—— 改哪一批只发哪一条增量，不会把整张账本重发一遍。
//   · `vars.workItems`：只剩汇总（counts）与提醒 hint，不再是全量树。
//
// 为什么不把 `batches` 塞进 `workItems`：动态单元的 key 是“顶层节的 key”，嵌套一层就投两遍
// （父与子都在 places 里）—— 已于 2026-12-16 在 context 的 map 机制里踩过。

export interface BatchContextWorkItem {
    id: string;
    number: number;
    workitem: string;
    status: WorkItemStatus;
}

/** `vars.batches[批号]` 的值：模型读这一批要读的全在里 */
export interface BatchContextValue {
    title: string;
    status: BatchStatus;
    /** 批次类型（有类型才出键） */
    type?: { id: string; name: string };
    /** flow 进度（有 flow 才出键：步骤清单 + 当前步） */
    flow?: {
        id: string;
        name: string;
        /** 所属工作规范 */
        spec?: { id: string; name: string };
        /** 每步状态：done（当前阶段之前）/ current（当前阶段）/ pending（后面） */
        steps: Array<{
            id: string;
            title: string;
            state: 'done' | 'current' | 'pending';
            hint?: string;
            at?: number | null;
            skipped?: boolean;
        }>;
        /** 当前阶段 id | `__assess__` | null（走完） */
        current: string | null;
        /** 待评估（换流 / 模板改版后） */
        assess: boolean;
        done: boolean;
        /** 最近一次打回（执行事件里有 reject 才有） */
        reject?: { at: number; from: string | null; to: string; reason?: string; by?: string };
    };
    workItems: BatchContextWorkItem[];
    plan?: string;
    todos?: Array<{ id: string; text: string; done: boolean }>;
    git?: readonly BatchGitFacts[];
    notes?: Array<{ id: string; text: string; state: string; reply?: string }>;
    notesPending?: number;
}

export interface WorkItemsContextSource {
    readonly workItems: readonly WorkItemFacts[];
    readonly batches: readonly BatchFacts[];
    /** 工作规范 + 工作流目录（`<home>/flow/`）；不给 = 没有 flow 视图 */
    readonly catalog?: FlowCatalog;
    /** 这个任务的 flowId（task 级统一；null / 缺省 = 普通态） */
    readonly taskFlowId?: string | null;
    /** 生效的审批挡（auto = 自动挡，默认；human = 人参与） */
    readonly approvalMode?: ApprovalMode;
    /** 这个任务的执行事件（时间正序；补最近打回 / 步骤时间 / 跳过标记 —— 可选） */
    readonly flowEvents?: readonly FlowEventRecord[];
}

function batchContextValue(
    batch: BatchFacts,
    rowOf: ReadonlyMap<string, WorkItemBoardRow>,
    catalog: FlowCatalog | undefined,
    taskFlowId: string | null | undefined,
    events?: readonly FlowEventRecord[],
): BatchContextValue {
    const view = batchFlowView(catalog, taskFlowId, batch.flow, events);
    const openNotes = batch.notes.filter((note) => note.state !== 'done');
    const git = batch.git.filter((site) => site.worktree !== '' || site.branch !== '' || site.pr !== '');
    const workItems: BatchContextWorkItem[] = [];
    for (const id of batch.workItems) {
        const row = rowOf.get(id);
        if (row === undefined) continue;
        workItems.push({
            id,
            number: row.number,
            workitem: workItemLabel(row.workitem, 30),
            status: row.status,
        });
    }
    return {
        title: batch.title,
        // 批 22 / u69：flow 没走完就不算待验收（归进行中）—— 与 store 按WorkItem派生的结果合并
        status: statusWithFlow(batch.status ?? 'in_progress', view),
        ...(view.flow === null
            ? {}
            : {
                  flow: {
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
                  },
              }),
        workItems,
        ...(batch.plan === '' ? {} : { plan: batch.plan }),
        ...(batch.todos.length === 0
            ? {}
            : { todos: batch.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })) }),
        ...(git.length === 0 ? {} : { git }),
        ...(openNotes.length === 0
            ? {}
            : {
                  notes: openNotes.map((note) => ({
                      id: note.id,
                      text: note.text,
                      state: note.state,
                      ...(note.reply === '' ? {} : { reply: note.reply }),
                  })),
                  notesPending: openNotes.length,
              }),
    };
}

/** `vars.batches`：未收批次按批号成 map（状态派生）；一条未收批都没有 = 整节缺席 */
export function batchesContextValue(src: WorkItemsContextSource): Record<string, BatchContextValue> | undefined {
    const sorted = [...src.workItems].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
    const rowOf = new Map<string, WorkItemBoardRow>(
        sorted.map((workitem) => [
            workitem.id,
            {
                id: workitem.id,
                number: workitem.number ?? 0,
                workitem: workitem.workitem ?? '',
                source: workitem.source ?? '',
                status: workitem.status,
                seq: workitem.seq,
            },
        ]),
    );
    const out: Record<string, BatchContextValue> = {};
    for (const batch of src.batches) {
        if (batch.status === 'closed') continue;
        out[batch.id] = batchContextValue(
            batch,
            rowOf,
            src.catalog,
            src.taskFlowId,
            src.flowEvents?.filter((event) => event.batchId === batch.id),
        );
    }
    return Object.keys(out).length === 0 ? undefined : out;
}

/** `vars.workItems`：只剩汇总 + 提醒 (hint)；账本空且无 hint = 整节缺席 */
export interface WorkItemsSummaryValue {
    counts?: { open: number; done: number; closed: number };
    /** 生效的审批挡（auto = 自动挡，默认；human = 人参与） */
    approvalMode?: ApprovalMode;
    hint?: string;
}

export function workItemsSummaryValue(
    src: WorkItemsContextSource,
    hint?: string,
): WorkItemsSummaryValue | undefined {
    const counts = { open: 0, done: 0, closed: 0 };
    for (const workitem of src.workItems) counts[workitem.status] += 1;
    const empty = src.workItems.length === 0;
    if (empty && hint === undefined && src.approvalMode === undefined) return undefined;
    return {
        ...(empty ? {} : { counts }),
        ...(src.approvalMode === undefined ? {} : { approvalMode: src.approvalMode }),
        ...(hint === undefined ? {} : { hint }),
    };
}

/**
 * 「源码」面板看到的文本：`batches` + `workItems` 两节的 YAML（与模型读到的同形）。
 */
export function batchesContextText(src: WorkItemsContextSource, hint?: string): WorkItemsContextText {
    const batches = batchesContextValue(src);
    const workItems = workItemsSummaryValue(src, hint);
    if (batches === undefined && workItems === undefined) return { text: '', chars: 0, mode: 'empty', poolLines: 0 };
    const text = toYaml(
        { ...(batches === undefined ? {} : { batches }), ...(workItems === undefined ? {} : { workItems }) },
        0,
    );
    return { text, chars: text.length, mode: 'full', poolLines: 0 };
}
