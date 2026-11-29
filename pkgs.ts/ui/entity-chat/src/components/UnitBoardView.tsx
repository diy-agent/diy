// UnitBoardView —— 任务页「目标」视图：**只列需求**的左侧清单。
//
// 2026-11-27 用户裁（demo v2 → 实装）：
//   · 这里只回答「这件事要做成哪些东西」—— 一条需求一行，带进度与缺口标记。
//   · 点一条**不在原地展开**，而是由宿主打开一个并列的 view tab（`onOpenUnit`）：
//     需求详情是「和对话平行的一块内容」，不该挤在左侧窄栏里，也不该让左栏在
//     「列表 / 详情」两种形态间来回切（看列表和看详情是两件同时想做的事）。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`units.text` = 注入 system 的那一节），核对上下文预算时离不开它。
//
// 为什么只读：writer 只有 agent 的 `unit_*` / `journal` 工具。界面直接改会引出
// 「两边同时改、谁赢」的语义，目前没有这个需求。
import { Code2, ListTree } from 'lucide-react';
import * as React from 'react';

import type { UnitItem } from '@diy-agent/chat-transport-rpc';
import { roomTitle, type Room } from '../model';
import { ListRow } from './ListRow';
import { unitStatusMeta } from './unitStatus';
import { UnitNeedDetail, kindLabel } from './UnitNeedDetail';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { useUnitBoard } from '../useUnitBoard';
import { useUnitText } from '../useUnitText';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

/**
 * 清单（左栏的主体）：**目标 → 需求** 两级，目标那行可折叠。
 *
 * 2026-11-27 晚 用户改口（这条覆盖前一版的「左栏只列根 + 子项只在详情里」）：
 * 「需求应该显示在左侧目标下面，形成层级、可折叠结构，不然点起来很麻烦；需求和目标都是
 * 人关注的核心，因为已完成目标已经折叠，条目理论上不会过多。」
 *
 * 两版要解决的问题不一样，所以两条都留着：
 *   · **拍平**那一刀解决的是「缩进树 + 步骤挤进来 → 一屏 125 条扫不出重点」；
 *   · **层级**这一刀解决的是「看一个目标得挨个点开才知道它下面有什么」。
 * 于是：只画两层（账本也只有两层）、默认展开、done 的目标仍收进「历史 N」——
 * 折叠的是**历史**，不是层级。
 *
 * 来源引用（↩ 某人：原话）**不在这一栏出现**（用户：「把引用从左边目标树里去掉，放到内部」）：
 * 左栏要能一眼扫完标题 + 状态，引用属于详情。
 */
