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
//   · 聚焦（`units.focus`）：卡和任务同构之后「在做」是任务级的一条指针，人和 bot 写同一列
//     （人裁「bot 能切，人也能切；人的点覆盖它」—— 谁后写谁最新）。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`units.text` = 注入 system 的那一节），核对上下文预算时离不开它。
import { CheckCircle2, ChevronDown, Code2, ListTree, MessageSquarePlus, Play, RotateCcw, XCircle } from 'lucide-react';
import * as React from 'react';

import type { UnitItem } from '@diy-agent/chat-transport-rpc';
import { roomTitle, type Room } from '../model';
import { ListRow } from './ListRow';
import { unitStatusMeta } from './unitStatus';
import { ArtifactRow } from './ArtifactRow';
import { Markdown } from './Markdown';
import { UnitNeedDetail } from './UnitNeedDetail';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { useUnitBoard } from '../useUnitBoard';
import { useUnitText } from '../useUnitText';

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
    focused,
    onToggle,
    onFocus,
    onClose,
    onAcceptAll,
    onAnnotate,
}: {
    roomId: string;
    unit: UnitItem;
    expanded: boolean;
    /** 它是不是任务**现在**做的那条（`tasks.focus_unit`） */
    focused: boolean;
    onToggle: () => void;
    /** 人点「开始做 / 停」：人的点覆盖 bot（两边写同一列） */
    onFocus: (next: boolean) => void;
    /** 人点「关闭 / 重开」：关闭权在人（关掉未完成的条目 = 取消） */
    onClose: (closed: boolean) => void;
    /** 人点「全部验收」：一次把这条的验收勾满并关掉（降门槛，2026-12-09 用户裁） */
    onAcceptAll: () => void;
    /** 人点「退回」并写一句：不满意的地方（2026-12-10 用户裁） */
    onAnnotate: (text: string) => Promise<boolean>;
}): React.JSX.Element {
    const [noteOpen, setNoteOpen] = React.useState(false);
    const [noteText, setNoteText] = React.useState('');
    const [noteBusy, setNoteBusy] = React.useState(false);
    const claimed = unit.todos.filter((todo) => todo.done).length;
    // 没有「短名」这一层了：卡面直接显示需求全文，按宽度两行截断（2026-12-09 用户裁）
    const requirement = unit.requirement;
    const meta = unitStatusMeta(unit.status, focused);
    /*
     * 「做完了、等人点头」：todo 全勾完。**按钮不再分两颗**（2026-12-10 用户裁：
     * 「等你验收」和「关闭」合并成「完成 / 取消」）—— 人只做二选一，不再先勾再关。
     */
    const waiting = isWaitingForAccept(unit);
    const openNotes = unit.reviewNotes.filter((note) => !note.resolved);
    const toFix = openNotes.filter((note) => !note.botDone).length;
    const toCheck = openNotes.length - toFix;
    return (
        // 层次（2026-12-09 人报「卡片间层次要有」）：
        //   画布 `background` → 卡片 `card` + 描边 → 展开区 `background/40`（下沉的面）。
        //   hover 只提描边与一描白（`foreground/5`），不再整张换底  —— 换底会跟展开状态搞混。
        <div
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
                className="flex w-full cursor-pointer flex-col gap-1.5 px-3 py-2.5 text-left"
            >
                {/*
                 * 状态栏（2026-12-09 用户定顺序）：`#N` → 聚焦开关 → 验收进度 →（靠右）关闭 → 折叠。
                 *
                 * 「未开始 / 开始做」原来是两个东西（一个词 + 一个按钮），现在合成**一个箭头 toggle**：
                 * 它只有两态（这条是不是现在做的那条），所以只该有一个控件。
                 */}
                <span className="flex items-center gap-2 text-xs">
                    {unit.number > 0 && <span className="shrink-0 font-mono text-foreground/60">#{unit.number}</span>}
                    {unit.status === 'open' ? (
                        <button
                            type="button"
                            onClick={(event) => {
                                event.stopPropagation();
                                onFocus(!focused);
                            }}
                            title={
                                focused
                                    ? '取消聚焦（这张不再占「现在」那一块）'
                                    : '钉成「现在做的那条」—— 与 bot 的 unit_focus 是同一列'
                            }
                            aria-pressed={focused}
                            className={`inline-flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 ${
                                focused
                                    ? 'border-sky-500/40 bg-sky-500/10 font-medium text-sky-600 hover:bg-sky-500/20'
                                    : 'border-border text-muted-foreground/80 hover:bg-muted hover:text-foreground'
                            }`}
                        >
                            <Play className={`size-3 ${focused ? 'fill-current' : ''}`} aria-hidden />
                            {meta.label}
                        </button>
                    ) : (
                        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                            <span className={`size-2 rounded-full ${meta.dot}`} />
                            {meta.label}
                        </span>
                    )}
                    {/* 谁在实现（空 = 还没人领，就不画）：需求是公共的，也可能被别的 run 领去干 */}
                    {unit.owner !== '' && (
                        <span
                            title={`在实现：${unit.owner}`}
                            className="max-w-24 shrink-0 truncate rounded-sm bg-foreground/10 px-1.5 py-0.5 text-foreground/70"
                        >
                            {unit.owner}
                        </span>
                    )}
                    {unit.todos.length > 0 && (
                        <span
                            title={`todo：做完 ${String(claimed)} / 共 ${String(unit.todos.length)} 件`}
                            className={`rounded-sm px-1.5 py-0.5 tabular-nums ${
                                claimed === unit.todos.length
                                    ? 'bg-emerald-500/15 font-medium text-emerald-600'
                                    : 'bg-foreground/10 font-medium text-foreground/80'
                            }`}
                        >
                            {claimed}/{unit.todos.length}
                        </span>
                    )}
                    {/*
                     * 人的两个动作（2026-12-10 用户裁：「把等你验收和关闭合并为 2 个按钮，完成、取消」）：
                     * · 完成 = 我验收了，收口（`units.accept`）
                     * · 取消 = 不要了（关掉未完成 = 取消，`units.close`）
                     * 已关闭的卡只剩「重开」—— 那是第三态，不与这两颗并列。
                     */}
                    {/* 批注两档（2026-12-10）：待改归 bot、待复查归人 —— 人才知道什么时候回来看 */}
                    {toFix > 0 && (
                        <span
                            title={`${String(toFix)} 条意见还没改（bot 的活）`}
                            className="shrink-0 rounded-sm bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-600"
                        >
                            待改 {toFix}
                        </span>
                    )}
                    {toCheck > 0 && (
                        <span
                            title={`${String(toCheck)} 条改完了、等你复查`}
                            className="shrink-0 rounded-sm bg-sky-500/15 px-1.5 py-0.5 font-medium text-sky-600"
                        >
                            待复查 {toCheck}
                        </span>
                    )}
                    {unit.status === 'closed' ? (
                        <button
                            type="button"
                            onClick={(event) => {
                                event.stopPropagation();
                                onClose(false);
                            }}
                            title="重开这条（回到待办）"
                            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                        >
                            <RotateCcw className="size-3.5" aria-hidden />
                            重开
                        </button>
                    ) : (
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                            <button
                                type="button"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onAcceptAll();
                                }}
                                title={
                                    waiting
                                        ? 'todo 都做完了：点一下验收并收口'
                                        : '验收并收口（todo 还没全勾也算你认了）'
                                }
                                className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-medium ${
                                    waiting
                                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20'
                                        : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground'
                                }`}
                            >
                                <CheckCircle2 className="size-3.5" aria-hidden />
                                完成
                            </button>
                            <button
                                type="button"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    setNoteOpen((prev) => !prev);
                                }}
                                aria-pressed={noteOpen}
                                title="不满意：退回并写一句哪里不行（条目回到未完成）"
                                className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 ${
                                    noteOpen
                                        ? 'border-amber-500/50 bg-amber-500/15 text-amber-600'
                                        : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground'
                                }`}
                            >
                                <MessageSquarePlus className="size-3.5" aria-hidden />
                                退回
                            </button>
                            <button
                                type="button"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onClose(true);
                                }}
                                title="取消这条（不要了；与「完成」不同，这是关掉没做完的）"
                                className="inline-flex items-center gap-1 rounded-sm border border-border px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                                <XCircle className="size-3.5" aria-hidden />
                                取消
                            </button>
                        </span>
                    )}

                    {/* 退回输入：一句话说清哪里不行（空的不让提交 —— 空的批注等于没说） */}
                    {noteOpen && (
                        <div className="mt-1 flex w-full flex-col gap-1" onClick={(event) => event.stopPropagation()}>
                            <textarea
                                value={noteText}
                                onChange={(event) => setNoteText(event.target.value)}
                                rows={2}
                                placeholder="哪里不行？（一句话；bot 下一轮看得到）"
                                className="w-full resize-y rounded border border-border bg-background px-2 py-1 text-xs leading-relaxed outline-none focus:border-amber-500/50"
                            />
                            <div className="flex items-center justify-end gap-1.5">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setNoteOpen(false);
                                        setNoteText('');
                                    }}
                                    className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted"
                                >
                                    算了
                                </button>
                                <button
                                    type="button"
                                    disabled={noteBusy || noteText.trim() === ''}
                                    onClick={() => {
                                        setNoteBusy(true);
                                        void onAnnotate(noteText)
                                            .then((ok) => {
                                                if (ok) {
                                                    setNoteOpen(false);
                                                    setNoteText('');
                                                }
                                            })
                                            .finally(() => {
                                                setNoteBusy(false);
                                            });
                                    }}
                                    className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600 hover:bg-amber-500/20 disabled:opacity-50"
                                >
                                    {noteBusy ? '提交中…' : '退回并批注'}
                                </button>
                            </div>
                        </div>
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
 * 清单（左栏的主体）：**平铺**的工作卡列表 —— 没有层级，点一张原地展开。
 *
 * 三块（2026-12-09 人裁「聚焦卡钉在最上面单独一块『现在』，其余列在下面」）：
 *   1. 现在 —— 任务级聚焦的那一条（最多一张）；没有就不画这一块
 *   2. 其余 open —— 等挑的（书写顺序）
 *   3. 历史 —— closed，默认折起来（原来用 `done`，同构之后叫 closed）
 */
