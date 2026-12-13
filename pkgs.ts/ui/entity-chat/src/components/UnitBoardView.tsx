// UnitBoardView —— 任务页「目标」视图：**一条工作一张卡**的左侧清单。
//
// 2026-12-09 用户裁（这条覆盖 2026-11-27 的「目标 → 需求 两级可折叠」）：
//   「goal 简化为卡片式，留简单的需求 / 计划等字段」+「彻底平铺，取消目标层」
//   +「卡片正面只露 需求那一句话 + 状态」。
// 判据来自实测：363 个目标里 230 个（63.4%）一条子需求都没有 —— 树画出来六成是单节点，
// 人早就不看了。于是这里**不再有层级**：rows 按书写顺序平铺，历史（done）折叠。
//
// 为什么仍然只读：writer 只有 agent 的 `unit_*` / `journal` 工具。界面直接改会引出
// 「两边同时改、谁赢」的语义。
//
// **两处例外**（都是人自己的律，2026-12-09）：
//   · 验收勾（`units.check`）：只有人自己知道「这条我验完了」；
//     （人裁「bot 能切，人也能切；人的点覆盖它」—— 谁后写谁最新）。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`units.text` = 注入 system 的那一节），核对上下文预算时离不开它。
import {
    CheckCircle2,
    ChevronDown,
    Code2,
    Eye,
    GitBranch,
    ListTree,
    MessageSquare,
    MessageSquarePlus,
    Package,
    Pencil,
    Play,
    RotateCcw,
    XCircle,
} from 'lucide-react';
import * as React from 'react';

