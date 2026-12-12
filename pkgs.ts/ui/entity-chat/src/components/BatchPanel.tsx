// BatchPanel.tsx —— 账本顶部的「当前批次」（2026-12-12 用户选定 C：步骤条形式）。
//
// 为什么是步骤条：这一批的条目**有序 = 做的顺序**，步骤条一眼就能回答「走到第几步」。
//
// 2026-12-12 用户的第二轮批注（这一版按它改的）：
//   ① 不显示批次的 title（占地方；真源仍留着，`</>` 里看得到）；
//   ② 需求左对齐、两行折叠、点一下展开全文；
//   ③ 批级字段（做法 / 验收 /…）**标签一行、值一行**，值也两行折叠 —— 避免名字占掉半行；
//   ④ 成员行不再显示这条自己的 todo 进度（`0/2` 看不懂，去掉）；
//   ⑤ 批注的两个图标（✎ 待改 / 👁 待复查）要有 tooltip，并且**可点**：点它 = 展开那条需求看意见。
//
// 数据分工不变：批级内容（做法 / 统一的勾 / 验收 / 不变量 / 现场）只落在批次上；
// 条目仍在下面的列表里（不从池子里藏），批次卡只做「这一批」这一块。
import * as React from 'react';

import { Button, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@diy-agent/ui-shadcn';
import { CheckCircle2, Circle, Code2, Eye, GitBranch, Package, Pencil, X } from 'lucide-react';

import type { UnitBatchView, UnitItem } from '@diy-agent/chat-transport-rpc';

import { toYamlDisplay } from '../lib/yaml';

export interface BatchPanelProps {
    batch: UnitBatchView;
    units: readonly UnitItem[];
    /** 现在聚焦的那条（在批里时步骤条上标「现在」） */
    focusedId?: string;
    onAccept: () => void;
    onKick: (id: string) => void;
    onClose: () => void;
    /** 点批注图标 / 点需求：展开那条需求并滚过去（看意见全文就在它的展开区里） */
    onOpenUnit: (id: string) => void;
}

/** 一条需求的批注记号：待改（bot 的活）/ 待复查（人的活） */
export function noteMarksOf(unit: UnitItem): { toFix: number; toCheck: number } {
    const open = unit.reviewNotes.filter((note) => !note.resolved);
    const toFix = open.filter((note) => !note.botDone).length;
    return { toFix, toCheck: open.length - toFix };
}

/** 两行折叠 + 点一下展开（需求与批级字段共用；`clamp` 由调用方给） */
function Clampable({
    text,
    className = '',
    lines = 2,
}: {
    text: string;
    className?: string;
    /** 折叠时显示几行 */
    lines?: 2;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    return (
        <div
            role="button"
            tabIndex={0}
            onClick={() => setOpen((prev) => !prev)}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setOpen((prev) => !prev);
                }
            }}
            title={open ? '收起' : '展开全文'}
            className={`cursor-pointer text-left whitespace-pre-wrap break-words ${
                open ? '' : lines === 2 ? 'line-clamp-2' : 'line-clamp-1'
            } ${className}`}
        >
            {text}
        </div>
    );
}

function membersOf(batch: UnitBatchView, units: readonly UnitItem[]): UnitItem[] {
    return batch.requirements
        .map((id) => units.find((unit) => unit.id === id))
        .filter((unit): unit is UnitItem => unit !== undefined);
}

function statsOf(members: readonly UnitItem[]): { total: number; closed: number; waiting: number } {
    return {
        total: members.length,
        closed: members.filter((unit) => unit.status === 'closed').length,
        waiting: members.filter(
            (unit) => unit.status === 'open' && unit.todos.length > 0 && unit.todos.every((todo) => todo.done),
        ).length,
    };
}