function WorkList({
    roomId,
    units,
    focus,
    filter,
    expanded,
    onToggle,
    onFocus,
    onClose,
    onAcceptAll,
    onAnnotate,
}: {
    roomId: string;
    units: readonly UnitItem[];
    /** 现在做的那条（`tasks.focus_unit`）；null = 没聚焦 */
    focus: string | null;
    /** 头部计数按钮的筛选态（2026-12-10 用户裁：计数不该只是数字，点一下就只看那批） */
    filter: UnitFilter;
    expanded: ReadonlySet<string>;
    onToggle: (id: string) => void;
    onFocus: (id: string, next: boolean) => void;
    onClose: (id: string, closed: boolean) => void;
    onAcceptAll: (id: string) => void;
    onAnnotate: (id: string, text: string) => Promise<boolean>;
}): React.JSX.Element {
    const matches = (unit: UnitItem): boolean =>
        filter === 'all'
            ? true
            : filter === 'waiting'
              ? isWaitingForAccept(unit)
              : filter === 'missing'
                ? unit.todos.length === 0
                : filter === 'toFix'
                  ? unit.reviewNotes.some((note) => !note.resolved && !note.botDone)
                  : unit.reviewNotes.some((note) => note.botDone && !note.resolved);
    const focused = focus === null ? undefined : units.find((unit) => unit.id === focus && unit.status !== 'closed');
    const focusShown = focused !== undefined && matches(focused) ? focused : undefined;
    const current = units.filter((unit) => unit.id !== focus && unit.status !== 'closed' && matches(unit));
    const history = units.filter((unit) => unit.status === 'closed');
    const [historyOpen, setHistoryOpen] = React.useState(false);

    const card = (unit: UnitItem): React.JSX.Element => (
        <WorkCard
            key={unit.id}
            roomId={roomId}
            unit={unit}
            expanded={expanded.has(unit.id)}
            focused={unit.id === focus}
            onToggle={() => onToggle(unit.id)}
            onFocus={(next) => onFocus(unit.id, next)}
            onClose={(closed) => onClose(unit.id, closed)}
            onAcceptAll={() => onAcceptAll(unit.id)}
            onAnnotate={(text) => onAnnotate(unit.id, text)}
        />
    );

    return (
        <>
            {/* 筛选态说清楚现在看的是什么，空结果也有话说（不白屏、不让人以为数据丢了） */}
            {filter !== 'all' && (
                <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                    只看
                    {filter === 'waiting'
                        ? '「等你验收」'
                        : filter === 'missing'
                          ? '「没拆事」'
                          : filter === 'toFix'
                            ? '「待改」'
                            : '「待复查」'}
                    ：
                    {String(current.length + (focusShown === undefined ? 0 : 1))} 条
                    {' · '}点「工作」看全部
                </div>
            )}
            {focusShown !== undefined && (
                <section className="mb-2 flex flex-col gap-1.5">
                    {/* 这一块的标题必须自己说清楚它是什么：卡片本身长得与下面一样，靠这块位置在说话 */}
                    <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-sky-600">
                        <span className="size-1.5 rounded-full bg-sky-500" />
                        现在
                        <span className="font-normal text-muted-foreground">
                            一次只做这一条（人和 bot 写的是同一个指针）
                        </span>
                    </div>
                    {card(focusShown)}
                </section>
            )}
            <div className="flex flex-col gap-2">{current.map(card)}</div>
            {history.length > 0 && (
                <>
                    <button
                        type="button"
                        onClick={() => setHistoryOpen((prev) => !prev)}
                        aria-expanded={historyOpen}
                        className="mt-1 flex w-full items-center gap-1 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted"
                    >
                        <span className={`text-xs transition-transform ${historyOpen ? 'rotate-90' : ''}`}>▶</span>
                        历史 {history.length}
                    </button>
                    {historyOpen && <div className="flex flex-col gap-2">{history.map(card)}</div>}
                </>
            )}
        </>
    );
}