import { Button, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@diy-agent/ui-shadcn';

import type { UnitBatchView, UnitItem, UnitStorageView } from '@diy-agent/chat-transport-rpc';
import { BatchPanel, ClosedBatchPanel } from './BatchPanel';
import { roomTitle, type Chat } from '../model';
import { ListRow } from './ListRow';
import { unitStatusMeta } from './unitStatus';
import { ArtifactRow } from './ArtifactRow';
import { Markdown } from './Markdown';
import { locateUnit, onLocateUnit } from '../unitLocate';
import { UnitNeedDetail } from './UnitNeedDetail';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { useUnitBoard } from '../useUnitBoard';
import { useUnitText } from '../useUnitText';
import { useUnitBatches } from '../useUnitBatches';
import { diy2 } from '../store';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

/**
 * 一张工作卡（2026-12-09 第二轮）：**状态栏 + 需求两行**，点一下**原地展开**。
 *
 * 用户原话：「把卡片再大一些，显示状态栏，和内容 2 行，展开可以展开看到全貌，
 * 不需要单独打开对话框旁的一个 view」—— 所以点卡面就地展开：
 * 详情就长在卡片下面（`UnitNeedDetail` 同一份组件，不再派生第二版）。
 *
 * 卡片边框而不是纯行：平铺之后行与行之间没有缩进参照，靠边框分段比靠留白清楚。
 *
 * 需求正文用 `Markdown` 渲染（2026-12-09 人裁「需要 md 格式显示」）—— 所以卡面不是 `button`：
 * button 里只装行内元素，而 markdown 出的是 `<p>` / `<ul>` / 代码块。改成 `div` + role/键盘事件。
 */
function WorkCard({
    roomId,
    unit,
    expanded,
    onToggle,
    onClose,
    onAcceptAll,
}: {
    roomId: string;
    unit: UnitItem;
    expanded: boolean;
    onToggle: () => void;
    /** 人点「关闭 / 重开」：关闭权在人（关掉未完成的条目 = 取消） */
    onClose: (closed: boolean) => void;
    /** 人点「全部验收」：一次把这条的验收勾满并关掉（降门槛，2026-12-09 用户裁） */
    onAcceptAll: () => void;
}): React.JSX.Element {
    // 没有「短名」这一层了：卡面直接显示需求全文，按宽度两行截断（2026-12-09 用户裁）
    const requirement = unit.requirement;
    const meta = unitStatusMeta(unit.status, false);
    /*
     * todo 已经不在 unit 上（2026-12-12 用户：批次是容器 —— plan / todos / 验收都归批次），
     * 所以这张卡只回答「要什么」；「完成 / 取消」仍是人的两个动作。
     */
    /*
     * 人的意见已经归到批次上（2026-12-13 用户裁）：条目卡上不再有批注、也不再有「待改 / 待复查」记号 ——
     * 批注只在一处（批次卡），这条只回答「要什么」+「做没做完」。
     */
    return (
        // 层次（2026-12-09 人报「卡片间层次要有」）：
        //   画布 `background` → 卡片 `card` + 描边 → 展开区 `background/40`（下沉的面）。
        //   hover 只提描边与一描白（`foreground/5`），不再整张换底  —— 换底会跟展开状态搞混。
        <div
            data-unit-id={unit.id}
            className={`overflow-hidden rounded-lg border bg-card shadow-sm transition-colors ${
                expanded ? 'border-sky-500/40' : 'border-border hover:border-muted-foreground/30'
            }`}
        >
            <div
                role="button"
                tabIndex={0}
                onClick={onToggle}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onToggle();
                    }
                }}
                aria-expanded={expanded}
                className="flex w-full cursor-pointer flex-col gap-1 px-1.5 py-1.5 text-left"
            >
                {/*
                 * 状态栏：`#N` → 状态 →（靠右）完成 / 取消 → 折叠（2026-12-13：卡上不再有聚焦开关）。
                 */}
                <span className="flex items-center gap-2 text-xs">
                    {unit.number > 0 && (
                        <button
                            type="button"
                            onClick={(event) => {
                                event.stopPropagation();
                                locateUnit(unit.id);
                            }}
                            title="在左栏定位这一条"
                            className="shrink-0 rounded-sm px-0.5 font-mono text-foreground/60 hover:bg-foreground/10"
                        >
                            #{unit.number}
                        </button>
                    )}
                    {/* 状态只是个记号（2026-12-13：单条焦点退役，卡上不再有「开始做」开关）；
                        「这一批在做什么」由批次卡上的 todo 勾表达。 */}
                    <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                        <span className={`size-2 rounded-full ${meta.dot}`} />
                        {meta.label}
                    </span>
                    {/*
                     * 人的两个动作（2026-12-10 用户裁：「把等你验收和关闭合并为 2 个按钮，完成、取消」）：
                     * · 完成 = 我验收了，收口（`units.accept`）
                     * · 取消 = 不要了（关掉未完成 = 取消，`units.close`）
                     * 已关闭的卡只剩「重开」—— 那是第三态，不与这两颗并列。
                     */}
                    {unit.status === 'closed' ? (
                                                <Button
                            variant="ghost"
                            size="xs"
                            onClick={(event) => {
                                event.stopPropagation();
                                onClose(false);
                            }}
                            title="重开这条（回到待办）"
                            className="ml-auto text-muted-foreground/70"
                        >
                            <RotateCcw aria-hidden />
                            重开
                        </Button>
                    ) : (
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                                                        {/*
                             * 2026-12-11 用户：「你用颜色太多恶劣，比如『完成』按钮，还以为是完成了呢」。
                             * 上一版做成实心 primary 是错的：暗色下 primary 是近白，实心读起来就是徽标 / 已完成。
                             * 层级用**填 / 描边 / 透明**表达（DESIGN.md §1.5），列表里的动作一律 outline / ghost。
                             */}
                            <Button
                                variant="outline"
                                size="xs"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onAcceptAll();
                                }}
                                title="验收并收口（这条我认了）"
                                className="text-muted-foreground"
                            >
                                <CheckCircle2 aria-hidden />
                                完成
                            </Button>
                                                        <Button
                                variant="ghost"
                                size="xs"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onClose(true);
                                }}
                                title="取消这条（不要了；与「完成」不同，这是关掉没做完的）"
                                className="text-muted-foreground"
                            >
                                <XCircle aria-hidden />
                                取消
                            </Button>
                        </span>
                    )}

                    {/* 折叠箭头永远在最右 */}
                    <ChevronDown
                        aria-hidden
                        className={`size-3.5 shrink-0 text-muted-foreground/60 transition-transform ${
                            expanded ? 'rotate-180' : ''
                        }`}
                    />
                </span>
                {/* 内容：两行（展开时放开截断 —— 全文就在这里看，展开区不再重复一遍） */}
                <div
                    className={`${expanded ? '' : 'line-clamp-2'} text-sm leading-relaxed ${
                        unit.status === 'closed' ? 'text-muted-foreground' : 'text-foreground/90'
                    }`}
                >
                    <Markdown text={requirement} />
                </div>
            </div>
            {expanded && (
                // 展开区是**下沉的面**：浅色主题里 `background` 与 `card` 同为白，只有 `muted` 沉得下去；
                // 深色主题里 muted 比 card 略亮，读作「同一张卡里换了一层」—— 两个方向都对。
                <div className="border-t border-border bg-muted/40">
                    <UnitNeedDetail roomId={roomId} unitId={unit.id} />
                </div>
            )}
        </div>
    );
}

