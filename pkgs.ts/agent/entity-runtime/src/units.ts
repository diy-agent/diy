/**
 * units.ts —— 任务内「需求账本」的**派生量**（纯函数，无 IO）。
 *
 * # 它是什么（2026-11-25 收窄一次，2026-12-09 又收一次）
 *
 * unit 只做一件事：**和人对齐「这件事要做成哪些东西」的账本**。
 *
 *   · **只有一级**（2026-12-09 用户裁「子项需求和验收这一层级去掉，只有一级了」）：
 *     一条工作就是一个条目。父子那套（`parent` / 容器 / 由子派生状态）全部退役 ——
 *     子项文字并进父条（迁移 `064-unit-single-level`），之后不可能再产生层级。
 *   · 只有**状态**：open / closed（2026-12-09 与任务同构；「在做」= 任务级的一条聚焦指针）。
 *   · **没有执行规划**：谁先谁后、一次做几个、怎么并行 —— 那是 bot 自己每轮决定的，
 *     不进这个账本。
 *
 * # 派生（一级之后简单到没有分支）
 *
 *   · `focus` = **现在这一轮做的那一条**（任务级单值；不在这里算，由调用方给）
 *   · `ready` = open 且**不是 focus**（已经聚焦的那条不用再「挑」）
 *   · `closed` = closed（界面上叫「历史」）
 *
 * 以前这几条要按「叶子 / 容器」分流、容器状态由子派生 —— 现在每个条目自己说了算。
 */
import { toYaml } from '@diy-agent/context';

import type { BatchRecord, UnitRecord, UnitReviewNote, UnitStatus, UnitTodo } from './db';
import type { Item } from './types';

/**
 * 一条 unit 的**来源原话**（`source` 那个消息 id 解开之后的样子）。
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
 * 一条工作的**短形态**：需求全文的第一行、截到 `max` 字（超出加省略号）。
 *
 * 2026-12-09 用户裁「不要 title，按视图宽度截取需求前几个字即可」——
 * 所以任何「列表 / 行内 / 工具输出」需要短名的地方，都用这里现截，不存第二份。
 */
