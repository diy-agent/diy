// UnitBoardView —— 任务页「目标」视图：**一条工作一张卡**的左侧清单。
//
// 2026-12-09 用户裁（这条覆盖 2026-11-27 的「目标 → 需求 两级可折叠」）：
//   「goal 简化为卡片式，留简单的需求 / 计划等字段」+「彻底平铺，取消目标层」
//   +「卡片正面只露 需求那一句话 + 状态」。
// 判据来自实测：363 个目标里 230 个（63.4%）一条子需求都没有 —— 树画出来六成是单节点，
// 人早就不看了。于是这里**不再有层级**：rows 按书写顺序平铺，历史（done）折叠。
//
// 为什么仍然只读：writer 只有 agent 的 `unit_*` / `journal` 工具。界面直接改会引出
// 「两边同时改、谁赢」的语义，目前没有这个需求。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`units.text` = 注入 system 的那一节），核对上下文预算时离不开它。
import { Code2, ListTree } from 'lucide-react';
import * as React from 'react';

import type { UnitItem } from '@diy-agent/chat-transport-rpc';
import { roomTitle, type Room } from '../model';
import { ListRow } from './ListRow';
import { unitStatusMeta } from './unitStatus';
import { ArtifactRow } from './ArtifactRow';
import { UnitNeedDetail } from './UnitNeedDetail';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { useUnitBoard } from '../useUnitBoard';
import { useUnitText } from '../useUnitText';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

/**
 * 一张工作卡：**正面只有 状态 + 号 + title**（2026-12-09 用户裁）。
 *
 * `plan` / `checks` 不进正面：那一栏是「扫一眼知道有哪些事、哪些在做」，
 * 详情（点开右侧 view）才回答「怎么做、怎么算完」。
 * 卡片边框而不是纯行：平铺之后行与行之间没有缩进参照，靠边框分段比靠留白清楚。
 */
function WorkCard({
    unit,
    selected,
    onSelect,
}: {
    unit: UnitItem;
    selected: boolean;
    onSelect: (unit: UnitItem) => void;
}): React.JSX.Element {
    return (
        <div
            className={`rounded-lg border bg-card shadow-sm transition-colors ${
                selected ? 'border-sky-500/50 bg-sky-500/5' : 'border-border hover:bg-muted/40'
            }`}
        >
            <ListRow
                leading={<span className={`size-2 rounded-full ${unitStatusMeta(unit.status).dot}`} />}
                // 行首带号（`#3`）：这是人话里的指代，与任务 `#52` 同一套写法（任务内唯一）
                title={unit.number > 0 ? `#${unit.number} ${unit.title}` : unit.title}
                titleText={unit.title}
                active={selected}
                onSelect={() => onSelect(unit)}
            />
        </div>
    );
}