/**
 * 没有当前批次时的那一行：一句话 + 「开一批…」（展开才出现选择器）。
 *
 * 为什么开批要人多选一步：一批 = 这几条一起做、一起验。没选就开，等于先造一个空壳。
 * 池子里一条都没有时不显示按钮 —— 那时该先让 agent 拆需求，不是开批。
 */
function OpenBatchForm({
    pool,
    onCreate,
}: {
    pool: readonly UnitItem[];
    onCreate: (title: string, requirements: string[]) => Promise<boolean>;
}): React.JSX.Element | null {
    const [open, setOpen] = React.useState(false);
    const [title, setTitle] = React.useState('');
    const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = React.useState(false);
    if (pool.length === 0) return null;
    if (!open) {
        return (
            <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                还没有当前批次 —— 挑几条当一批做（一起做、一起验），或者直接逐条做
                <button
                    type="button"
                    onClick={() => setOpen(true)}
                    className="ml-auto shrink-0 rounded border border-border px-1.5 py-0.5 hover:bg-muted"
                >
                    开一批…
                </button>
            </div>
        );
    }
    const toggle = (id: string): void =>
        setPicked((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    const submit = (): void => {
        if (picked.size === 0) return;
        setBusy(true);
        void onCreate(title.trim(), [...picked]).then((ok) => {
            setBusy(false);
            if (!ok) return;
            setOpen(false);
            setTitle('');
            setPicked(new Set());
        });
    };
    return (
        <section className="mb-2 flex flex-col gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2 text-xs">
            <div className="flex items-center gap-1.5">
                <Package className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="font-medium text-foreground">开一批</span>
                <span className="text-muted-foreground">选几条 + 一句标题；批里的条目共用一份做法与勾</span>
            </div>
            <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="这批的一句话（如：执行视图表格重做）"
                className="rounded border border-border bg-background px-1.5 py-1 text-xs text-foreground outline-none focus:border-foreground/40"
            />
            <div className="flex max-h-48 flex-col gap-0.5 overflow-auto">
                {pool.map((unit) => (
                    <label key={unit.id} className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-muted">
                        <input
                            type="checkbox"
                            checked={picked.has(unit.id)}
                            onChange={() => toggle(unit.id)}
                            className="size-3 shrink-0"
                        />
                        <span className="shrink-0 font-mono text-muted-foreground">{`#${String(unit.number)}`}</span>
                        <span className="min-w-0 flex-1 truncate text-foreground">{unit.requirement}</span>
                    </label>
                ))}
            </div>
            <div className="flex items-center justify-end gap-1.5">
                <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="rounded border border-border px-1.5 py-0.5 text-muted-foreground hover:bg-muted"
                >
                    取消
                </button>
                <Button
                    size="sm"
                    className="h-6 px-1.5 text-xs"
                    disabled={busy || picked.size === 0}
                    onClick={submit}
                >
                    {`开批（${String(picked.size)} 条）`}
                </Button>
            </div>
        </section>
    );
}

/**
 * 清单（左栏的主体）：**平铺**的工作卡列表 —— 没有层级，点一张原地展开。
 *
 * 三块（2026-12-09 人裁「聚焦卡钉在最上面单独一块『现在』，其余列在下面」）：
 *   1. 当前批次（2026-12-12 起在 WorkList 顶部；它自己的成员不重复出现在池子里）
 *   2. 待选池 —— 没进当前批的 open（书写顺序）
 *   3. 历史 —— closed，默认折起来（原来用 `done`，同构之后叫 closed）
 */
function WorkList({
    roomId,
    units,
    expanded,
    onToggle,
    onClose,
    onAcceptAll,
    onAcceptBatch,
    onKick,
    onOpenUnit,
    onAnnotateBatch,
    onResolveNote,
    onSaveGit,
    closedOrder,
    batch,
    onSaveBatch,
    onCloseBatch,
}: {
    roomId: string;
    units: readonly UnitItem[];
    expanded: ReadonlySet<string>;
    onToggle: (id: string) => void;
    onClose: (id: string, closed: boolean) => void;
    onAcceptAll: (id: string) => void;
    /** 收批（2026-12-12 批次成实体后按**批号**收）：todo 全勾才允许 */
    onAcceptBatch: () => void;
    /** 踢出：把一条从当前批移走（那条回待选池） */
    onKick: (id: string) => void;
    /** 从批次卡点进来：展开那条需求并滚到它 */
    onOpenUnit: (id: string) => void;
    /** 写一条批注（**对整批**，2026-12-13 用户裁：意见只挂在批次上） */
    onAnnotateBatch: (text: string) => Promise<boolean>;
    /** 收掉一条批注（复查通过） */
    onResolveNote: (noteId: string) => Promise<boolean>;
    /** 人改 git 现场（worktree / 分支 / PR） */
    onSaveGit: (git: { worktree: string; branch: string; pr: string }) => Promise<boolean>;
    /** 历史顺序（服务端已按「最后关闭时间」倒序）—— 刚完成/取消的那条排最前 */
    closedOrder: readonly string[];
    /** 这个任务**当前的批**（`task_batches` 里 status='active' 那条）；null = 没有 */
    batch: UnitBatchView | null;
    /** 开一批（把池子里选中的几条 + 一句标题） */
    onSaveBatch: (title: string, requirements: string[]) => Promise<boolean>;
    /** 放弃这批（条目回池、不关） */
    onCloseBatch: () => void;
}): React.JSX.Element {
    /*
     * 批注搬去批次卡之后，「待改 / 待复查」两档筛选跟着退役（2026-12-13）：
     * 它们是按**单条**的意见算的，而意见现在只有一份、挂在批上。
     */
    /*
     * 池子 = **没进当前批次**的 open 条目（2026-12-12 用户定：批次是**容器**）。
     *
     * 进了批次的那几条归拢到上面的批次卡里，这里不再单列（之前误解成「两边都要画」，
     * 那会让同一条需求在一屏里出现两次，也说不清它到底属于谁）。
     */
    const batchIds = new Set(batch?.requirements ?? []);
    const current = units.filter((unit) => unit.status !== 'closed' && !batchIds.has(unit.id));
    const closedRank = new Map(closedOrder.map((id, index) => [id, index]));
    const history = units
        .filter((unit) => unit.status === 'closed')
        .sort(
            (a, b) =>
                (closedRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (closedRank.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
                // 排名缺失（服务端没给 / 老数据）时退回「编号大的在前」：新号通常就是新关的
                b.number - a.number,
        );
    /*
     * 2026-12-11 用户：「历史需求要排序，按最后关闭时间排序，不然一完成/取消，就找不到了」。
     *
     * 排序本身是对的（服务端 `closed` 按最后关闭时间倒序，见 units.ts）；**找不到**是真的原因在
     * 「历史」默认收起 —— 一收口那张卡就从当前列表消失、钻进一行折叠里。所以默认展开；
     * 展开与否由人自己收。
     */
    const [historyOpen, setHistoryOpen] = React.useState(true);
    // 批次历史（含已收的批）：默认收起，但条数要能看见 —— 所以数据照拉
    const [batchesOpen, setBatchesOpen] = React.useState(false);
    const { batches } = useUnitBatches(roomId);
    // 已收的批按时间倒序（服务端按开批时间正序给；最近收的排最前）
    const closedBatches = batches.filter((item) => item.status === 'closed').slice().reverse();

    const card = (unit: UnitItem): React.JSX.Element => (
        <WorkCard
            key={unit.id}
            roomId={roomId}
            unit={unit}
            expanded={expanded.has(unit.id)}
            onToggle={() => onToggle(unit.id)}
            onClose={(closed) => onClose(unit.id, closed)}
            onAcceptAll={() => onAcceptAll(unit.id)}
        />
    );

    return (
        <>
            {/* 当前工作包（2026-12-12）：四套呈现方案待人选（`BatchPanel`）——
                批级内容（做法 / 统一的勾 / 验收场景 / worktree）只长在这里一份。 */}
            {batch !== null ? (
                <BatchPanel
                    batch={batch}
                    units={units}
                    onAccept={onAcceptBatch}
                    onKick={onKick}
                    onClose={onCloseBatch}
                    onOpenUnit={onOpenUnit}
                    onAnnotate={onAnnotateBatch}
                    onResolveNote={onResolveNote}
                    onSaveGit={onSaveGit}
                />
            ) : (
                <OpenBatchForm pool={current} onCreate={onSaveBatch} />
            )}
            {current.length > 0 ? (
                <div className="flex flex-col gap-2">{current.map(card)}</div>
            ) : (
                batch !== null && (
                    <div className="px-1 text-xs text-muted-foreground">
                        待选池是空的 —— 这一批里的条目与已完成的都在上面/历史里。
                    </div>
                )
            )}
            {/* 分割线（2026-12-13 用户）：上面是「现在（批 / 池子）」，下面是历史 —— 两者别混成一列 */}
            {(history.length > 0 || closedBatches.length > 0) && <div className="mt-1 border-t border-border" />}
            {history.length > 0 && (
                <>
                    {/* 折叠着也能看见「刚关的是哪条」——排序的口径就在这行字上 */}
                    <FoldHeader
                        open={historyOpen}
                        onToggle={() => setHistoryOpen((prev) => !prev)}
                        title={`历史 ${String(history.length)}`}
                        meta={history[0] === undefined ? undefined : `最近 #${String(history[0].number)}`}
                    />
                    {historyOpen && <div className="flex flex-col gap-2">{history.map(card)}</div>}
                </>
            )}

            {/* 批次历史（2026-12-13，u13）：收掉的批放在**视图最下面**（用户：「历史批次放到 view 最下面」）。
                标题行与「历史 N」同一个 FoldHeader（用户：「title 没对齐，用同构的组件」）。 */}
            {closedBatches.length > 0 && (
                <div className="flex flex-col gap-1.5">
                    <FoldHeader
                        open={batchesOpen}
                        onToggle={() => setBatchesOpen((prev) => !prev)}
                        title={`历史批次 ${String(closedBatches.length)}`}
                        meta={`最近 批 ${closedBatches[0]?.id ?? ''}`}
                    />
                    {batchesOpen && (
                        <div className="flex flex-col gap-1.5">
                            {closedBatches.map((item) => (
                                <ClosedBatchPanel key={item.id} batch={item} units={units} />
                            ))}
                        </div>
                    )}
                </div>
            )}

        </>
    );
}

/** 折叠区标题行（「历史 N」「历史批次 N」共用）：对齐与留白只在这一处定义 */
function FoldHeader({
    open,
    onToggle,
    title,
    meta,
}: {
    open: boolean;
    onToggle: () => void;
    title: string;
    /** 右侧的补充（「最近 #12」/「最近 批 4」） */
    meta?: string;
}): React.JSX.Element {
    return (
        <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            title={open ? '收起' : '展开'}
            className="mt-2 flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted"
        >
            <span className={`text-xs transition-transform ${open ? 'rotate-90' : ''}`}>▶</span>
            {title}
            {meta !== undefined && meta !== '' && (
                <span className="ml-1 truncate text-muted-foreground/70">{meta}</span>
            )}
        </button>
    );
}

/** 头部计数按钮的筛选态（2026-12-10 人裁：计数点一下就只看那批） */
// 2026-12-12：`waiting` / `missing` 两档取消（todo 不在 unit 上了，批次才是勾的归属）
type UnitFilter = 'all' | 'toFix' | 'toCheck';

export function UnitBoardView({ room }: { room: Chat }): React.JSX.Element {
    const [source, setSource] = React.useState(false);
    // 展开的是**哪几张卡**（可以同时展开多张：比较两条需求是常见动作，强制单开只会让人来回点）
    const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(new Set());
    const toggleExpanded = (id: string): void =>
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    // 任务级产物（`unit_id = ''`）：整个任务共用的东西，**只在这一处列一次**。
    // 以前它们会出现在每一条需求的详情里（2026-11-29 用户报「每个 goal 里都有一样的产物」）。
    const [artifactsOpen, setArtifactsOpen] = React.useState(false);
    const { rows: allRoomArtifacts } = useRoomArtifacts(room.id);
    const roomArtifacts = allRoomArtifacts.filter((artifact) => artifact.unitId === '');
    const { board, error, setClosed, acceptAll, acceptBatch, saveBatch, kickUnit, closeBatch, annotate, resolveNote } =
        useUnitBoard(room.id);
    // 源码只在切过去时才拉：列表每 5 秒轮询一次已经够，没必要每次多打一个 RPC
    const { view: textView, error: textError } = useUnitText(room.id, source);
    // 「源码」面板分两段（2026-12-13 用户：「我要看存储格式，不是为 UI 拼出来的」）：
    // 默认给库里那几行原样，切到「上下文」才看注入 system 的 units 节。
    const [sourceTab, setSourceTab] = React.useState<'storage' | 'context'>('storage');
    const [storage, setStorage] = React.useState<UnitStorageView | null>(null);
    const [storageError, setStorageError] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (!source || sourceTab !== 'storage') return;
        let alive = true;
        const load = (): void => {
            void diy2.units
                .storage(room.id)
                .then((body) => {
                    if (!alive) return;
                    setStorage(body);
                    setStorageError(null);
                })
                .catch((cause: unknown) => {
                    if (alive) setStorageError(cause instanceof Error ? cause.message : String(cause));
                });
        };
        load();
        const timer = setInterval(load, 5000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [room.id, source, sourceTab]);
    /*
     * 正文里的 `#41` 点一下就定位到这里（2026-12-12 用户：不要改状态，只把 UI 指到那条）。
     * 卡片展开态不动 —— 定位只滚过去 + 闪一圈边，展开与否是人的选择。
     */
    React.useEffect(() => {
        return onLocateUnit((unitId) => {
            const card = document.querySelector<HTMLElement>(`[data-unit-id="${CSS.escape(unitId)}"]`);
            if (card === null) return; // 这条不在列表里（别的房间 / 已删）：什么也不做
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            card.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => card.classList.remove('ring-2', 'ring-amber-400'), 1600);
        });
    }, []);

    if (room.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const units = board?.rows ?? [];
    // 批注只在批次卡上（2026-12-13）：头部不再有「待改 / 待复查」两档计数与筛选
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    return (
        <TooltipProvider>
        <div className="flex h-full min-w-0 flex-col">
            {/* 标题栏：任务名 + 计数 + 源码开关（这一页的「头」只该有一个） */}
            <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">{roomTitle(room)}</span>
                {board !== null && (
                    <span className="flex shrink-0 items-center gap-1.5 text-xs">
                        {/* 一种计数：「工作 N」（批注只在批次卡上，所以这里不再有「待改 / 待复查」两档） */}
                        <span className="rounded-sm bg-muted px-1.5 py-0.5 text-muted-foreground">
                            工作 <span className="tabular-nums text-foreground">{units.length}</span>
                        </span>
                    </span>
                )}
                {roomArtifacts.length > 0 && (
                    <button
                        type="button"
                        onClick={() => setArtifactsOpen((prev) => !prev)}
                        aria-pressed={artifactsOpen}
                        title="任务级产物（lab 地址 / 阶段文档 / PR）—— 整个任务共用，只在这里列一次"
                        className={`ml-auto flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                            artifactsOpen
                                ? 'border-foreground/25 bg-foreground/10 text-foreground'
                                : 'border-border text-muted-foreground hover:bg-muted'
                        }`}
                    >
                        产物 {roomArtifacts.length}
                    </button>
                )}
                <button
                    type="button"
                    onClick={() => setSource((prev) => !prev)}
                    title={source ? '回到工作列表' : '看源码（模型读到的 YAML 原文）'}
                    aria-pressed={source}
                    className={`${roomArtifacts.length > 0 ? '' : 'ml-auto '}flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                        source
                            ? 'border-foreground/25 bg-foreground/10 text-foreground'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                </button>
            </div>

            {/* 任务级产物面板：整个任务共用的 lab 地址 / 阶段文档 / PR，只在这一处列 */}
            {artifactsOpen && !source && (
                <div className="flex max-h-48 min-h-0 shrink-0 flex-col gap-0.5 overflow-auto border-b border-border bg-card px-3 py-1.5">
                    <div className="text-xs text-muted-foreground">
                        任务级产物 {roomArtifacts.length} 条（整个任务共用；每条自己的产物在它详情里）
                    </div>
                    {roomArtifacts.map((artifact) => (
                        <ArtifactRow key={artifact.id} artifact={artifact} />
                    ))}
                </div>
            )}

            {source ? (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        {/* 两个 tab：存储（库里原样） / 上下文（注入 system 的 YAML） */}
                        <span className="inline-flex items-center gap-0.5 rounded border border-border p-0.5">
                            <button
                                type="button"
                                onClick={() => setSourceTab('storage')}
                                aria-current={sourceTab === 'storage' ? 'true' : undefined}
                                className={`rounded-sm px-1.5 py-0.5 ${
                                    sourceTab === 'storage' ? 'bg-foreground/10 text-foreground' : 'hover:bg-muted'
                                }`}
                            >
                                存储
                            </button>
                            <button
                                type="button"
                                onClick={() => setSourceTab('context')}
                                aria-current={sourceTab === 'context' ? 'true' : undefined}
                                className={`rounded-sm px-1.5 py-0.5 ${
                                    sourceTab === 'context' ? 'bg-foreground/10 text-foreground' : 'hover:bg-muted'
                                }`}
                            >
                                上下文
                            </button>
                        </span>
                        {sourceTab === 'storage' ? (
                            <span>库里 task_units / task_batches 原样（不补缺省、不做投影）</span>
                        ) : (
                            <span>注入 system 的 units 节原文</span>
                        )}
                        {sourceTab === 'context' && textView !== null && (
                            <span>
                                {textView.chars} 字 · ≈{tokens} tok
                            </span>
                        )}
                        {(sourceTab === 'storage' ? storageError : textError) !== null && (
                            <span className="text-destructive">{sourceTab === 'storage' ? storageError : textError}</span>
                        )}
                    </div>
                    {sourceTab === 'storage' ? (
                        storage === null ? (
                            <div className="text-muted-foreground">读取中…</div>
                        ) : (
                            <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-[11px] leading-relaxed whitespace-pre text-foreground">
                                {JSON.stringify({ task_batches: storage.batches, task_units: storage.units }, null, 2)}
                            </pre>
                        )
                    ) : textView === null ? (
                        <div className="text-muted-foreground">读取中…</div>
                    ) : textView.text === '' ? (
                        <div className="text-muted-foreground">还没有工作：这一节不注入（整段缺席，不是空节）。</div>
                    ) : (
                        <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-[11px] leading-relaxed whitespace-pre text-foreground">
                            {textView.text}
                        </pre>
                    )}
                </div>
            ) : loading ? (
                <div className="p-3 text-xs text-muted-foreground">读取中…</div>
            ) : units.length === 0 ? (
                <div className="flex flex-col gap-2 p-3 text-xs text-muted-foreground">
                    <div className="font-medium text-foreground">还没有工作</div>
                    <p className="leading-relaxed">
                        跟 agent 说一句「这件事要解决成什么样」，工作卡会长在这里：一张卡一行，
                        点开能看到它的计划、验收与决策。
                    </p>
                </div>
            ) : (
                // 一列到底：卡片原地展开（2026-12-09 用户裁「不需要单独打开对话框旁的 view」）
                <div className="min-h-0 flex-1 overflow-auto bg-muted p-1">
                    <WorkList
                        roomId={room.id}
                        units={units}
                        expanded={expanded}
                        onToggle={toggleExpanded}
                        onClose={(id, closed) => setClosed(id, closed)}
                        onAcceptAll={(id) => acceptAll(id)}
                        onAcceptBatch={() => void acceptBatch()}
                        onKick={(id) => void kickUnit(id)}
                        onOpenUnit={(id) => {
                            setExpanded((prev) => new Set(prev).add(id));
                            // 滚过去：卡在下面的池子里，展开后要看得见它（下一帧再滚，等 DOM 更新）
                            requestAnimationFrame(() => {
                                document.getElementById(`unit-${id}`)?.scrollIntoView({ block: 'center' });
                            });
                        }}
                        onAnnotateBatch={(text) => annotate(text)}
                        onResolveNote={(noteId) => resolveNote(noteId)}
                        // 必须带 batchId：不传 = 开新的一批（服务端会拒「已有当前批」）—— 这是实测踩到的坑
                        onSaveGit={(git) => saveBatch({ batchId: board?.batch?.id, git })}
                        closedOrder={board?.closed ?? []}
                        batch={board?.batch ?? null}
                        onSaveBatch={(title, requirements) => saveBatch({ title, requirements })}
                        onCloseBatch={() => void closeBatch()}
                    />
                </div>
            )}

            {error !== null && <div className="px-3 py-1 text-[11px] text-destructive">{error}</div>}
        </div>
        </TooltipProvider>
    );
}