export function unitLabel(requirement: string, max = 30): string {
    const firstLine = requirement.trim().split('\n')[0] ?? '';
    const text = firstLine.trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一个节点 + 它在树上的位置 */
export interface UnitBoardRow {
    id: string;
    /** 给人看的任务内编号（`#3`，创建时分配、永不复用）；0 = 老数据没回填 */
    number: number;
    /**
     * 需求全文 —— 这条工作**唯一的名字**（2026-12-09 用户裁：不要 title）。
     * 需要短形态时现截：`unitLabel()` / 卡片按视图宽度截断，不存第二份。
     */
    requirement: string;
    /** @deprecated 旧字段，现为 `todos[0].text` 的镜像 */
    accept: string;
    /** 「怎么做」：步骤 / 改哪里 / 跑什么命令（可推翻重写） */
    plan: string;
    /** 「怎么算完」的逐条形态：每条两个勾（bot 勾完成 / 人勾验收）；空数组 = 还没写 */
    todos: UnitTodo[];
    /** 人提过的批注（含已收/未收）：人写、人收，bot 只能盖「我改完了」 */
    reviewNotes: UnitReviewNote[];
    /**
     * 批次标签（2026-12-12）：几条需求同属一片改动时给同一个短名，空串 = 没分批。
     *
     * 界面上按它分组看进度、整批一次收；它**不是状态**，不影响 `ready` / `focus`。
     */
    batch: string;
    /** 来自哪句人话（`entity_items.id`；空串 = 不知道 —— 不编造来源） */
    source: string;
    /**
     * `source` 解开后的原话（谁 + 说了什么）；**没有就不带这个键**（老数据 / 消息已删 / 非人类触发）。
     *
     * 为什么不塞进 `unitBoard`：它是纯函数、不碰 IO；解开消息是 store 的活，
     * 由服务端拼好后经 `withSourceQuotes` 附上。
     */
    sourceQuote?: SourceQuote;
    /** 状态：open / closed（落库值就是有效值） */
    status: UnitStatus;
    /** 谁在实现（bot / 工作流实例）；空串 = 还没人领。不是「人手动认领」—— 需求是公共的（2026-12-09） */
    owner: string;
    /** 书写顺序（整个任务一把号：一级之后没有「同父兄弟」这层） */
    seq: number;
}

export interface UnitBoard {
    /** 全部条目，按 `seq`（书写顺序）—— 视图照这个顺序平铺即可 */
    rows: UnitBoardRow[];
    /**
     * **现在这一轮做的那一条**（`tasks.focus_unit` 解开之后）；`null` = 没聚焦。
     *
     * 为什么单独一个字段而不是再塞一条状态：卡和任务同构之后「在做」不是卡的状态，
     * 是任务级的**单值**；它决定界面上「现在」那一块显示谁、也决定上下文里让模型做哪条。
     */
    focus: string | null;
    /**
     * 现在能挑的：open、不是 focus、**也不在当前批里**（批内成员在 `batch.members` 里列，
     * 同一条不在两处出现 —— 2026-12-12 用户：「进了批的归拢到批次卡，池子里不再单列」）。
     */
    ready: string[];
    /**
     * **当前工作包**（`task_batches` 的 active 那一条）；没有 = 没开批。
     *
     * 批级内容（做法 / 统一的勾 / 验收 / 不变量）只在这里一份 —— unit 行上已经没有它们。
     */
    batch?: BatchRecord;
    /**
     * **待改**：人提了意见、bot 还没说自己改完（`resolved=false && botDone=false`）。
     * **待复查**：bot 说改完了、人还没复查（`botDone && !resolved`）。
     *
     * 两档分开是因为行动者不同（2026-12-10 用户：「批注也需要 bot 取完成，不然我怎么知道
     * 什么时候再去验收」）：待改是 bot 的活，待复查是人的活。
     */
    toFix: string[];
    toCheck: string[];
    /** 已经关闭的（界面上叫「历史」） */
    closed: string[];
}

/** 只取算 board 要用的字段（测试里可以直接造这几项，不用凑齐 UnitRecord） */
export type UnitFacts = Pick<UnitRecord, 'id' | 'status' | 'seq'> &
    Partial<
        Pick<
            UnitRecord,
            | 'accept'
            | 'plan'
            | 'requirement'
            | 'todos'
            | 'reviewNotes'
            | 'batch'
            | 'source'
            | 'owner'
            | 'taskId'
            | 'number'
            | 'createdAt'
            | 'updatedAt'
        >
    >;

/**
 * 算一张 board。输入顺序不敏感；输出顺序稳定（书写顺序 → id）。
 *
 * `focus` 由调用方（store / 工具宿主）给：它在任务上，不在 unit 行上。
 * 指向不存在 / 已关闭的 unit 时**当没聚焦**（脏数据不制造幽灵条目）。
 */
export function unitBoard(
    allUnits: readonly UnitFacts[],
    focus: string | null = null,
    batch?: BatchRecord | null,
): UnitBoard {
    // 一级账本：排序只看 seq（书写顺序），同 seq 用 id 兜底保证稳定
    const sorted = [...allUnits].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));

    // 行上没有 updatedAt（那是库内字段，不往界面透）：历史排序要用它，先建个 id→时间 的表
    const unitUpdated = new Map(sorted.map((unit) => [unit.id, unit.updatedAt ?? 0]));
    const rows: UnitBoardRow[] = sorted.map((unit) => ({
        id: unit.id,
        // 老数据 / 测试只给了 id 时按 0（「没有号」）：schema 里 number 是必填的整数
        number: unit.number ?? 0,
        requirement: unit.requirement ?? '',
        /*
         * 下面三格是**退役字段的占位**（2026-12-12 用户裁「批次是容器」）：
         * plan / accept / todos 属于批次（`task_batches`），unit 行上不再有它们。
         * 键保留只为不让老前端 / 老缓存崩 —— 值恒为空，**不要把库里的老值读进来**
         * （读了就会有一份「看着像真的」的第二处真相）。
         */
        accept: '',
        plan: '',
        todos: [],
        reviewNotes: unit.reviewNotes ?? [],
        // 批次标签也退役了（批次是独立实体）：只在任务上一条 active，unit 不再存标签
        batch: '',
        source: unit.source ?? '',
        status: unit.status,
        owner: unit.owner ?? '',
        seq: unit.seq,
    }));

    const focused = focus !== null && rows.some((row) => row.id === focus && row.status === 'open') ? focus : null;
    /*
     * 批内成员只从**这一个任务、这一批**里取；`batch` 里引用了已删的 unit 时自然就过滤掉了。
     */
    const members = new Set(batch?.requirements ?? []);
    return {
        rows,
        focus: focused,
        ready: rows
            .filter((row) => row.status === 'open' && row.id !== focused && !members.has(row.id))
            .map((row) => row.id),
        ...(batch === undefined || batch === null ? {} : { batch }),
        toFix: rows.filter((row) => row.status === 'open' && row.reviewNotes.some((note) => !note.resolved && !note.botDone)).map((row) => row.id),
        toCheck: rows.filter(
            (row) => row.status === 'open' && row.reviewNotes.some((note) => note.botDone && !note.resolved) && !row.reviewNotes.some((note) => !note.resolved && !note.botDone),
        ).map((row) => row.id),
        /*
         * 历史按**最后关闭时间**倒序（2026-12-10 用户：「一完成/取消就找不到了」）——
         * 关那一下会刷新 `updated_at`，所以它等于「刚关的排最前」。没有单独的 closed_at 列：
         * 重开再关会让时间往后走，那正是想要的。
         */
        closed: rows
            .filter((row) => row.status === 'closed')
            .sort((a, b) => (unitUpdated.get(b.id) ?? 0) - (unitUpdated.get(a.id) ?? 0))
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
        if (quote !== undefined) quotes.set(item.id, quote);
    }
    return quotes;
}