/** 清单（左栏的主体）：**平铺**的工作卡列表 —— 没有层级、没有折叠树，只有历史折叠。 */
function WorkList({
    units,
    selected,
    onSelect,
}: {
    units: readonly UnitItem[];
    selected: string | null;
    onSelect: (unit: UnitItem) => void;
}): React.JSX.Element {
    const current = units.filter((unit) => unit.status !== 'done');
    const history = units.filter((unit) => unit.status === 'done');
    const [historyOpen, setHistoryOpen] = React.useState(false);

    return (
        <>
            <div className="flex flex-col gap-1">
                {current.map((unit) => (
                    <WorkCard key={unit.id} unit={unit} selected={unit.id === selected} onSelect={onSelect} />
                ))}
            </div>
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
                    {historyOpen && (
                        <div className="flex flex-col gap-1">
                            {history.map((unit) => (
                                <WorkCard
                                    key={unit.id}
                                    unit={unit}
                                    selected={unit.id === selected}
                                    onSelect={onSelect}
                                />
                            ))}
                        </div>
                    )}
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
     * 点一条工作时交给宿主 —— 由它开一个并列的 view tab 放详情。
     * 不传就退化成「原地展开右栏」（单视图场景 / 测试里方便）。
     */
    onOpenUnit?: (unitId: string, title: string) => void;
}): React.JSX.Element {
    const [source, setSource] = React.useState(false);
    const [selected, setSelected] = React.useState<string | null>(null);
    // 任务级产物（`unit_id = ''`）：整个任务共用的东西，**只在这一处列一次**。
    // 以前它们会出现在每一条需求的详情里（2026-11-29 用户报「每个 goal 里都有一样的产物」）。
    const [artifactsOpen, setArtifactsOpen] = React.useState(false);
    const { rows: allRoomArtifacts } = useRoomArtifacts(room.id);
    const roomArtifacts = allRoomArtifacts.filter((artifact) => artifact.unitId === '');
    const { board, error } = useUnitBoard(room.id);
    // 源码只在切过去时才拉：列表每 5 秒轮询一次已经够，没必要每次多打一个 RPC
    const { view: textView, error: textError } = useUnitText(room.id, source);

    if (room.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const units = board?.rows ?? [];
    // 「缺验收」按**一条工作**算（平铺之后没有容器）：`checks` 为空 = 这条没有验收口径
    const missingAccept = units.filter((row) => row.checks.length === 0).length;
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    return (
        <div className="flex h-full min-w-0 flex-col">
            {/* 标题栏：任务名 + 计数 + 源码开关（这一页的「头」只该有一个） */}
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
                <span className="min-w-0 truncate text-[12px] font-medium text-foreground">{roomTitle(room)}</span>
                {board !== null && (
                    <span className="flex shrink-0 items-baseline gap-x-2 text-[11px] text-muted-foreground">
                        {/* 平铺之后只有一种计数：「工作 N」 —— 目标/需求两级已经没有了 */}
                        <span>工作 {units.length}</span>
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
                    title={source ? '回到工作列表' : '看源码（模型读到的 YAML 原文）'}
                    aria-pressed={source}
                    className={`${roomArtifacts.length > 0 ? '' : 'ml-auto '}flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${
                        source
                            ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                            : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                >
                    {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                    {source ? '工作' : '源码'}
                </button>
            </div>

            {/* 任务级产物面板：整个任务共用的 lab 地址 / 阶段文档 / PR，只在这一处列 */}
            {artifactsOpen && !source && (
                <div className="flex max-h-48 min-h-0 shrink-0 flex-col gap-0.5 overflow-auto border-b border-border bg-muted/20 px-3 py-1.5">
                    <div className="text-[10px] text-muted-foreground">
                        任务级产物 {roomArtifacts.length} 条（整个任务共用；每条自己的产物在它详情里）
                    </div>
                    {roomArtifacts.map((artifact) => (
                        <ArtifactRow key={artifact.id} artifact={artifact} />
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
            ) : onOpenUnit === undefined ? (
                // 没有宿主（单视图场景）：左边列表 + 右栏详情，两栏原地并排
                <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-2">
                    <div className="flex min-h-0 flex-col gap-1 overflow-auto p-1.5">
                        <WorkList units={units} selected={selected} onSelect={(unit) => setSelected(unit.id)} />
                    </div>
                    <div className="min-h-0 overflow-auto border-t border-border md:border-t-0 md:border-l">
                        {selected === null ? (
                            <div className="p-2.5 text-xs text-muted-foreground">点左边任一张卡看详情。</div>
                        ) : (
                            <UnitNeedDetail roomId={room.id} unitId={selected} />
                        )}
                    </div>
                </div>
            ) : (
                <div className="min-h-0 flex-1 overflow-auto p-1.5">
                    <WorkList
                        units={units}
                        selected={null}
                        onSelect={(unit) => onOpenUnit(unit.id, unit.title)}
                    />
                </div>
            )}

            {error !== null && <div className="px-3 py-1 text-[11px] text-red-500">{error}</div>}
        </div>
    );
}