/** 批级字段：**名字一行、值一行**（名字不再和值抢同一行的宽度），值两行折叠、点开看全 */
function BatchFields({ batch }: { batch: UnitBatchView }): React.JSX.Element {
    const git = [batch.git.worktree, batch.git.branch === '' ? '' : `分支 ${batch.git.branch}`, batch.git.pr].filter(
        (part) => part !== '',
    );
    const block = (label: string, text: string): React.JSX.Element | null =>
        text.trim() === '' ? null : (
            <div className="flex flex-col gap-0.5">
                <span className="text-muted-foreground">{label}</span>
                <Clampable text={text} className="text-foreground/90" />
            </div>
        );
    return (
        <div className="flex flex-col gap-2 border-t border-border pt-2 text-xs">
            {block('做法', batch.plan)}
            {batch.todos.length > 0 && (
                <div className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">统一的勾</span>
                    <span className="flex flex-col gap-0.5">
                        {batch.todos.map((todo) => (
                            <span key={todo.id} className={todo.done ? 'text-foreground/90' : 'text-muted-foreground'}>
                                {`${todo.done ? '✓' : '○'} ${todo.text}`}
                            </span>
                        ))}
                    </span>
                </div>
            )}
            {block('验收', batch.accept)}
            {block('不变量', batch.invariant)}
            {git.length > 0 && (
                <div className="flex flex-col gap-0.5 text-muted-foreground">
                    <span>现场</span>
                    <span className="flex min-w-0 items-center gap-1">
                        <GitBranch className="size-3 shrink-0" />
                        <span className="truncate">{git.join(' · ')}</span>
                    </span>
                </div>
            )}
        </div>
    );
}

/** 批注图标（✎ 待改 / 👁 待复查）：带 tooltip，点它展开那条需求看意见 */
function NoteIcon({
    kind,
    count,
    onOpen,
}: {
    kind: 'fix' | 'check';
    count: number;
    onOpen: () => void;
}): React.JSX.Element {
    const isFix = kind === 'fix';
    const label = isFix
        ? `${String(count)} 条意见还没改（bot 的活）—— 点开这条看意见`
        : `${String(count)} 条改完了、等你复查 —— 点开这条看意见`;
    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <Button
                        variant="ghost"
                        size="icon-2xs"
                        onClick={onOpen}
                        aria-label={label}
                        className={`shrink-0 ${isFix ? 'text-amber-500' : 'text-sky-500'}`}
                    >
                        {isFix ? <Pencil aria-hidden /> : <Eye aria-hidden />}
                    </Button>
                }
            />
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