/**
 * 给 board 的每一行附上「来源原话」（纯函数：`quotes` 由调用方从 store 取）。
 *
 * 没有 quote 的行原样返回 —— 不编造来源；`source` 为空的行走不到这里（本来就没来源）。
 * 输入 board 不改（返回新对象），方便在 handler 里 `unitBoard(...)` 之后接着拼。
 */
export function withSourceQuotes(board: UnitBoard, quotes: ReadonlyMap<string, SourceQuote>): UnitBoard {
    if (quotes.size === 0) return board;
    const rows = board.rows.map((row) => {
        const quote = row.source === '' ? undefined : quotes.get(row.source);
        return quote === undefined ? row : { ...row, sourceQuote: quote };
    });
    return { ...board, rows };
}

/**
 * 把 board 渲染成**平面清单文本**（一行一条）—— 给人看、也直接进 system 上下文。
 *
 * 一级账本之后没有缩进这回事（2026-12-09）：所有条目同一层，行首的号就是身份。
 *
 * 每行：`- [标记] #号 需求首行 (id)`，后面按需接 `待改 N` / `待复查 N`（人的批注）。
 * 标记：`x` = closed，`~` = 现在聚焦的那条，`>` = 还能挑的，空格 = 别的。
 *
 * **这里只画待选池**（2026-12-12）：进了当前批的那几条在 `units.batch` 里列（同一条不在两处），
 * 而 plan / todo 属于批次 —— 行尾不再有 `plan:` / `没拆事` / `做完 x/y` 这些尾巴。
 */
export function unitTreeLines(board: UnitBoard): string[] {
    const ready = new Set(board.ready);
    const members = new Set(board.batch?.requirements ?? []);
    return board.rows
        .filter((row) => !members.has(row.id))
        .map((row) => {
            const mark =
                row.status === 'closed' ? 'x' : row.id === board.focus ? '~' : ready.has(row.id) ? '>' : ' ';
            const tail: string[] = [];
            // 人的批注：待改归 bot、待复查归人 —— 两种句尾，模型一眼知道下一步该谁动
            const openNotes = row.reviewNotes.filter((note) => !note.resolved);
            const toFix = openNotes.filter((note) => !note.botDone).length;
            const toCheck = openNotes.length - toFix;
            if (toFix > 0) tail.push(`待改 ${toFix}`);
            if (toCheck > 0) tail.push(`待复查 ${toCheck}`);
            // 行首给**号**（`#3`）：模型对人复述时用「标题（#3）」即可，id 仍是工具参数
            const num = row.number > 0 ? `#${row.number} ` : '';
            return `- [${mark}] ${num}${unitLabel(row.requirement)} (${row.id})${tail.length === 0 ? '' : `  ${tail.join('  ')}`}`;
        });
}