/** 头部计数按钮的筛选态（2026-12-10 用户裁：计数点一下就只看那批） */
type UnitFilter = 'all' | 'waiting' | 'missing' | 'toFix' | 'toCheck';

/**
 * **等验收**：`checks` 非空、bot 全勾完、人还没全勾。
 *
 * 卡片按钮、头部计数、筛选三处读同一份判据 —— 三处各写一遍就是三处会走样。
 */
function isWaitingForAccept(unit: UnitItem): boolean {
    if (unit.status !== 'open' || unit.todos.length === 0) return false;
    return unit.todos.every((todo) => todo.done);
}

export function UnitBoardView({ room }: { room: Room }): React.JSX.Element {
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
    /** 头部计数的筛选态（再点一次同一颗 = 取消筛选） */
    const [filter, setFilter] = React.useState<UnitFilter>('all');
    const toggleFilter = (next: UnitFilter): void => setFilter((prev) => (prev === next ? 'all' : next));
    const { rows: allRoomArtifacts } = useRoomArtifacts(room.id);
    const roomArtifacts = allRoomArtifacts.filter((artifact) => artifact.unitId === '');
    const { board, error, setFocus, setClosed, acceptAll, annotate } = useUnitBoard(room.id);
    // 源码只在切过去时才拉：列表每 5 秒轮询一次已经够，没必要每次多打一个 RPC
    const { view: textView, error: textError } = useUnitText(room.id, source);

    if (room.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const units = board?.rows ?? [];
    // 头部「在做 #N」与「现在」块读的是同一条 —— 行在 board 里现找，不在别处再存一份标题
    const focusRow = board?.focus == null ? undefined : units.find((unit) => unit.id === board.focus);
    // 「缺验收」按**一条工作**算（平铺之后没有容器）：`checks` 为空 = 这条没有验收口径
    const missingTodos = units.filter((row) => row.todos.length === 0).length;
    const waitingCount = units.filter(isWaitingForAccept).length;
    const toFixCount = units.filter((row) => row.status === 'open' && row.reviewNotes.some((n) => !n.resolved && !n.botDone)).length;
    const toCheckCount = units.filter((row) => row.status === 'open' && row.reviewNotes.some((n) => n.botDone && !n.resolved)).length;
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    return (
        <div className="flex h-full min-w-0 flex-col">
            {/* 标题栏：任务名 + 计数 + 源码开关（这一页的「头」只该有一个） */}
            <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">{roomTitle(room)}</span>
                {board !== null && (
                    <span className="flex shrink-0 items-center gap-1.5 text-xs">
                        {/* 平铺之后只有一种计数：「工作 N」 —— 目标/需求两级已经没有了。
                            有值的才染色（在做 0 不染蓝、缺验收 0 不染黄）：颜色只标“有事”。
                            2026-12-10：它们同时是**筛选器** —— 点一下只看那批，再点取消。 */}
                        <button
                            type="button"
                            onClick={() => setFilter('all')}
                            aria-current={filter === 'all' ? 'true' : undefined}
                            title="全部工作条目"
                            className={`rounded-sm px-1.5 py-0.5 ${
                                filter === 'all'
                                    ? 'bg-foreground/10 text-foreground'
                                    : 'bg-muted text-muted-foreground hover:bg-muted/70'
                            }`}
                        >
                            工作 <span className="tabular-nums text-foreground">{units.length}</span>
                        </button>
                        {/*
                            现在做的那条（`board.focus`；没有就不染色）——
                            这里不再数「在做 N」：同构之后最多一条，数出来只能是 0/1，不如直接标号。
                        */}
                        {focusRow !== undefined && (
                            <span className="rounded-sm bg-sky-500/10 px-1.5 py-0.5 text-sky-600">
                                在做 <span className="font-mono">#{focusRow.number}</span>
                            </span>
                        )}
                        {/* 等你验收 N：这一档才是人该动手的地方（做完了、等人点头）；点它只看这批 */}
                        {waitingCount > 0 && (
                            <button
                                type="button"
                                onClick={() => toggleFilter('waiting')}
                                aria-current={filter === 'waiting' ? 'true' : undefined}
                                title={`${String(waitingCount)} 条 bot 已做完、等你验收 —— 点一下只看这批（卡上「等你验收」一次勾满）`}
                                className={`rounded-sm px-1.5 py-0.5 font-medium text-emerald-600 ${
                                    filter === 'waiting' ? 'bg-emerald-500/25' : 'bg-emerald-500/10 hover:bg-emerald-500/20'
                                }`}
                            >
                                等你验收 <span className="tabular-nums">{waitingCount}</span>
                            </button>
                        )}
                        {toFixCount > 0 && (
                            <button
                                type="button"
                                onClick={() => toggleFilter('toFix')}
                                aria-current={filter === 'toFix' ? 'true' : undefined}
                                title={`${String(toFixCount)} 条批注等着你改 —— 点一下只看这批`}
                                className={`rounded-sm px-1.5 py-0.5 font-medium text-amber-600 ${
                                    filter === 'toFix' ? 'bg-amber-500/25' : 'bg-amber-500/10 hover:bg-amber-500/20'
                                }`}
                            >
                                待改 <span className="tabular-nums">{toFixCount}</span>
                            </button>
                        )}
                        {toCheckCount > 0 && (
                            <button
                                type="button"
                                onClick={() => toggleFilter('toCheck')}
                                aria-current={filter === 'toCheck' ? 'true' : undefined}
                                title={`${String(toCheckCount)} 条改完了、等你复查 —— 点一下只看这批`}
                                className={`rounded-sm px-1.5 py-0.5 font-medium text-sky-600 ${
                                    filter === 'toCheck' ? 'bg-sky-500/25' : 'bg-sky-500/10 hover:bg-sky-500/20'
                                }`}
                            >
                                待复查 <span className="tabular-nums">{toCheckCount}</span>
                            </button>
                        )}
                        {missingTodos > 0 && (
                            <button
                                type="button"
                                onClick={() => toggleFilter('missing')}
                                aria-current={filter === 'missing' ? 'true' : undefined}
                                title={`${String(missingTodos)} 条还没拆成 todo —— 点一下只看这批`}
                                className={`rounded-sm px-1.5 py-0.5 text-amber-500 ${
                                    filter === 'missing' ? 'bg-amber-500/25' : 'bg-amber-500/10 hover:bg-amber-500/20'
                                }`}
                            >
                                没拆事 <span className="tabular-nums">{missingTodos}</span>
                            </button>
                        )}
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
                                ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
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
                            ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                </button>
            </div>

            {/* 任务级产物面板：整个任务共用的 lab 地址 / 阶段文档 / PR，只在这一处列 */}
            {artifactsOpen && !source && (
                <div className="flex max-h-48 min-h-0 shrink-0 flex-col gap-0.5 overflow-auto border-b border-border bg-muted/20 px-3 py-1.5">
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
                    <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                        <span>注入 system 的 units 节原文</span>
                        {textView !== null && (
                            <span>
                                {textView.chars} 字 · ≈{tokens} tok
                            </span>
                        )}
                        {textError !== null && <span className="text-red-500">{textError}</span>}
                    </div>
                    {textView === null ? (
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
                <div className="min-h-0 flex-1 overflow-auto bg-muted p-2">
                    <WorkList
                        roomId={room.id}
                        units={units}
                        focus={board?.focus ?? null}
                        expanded={expanded}
                        onToggle={toggleExpanded}
                        onFocus={(id, next) => setFocus(next ? id : null)}
                        filter={filter}
                        onClose={(id, closed) => setClosed(id, closed)}
                        onAcceptAll={(id) => acceptAll(id)}
                        onAnnotate={(id, text) => annotate(id, text)}
                    />
                </div>
            )}

            {error !== null && <div className="px-3 py-1 text-[11px] text-red-500">{error}</div>}
        </div>
    );
}