export function BatchPanel({
    batch,
    units,
    focusedId,
    onAccept,
    onKick,
    onClose,
    onOpenUnit,
}: BatchPanelProps): React.JSX.Element {
    const [yamlOpen, setYamlOpen] = React.useState(false);
    const members = membersOf(batch, units);
    const stats = statsOf(members);
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    // todo 没勾完不许收（不替 bot 勾 todo —— 那是「谁干的活」的证据；服务端也会拒）
    const canAccept = batch.todos.every((todo) => todo.done);

    return (
        <TooltipProvider>
            <section className="mb-2 flex flex-col gap-2 rounded-lg border border-border bg-card px-1.5 py-1.5">
                {/* 标题行：批号 + 进度 + 源码 + 收批/放弃（**不显示批次 title**，2026-12-12 用户） */}
                <div className="flex min-w-0 items-center gap-2 text-xs">
                    <Package className="size-3.5 shrink-0 text-foreground/70" aria-hidden />
                    <span className="shrink-0 text-sm font-medium text-foreground">{`批 ${batch.id}`}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                        {`已完成 ${String(stats.closed)} / ${String(stats.total)}`}
                    </span>
                    {stats.waiting > 0 && (
                        <span className="shrink-0 text-muted-foreground">{`待验收 ${String(stats.waiting)}`}</span>
                    )}
                    <span className="ml-auto flex shrink-0 items-center gap-1">
                        <Button
                            variant="ghost"
                            size="icon-2xs"
                            onClick={() => setYamlOpen((prev) => !prev)}
                            aria-pressed={yamlOpen}
                            title={yamlOpen ? '收起 YAML' : '看这一批的 YAML（标题 / 做法 / 勾 / 验收都在这）'}
                            className="text-muted-foreground"
                        >
                            <Code2 aria-hidden />
                        </Button>
                        {canAccept ? (
                            <Button variant="outline" size="xs" onClick={onAccept}>
                                收批
                            </Button>
                        ) : (
                            <Tooltip>
                                <TooltipTrigger
                                    render={
                                        <span className="cursor-default text-muted-foreground">
                                            {`todo ${String(todosDone)}/${String(batch.todos.length)}`}
                                        </span>
                                    }
                                />
                                <TooltipContent>bot 的 todo 还没勾完 —— 勾完才能收批（不替它勾）</TooltipContent>
                            </Tooltip>
                        )}
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={onClose}
                            title="放弃这批：条目回待选池（不关任何条目）"
                            className="text-muted-foreground"
                        >
                            放弃
                        </Button>
                    </span>
                </div>

                {yamlOpen && (
                    <pre className="max-h-64 overflow-auto rounded border border-border bg-muted/40 p-2 font-mono text-xs leading-relaxed whitespace-pre text-foreground/90">
                        {toYamlDisplay({
                            id: batch.id,
                            title: batch.title,
                            status: batch.status,
                            requirements: batch.requirements,
                            plan: batch.plan,
                            todos: batch.todos,
                            accept: batch.accept,
                            invariant: batch.invariant,
                            git: batch.git,
                            created_at: batch.createdAt,
                            closed_at: batch.closedAt,
                        })}
                    </pre>
                )}

                {/* 步骤条：编号圆圈 + 需求（左对齐、两行折叠、可点开）+ 批注图标 + 移出 */}
                <ol className="m-0 flex min-w-0 list-none flex-col gap-1.5 p-0">
                    {members.map((unit) => {
                        const done = unit.status === 'closed';
                        const { toFix, toCheck } = noteMarksOf(unit);
                        const focused = unit.id === focusedId;
                        return (
                            <li key={unit.id} className="flex min-w-0 items-start gap-1 text-xs">
                                {/* 2026-12-12 用户：去掉序号，改成「是否完成」的图标（放最左，不缩进） */}
                                <span
                                    className="mt-0.5 shrink-0"
                                    title={done ? '已完成' : '还没完成'}
                                    aria-label={done ? '已完成' : '还没完成'}
                                >
                                    {done ? (
                                        <CheckCircle2 className="size-3 text-foreground/60" aria-hidden />
                                    ) : (
                                        <Circle className="size-3 text-muted-foreground/40" aria-hidden />
                                    )}
                                </span>
                                <div className="min-w-0 flex-1">
                                    <Clampable
                                        text={unit.requirement}
                                        className={`text-sm ${done ? 'text-muted-foreground line-through' : 'text-foreground/90'}`}
                                    />
                                </div>
                                {focused && <span className="mt-0.5 shrink-0 text-muted-foreground">现在</span>}
                                {toFix > 0 && (
                                    <span className="mt-0.5">
                                        <NoteIcon kind="fix" count={toFix} onOpen={() => onOpenUnit(unit.id)} />
                                    </span>
                                )}
                                {toCheck > 0 && (
                                    <span className="mt-0.5">
                                        <NoteIcon kind="check" count={toCheck} onOpen={() => onOpenUnit(unit.id)} />
                                    </span>
                                )}
                                {unit.status === 'open' && (
                                    <Button
                                        variant="ghost"
                                        size="icon-2xs"
                                        onClick={() => onKick(unit.id)}
                                        title="从这批移走（那条回待选池，不算取消）"
                                        className="mt-0.5 shrink-0 text-muted-foreground"
                                    >
                                        <X aria-hidden />
                                    </Button>
                                )}
                            </li>
                        );
                    })}
                </ol>

                <BatchFields batch={batch} />
            </section>
        </TooltipProvider>
    );
}