function NeedsList({
    needs,
    ready,
    selected,
    onSelect,
}: {
    needs: readonly UnitItem[];
    ready: Set<string>;
    selected: string | null;
    onSelect: (unit: UnitItem) => void;
}): React.JSX.Element {
    const byId = new Map(needs.map((unit) => [unit.id, unit]));
    const roots = needs.filter((unit) => unit.parent === null);
    const current = roots.filter((unit) => unit.status !== 'done');
    const history = roots.filter((unit) => unit.status === 'done');
    const [historyOpen, setHistoryOpen] = React.useState(false);
    // 记**收起的**而不是展开的：默认全展开（新目标一出现就能看见它的需求），
    // 这样后加的目标不会因为「不在展开集合里」而默认藏起来。
    const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(new Set());
    const toggle = (id: string): void =>
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const row = (unit: UnitItem, indent: number): React.JSX.Element => {
        const children = unit.children.map((id) => byId.get(id)).filter((child) => child !== undefined);
        const total = children.length;
        const done = children.filter((child) => child.status === 'done').length;
        const pct = total === 0 ? 0 : Math.round((100 * done) / total);
        const expanded = total > 0 && !collapsed.has(unit.id);
        return (
            <ListRow
                key={unit.id}
                indent={indent}
                leading={<span className={`size-2 rounded-full ${unitStatusMeta(unit.status).dot}`} />}
                title={unit.title}
                active={unit.id === selected}
                onSelect={() => onSelect(unit)}
                {...(total === 0 ? {} : { expanded, onToggle: () => toggle(unit.id) })}
                trailing={
                    total === 0 ? undefined : (
                        <span className="flex items-center gap-1">
                            <span className="h-[3px] w-10 overflow-hidden rounded bg-border">
                                <span
                                    className={`block h-full ${unit.status === 'done' ? 'bg-emerald-500' : 'bg-sky-500'}`}
                                    style={{ width: `${pct}%` }}
                                />
                            </span>
                            <span className="text-[10px] tabular-nums text-muted-foreground">
                                {done}/{total}
                            </span>
                        </span>
                    )
                }
                meta={
                    <>
                        {/* 目标行收起时点一句「下面有几条」，展开时那些行就在眼前，不再重复 */}
                        {total > 0 && !expanded && <span>{total} 条需求</span>}
                        {total === 0 && unit.accept.trim() === '' && (
                            <span className="rounded border border-amber-500/30 px-1 text-amber-600">未写验收</span>
                        )}
                    </>
                }
            />
        );
    };

    /** 一个目标 + 它展开时的需求行（需求不再往下嵌套：账本只有两层） */
    const block = (unit: UnitItem): React.JSX.Element => (
        <React.Fragment key={unit.id}>
            {row(unit, 0)}
            {!collapsed.has(unit.id) &&
                unit.children
                    .map((id) => byId.get(id))
                    .filter((child) => child !== undefined)
                    .map((child) => row(child, 1))}
        </React.Fragment>
    );

    return (
        <>
            {current.map(block)}
            {history.length > 0 && (
                <>
                    <button
                        type="button"
                        onClick={() => setHistoryOpen((prev) => !prev)}
                        aria-expanded={historyOpen}
                        className="mt-1 flex w-full items-center gap-1 rounded-lg px-2 py-1 text-left text-[10px] text-muted-foreground hover:bg-muted"
                    >
                        <span className={`transition-transform ${historyOpen ? 'rotate-90' : ''}`}>▶</span>
                        历史 {history.length}
                    </button>
                    {historyOpen && history.map(block)}
                </>
            )}
        </>
    );
}