// ── 进 system 上下文的 `units` 节（模型读的文本由它决定）───────────────

/**
 * 全量形态的硬线：过线就退化成摘要（只给名字 + 计数，全树按需 `unit_list`）。
 *
 * 树行一行一个节点（缩进即层级），所以线按**行数**给更直观：40 行树 ≈ 3KB，
 * 正好是「常见 10~20 条账本天天读得起」的量级；超了才退摘要。
 */
const UNITS_FULL_MAX_BYTES = 4096;
const UNITS_FULL_MAX_LINES = 40;

/** `units` 节里一条「可做 / 在做」条目的形状（`requirement` 是需求首行的短形态，见 `unitLabel`） */
export interface UnitHead {
    id: string;
    requirement: string;
}

/** `units` 节里的**聚焦**：这一轮就做它（任务级单值） */
export interface UnitFocusHead extends UnitHead {
    /** 给人看的号（`#3`），模型复述时用「标题（#3）」 */
    number: number;
}

/** `units` 节里的**当前批次**（批级内容的唯一落点：做法 / 统一的勾 / 验收 / 不变量） */
export interface UnitsBatchHead {
    /** 批号（`1` / `2`…，人话里叫「批 2」） */
    id: string;
    title: string;
    /** 这批是哪几条（**有序 = 做的顺序**）+ 各自状态（在批里列，不再从池子里列） */
    members: Array<{ id: string; number: number; requirement: string; status: UnitStatus }>;
    plan?: string;
    todos?: Array<{ id: string; text: string; done: boolean }>;
    accept?: string;
    invariant?: string;
    /** 这批活落在哪个 git 现场（空的不出这个键） */
    git?: { worktree: string; branch: string; pr: string };
}

/** `units` 节的**值**（= 模型在上下文树里看到的那一节） */
export interface UnitsContextValue {
    /**
     * **当前工作包**（2026-12-12 用户裁「批次是容器」）：进批的几条归拢在这里，
     * 做法 / todo / 验收只在这一份 —— unit 行上再也没有它们。没开批就不出这个键。
     */
    batch?: UnitsBatchHead;
    /**
     * **这一轮就做它**（2026-12-09 用户裁：units 节加 focus；`title` 字段后来整个去掉了，
     * 这里给的是需求的短形态）。
     * 没有聚焦就不出这个键 —— 不造一个 `focus: null` 的空壳，模型会当它「有但空」。
     */
    focus?: UnitFocusHead;
    ready: UnitHead[];
    tree?: string[];
    counts?: { open: number; closed: number };
    note?: string;
    /**
     * 提醒（`units-remind.ts` 的 B 档）：只在**有触发条件**时出现 ——
     * 账本还空着 / 上一轮之后有人发言。空树时它是整节唯一的内容，所以空树也会因此
     * 从「整节缺席」变成「一节带 hint 的值」。
     */
    hint?: string;
}

/**
 * 当前批次 → 上下文里那一节。
 *
 * 空字段不出键（不造 `plan: ''` 这种空壳）：模型读到空串会当成「有，但没写」，
 * 而事实是「这批没这条内容」。`members` 的顺序就是做的顺序，所以不去重也不重排。
 */
function batchHead(batch: BatchRecord, rowOf: ReadonlyMap<string, UnitBoardRow>): UnitsBatchHead {
    const members = batch.requirements.map((id) => {
        const row = rowOf.get(id);
        return {
            id,
            number: row?.number ?? 0,
            requirement: unitLabel(row?.requirement ?? ''),
            status: row?.status ?? 'closed',
        };
    });
    return {
        id: batch.id,
        title: batch.title,
        members,
        ...(batch.plan === '' ? {} : { plan: batch.plan }),
        ...(batch.todos.length === 0
            ? {}
            : { todos: batch.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })) }),
        ...(batch.accept === '' ? {} : { accept: batch.accept }),
        ...(batch.invariant === '' ? {} : { invariant: batch.invariant }),
        ...(batch.git.worktree === '' && batch.git.branch === '' && batch.git.pr === '' ? {} : { git: batch.git }),
    };
}