export function UnitBoardView({
    room,
    onOpenUnit,
}: {
    room: Room;
    /**
     * 点一条需求时交给宿主 —— 由它开一个并列的 view tab 放详情。
     * 不传就退化成「原地展开右栏」（单视图场景 / 测试里方便）。
     */
    onOpenUnit?: (unitId: string, title: string) => void;
}): React.JSX.Element {
    const [source, setSource] = React.useState(false);
    const [selected, setSelected] = React.useState<string | null>(null);
    // 任务级产物（`unit_id = ''`）：整个任务共用的东西，**只在这一处列一次**。
    // 以前它们会出现在每条需求的详情里（2026-11-29 用户报「每个 goal 里都有一样的产物」）。
    const [artifactsOpen, setArtifactsOpen] = React.useState(false);
    const { rows: allRoomArtifacts } = useRoomArtifacts(room.id);
    // **任务级** = 没有挂到具体需求/目标上的（`unit_id = ''`）。挂到某条目标的产物属于那条，
    // 不在这一栏重复（否则同一条 lab 地址会在目标页顶部和它自己详情里各出现一次）。
    const roomArtifacts = allRoomArtifacts.filter((artifact) => artifact.unitId === '');
    const { board, error } = useUnitBoard(room.id);
    // 源码只在切过去时才拉：列表每 5 秒轮询一次已经够，没必要每次多打一个 RPC
    const { view: textView, error: textError } = useUnitText(room.id, source);

    if (room.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const ready = new Set(board?.ready ?? []);
    const needs = board?.rows ?? [];
    const missingAccept = needs.filter((row) => !row.group && row.accept.trim() === '').length;
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    return (
        <div className="flex h-full min-w-0 flex-col">
            {/* 标题栏：任务名 + 计数 + 源码开关（这一页的「头」只该有一个） */}
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
                <span className="min-w-0 truncate text-[12px] font-medium text-foreground">{roomTitle(room)}</span>
                {board !== null && (
                    <span className="flex shrink-0 items-baseline gap-x-2 text-[11px] text-muted-foreground">
                        {/* 口径写清：左边是**目标**（这一栏列的是它），需求数是它下面的条目。
                            原先只写「需求 N」= 把父子两级混成一个数，人问「那到底几件事」答不上来。 */}
                        <span>目标 {needs.filter((unit) => unit.parent === null).length}</span>
                        <span>需求 {needs.length}</span>
                        <span className="text-sky-500">在做 {board.doing.length}</span>
                        {missingAccept > 0 && <span className="text-amber-500">缺验收 {missingAccept}</span>}
                    </span>
                )}
                {roomArtifacts.length > 0 && (
                    <button
                        type="button"
                        onClick={() => setArtifactsOpen((prev) => !prev)}
                        aria-pressed={artifactsOpen}
                        title="任务级产物（lab 地址 / 阶段文档 / PR）—— 整个任务共用，只在这里列一次"
                        className={`ml-auto flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${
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
                    title={source ? '回到目标（需求列表）' : '看源码（模型读到的 YAML 原文）'}
                    aria-pressed={source}
                    className={`${roomArtifacts.length > 0 ? '' : 'ml-auto '}flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${
                        source
                            ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                    {source ? '目标' : '源码'}
                </button>
            </div>

            {/* 任务级产物面板：整个任务共用的 lab 地址 / 阶段文档 / PR，只在这一处列 */}
            {artifactsOpen && !source && (
                <div className="flex max-h-48 min-h-0 shrink-0 flex-col gap-0.5 overflow-auto border-b border-border bg-muted/20 px-3 py-1.5">
                    <div className="text-[10px] text-muted-foreground">
                        任务级产物 {roomArtifacts.length} 条（整个任务共用；需求自己的产物在它详情里）
                    </div>
                    {roomArtifacts.map((artifact) => (
                        <div key={artifact.id} className="flex items-baseline gap-1.5">
                            <span className="w-8 shrink-0 text-[10px] text-muted-foreground">
                                {kindLabel(artifact.kind)}
                            </span>
                            <a
                                href={artifact.url}
                                target="_blank"
                                rel="noreferrer"
                                title={artifact.url}
                                className={`min-w-0 flex-1 truncate text-[11px] hover:underline ${
                                    artifact.status === 'gone' ? 'text-muted-foreground line-through' : 'text-sky-600'
                                }`}
                            >
                                {artifact.label === '' ? artifact.url : artifact.label}
                            </a>
                            {artifact.status === 'gone' && (
                                <span className="shrink-0 text-[10px] text-muted-foreground">已失效</span>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {source ? (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 p-2 text-xs">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-[10px] text-muted-foreground">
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
                        <div className="text-muted-foreground">还没有拆分：这一节不注入（整段缺席，不是空节）。</div>
                    ) : (
                        <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-[11px] leading-relaxed whitespace-pre text-foreground">
                            {textView.text}
                        </pre>
                    )}
                </div>
            ) : loading ? (
                <div className="p-3 text-xs text-muted-foreground">读取中…</div>
            ) : needs.length === 0 ? (
                <div className="flex flex-col gap-2 p-3 text-xs text-muted-foreground">
                    <div className="font-medium text-foreground">还没有目标</div>
                    <p className="leading-relaxed">
                        跟 agent 说一句「这件事要解决成什么样」，目标会长在这里：一个目标一行，
                        点开能看到它的需求、决策与验收口径。
                    </p>
                </div>
            ) : onOpenUnit === undefined ? (
                // 没有宿主（单视图场景）：左边列表 + 右栏详情，两栏原地并排
                <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-2">
                    <NeedsList
                        needs={needs}
                        ready={ready}
                        selected={selected}
                        onSelect={(unit) => setSelected(unit.id)}
                    />
                    <div className="min-h-0 overflow-auto border-t border-border md:border-t-0 md:border-l">
                        {selected === null ? (
                            <div className="p-2.5 text-xs text-muted-foreground">点左边任一条需求看详情。</div>
                        ) : (
                            <UnitNeedDetail roomId={room.id} unitId={selected} />
                        )}
                    </div>
                </div>
            ) : (
                <div className="min-h-0 flex-1 overflow-auto p-1.5">
                    <NeedsList
                        needs={needs}
                        ready={ready}
                        selected={null}
                        onSelect={(unit) => onOpenUnit(unit.id, unit.title)}
                    />
                </div>
            )}

            {error !== null && <div className="px-3 py-1 text-[11px] text-red-500">{error}</div>}
        </div>
    );
}