/**
 * `units` 节的**唯一**算法：模型读的上下文、界面「目标」视图的源码形态都调这一个函数。
 *
 * 为什么单独抽出来：它是「同一份事实只设计一次」的落点 —— 界面若自己再拼一遍文本，
 * 两边迟早在某个开关（溢出退化、行尾注释）上分叉，而人看界面时恰恰是在核对
 * 「模型到底读到了什么」。空树返回 `undefined`（= 整节缺席）。
 *
 * 去冗余：每个节点只在 `tree` 里出现一次（带状态）；`ready` / `doing` 再点名一次
 * 是因为那是**行动指令**，值得重复。`done` 不点名 —— 树行里的 `x` 就是答案。
 */
export function unitsContextValue(board: UnitBoard, hint?: string): UnitsContextValue | undefined {
    // 空树：没有 hint 就是整节缺席（不造空壳）；有 hint 时它就是这一节的**唯一**内容
    if (board.rows.length === 0) return hint === undefined ? undefined : { ready: [], hint };
    const rowOf = new Map(board.rows.map((row) => [row.id, row] as const));
    const head = (ids: string[]): UnitHead[] =>
        ids.map((id) => ({ id, requirement: unitLabel(rowOf.get(id)?.requirement ?? '') }));
    /*
     * 当前批次：批级内容是唯一的一份，所以这里给全（做法 / 勾 / 验收 / 不变量）——
     * 模型要能把「这一批怎么做」直接读出来，不必再调一次工具。
     */
    const batch = board.batch === undefined ? {} : { batch: batchHead(board.batch, rowOf) };
    const focusedRow = board.focus === null ? undefined : rowOf.get(board.focus);
    const focus =
        focusedRow === undefined
            ? {}
            : {
                  focus: {
                      id: focusedRow.id,
                      number: focusedRow.number,
                      requirement: unitLabel(focusedRow.requirement),
                  },
              };
    const tree = unitTreeLines(board);
    const tooBig = tree.length > UNITS_FULL_MAX_LINES || tree.join('\n').length > UNITS_FULL_MAX_BYTES;
    const extra = hint === undefined ? {} : { hint };
    if (!tooBig) return { ...batch, ...focus, ready: head(board.ready), tree, ...extra };
    const count = (status: UnitStatus): number => board.rows.filter((row) => row.status === status).length;
    return {
        ...batch,
        ...focus,
        ready: head(board.ready),
        counts: { open: count('open'), closed: count('closed') },
        note: `账本较大（${board.rows.length} 条），只给现在能挑的；全量用 unit_list`,
        ...extra,
    };
}

/**
 * `units` 节**落成文本**（YAML）。界面「源码」开关与调试入口都调它。
 *
 * 为什么不留下调用方自己 `toYaml`：文本与值必须同一份 —— 值这边一变（比如给 `ready`
 * 加字段），文本自动跟上；否则「界面显示的和模型读的」会静默分叉。
 *
 * `mode` 区分 `full` / `summary`（超过硬线退化）/ `empty`（还没建账本，整节缺席）：
 * 界面要能说清「为什么我看得到全树、模型只看到 ready」，不然容易被当成上下文丢了。
 */
export interface UnitsContextText {
    text: string;
    chars: number;
    mode: 'full' | 'summary' | 'empty';
    treeLines: number;
}

export function unitsContextText(board: UnitBoard): UnitsContextText {
    const value = unitsContextValue(board);
    if (value === undefined) return { text: '', chars: 0, mode: 'empty', treeLines: 0 };
    const text = toYaml({ units: value });
    return {
        text,
        chars: text.length,
        mode: value.tree === undefined ? 'summary' : 'full',
        treeLines: value.tree?.length ?? 0,
    };
}
