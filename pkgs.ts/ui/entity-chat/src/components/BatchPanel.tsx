// BatchPanel.tsx —— 账本顶部的「当前批次」（2026-12-12 用户选定 C：步骤条形式）。
//
// 为什么是步骤条：这一批的条目**有序 = 做的顺序**，步骤条一眼就能回答「走到第几步」；
// 用完的勾掉划掉，剩下的就是还能推的。
//
// 三件事（用户 2026-12-12 两次点出来的）：
//   1. 批次要突出：整宽一块、有序步骤、`已完成 x / 总数` 直接写在标题行；
//   2. **需求条目不隐藏**：批内条目仍在下面的列表里（带「批 N」徽标），这里只做批次自己的那块；
//   3. 批注要看得见：成员行带 `待改 N` / `待复查 N` 两个徽标（amber = bot 的活、sky = 你的活）；
//   4. 字段要齐（用户：「你少了几个字段比如 bot 的 todos」）：成员行带**每条 unit 的 todos 进度**
//      （x/y，bot 勾的）与 owner（谁在做）；批级带 plan / 统一的勾 / accept / invariant / git。
//
// 标题行右侧的 `</>` 打开**这份批次的 YAML**（展示用：字段顺序按人关心的排，内嵌 JSON 解开）——
// 与账本卡片里的「源码」是同一个意思：界面上少了什么，能当场对着原文核对。
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';
import { Code2, Eye, GitBranch, Package, Pencil, X } from 'lucide-react';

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
}

/** 一条需求的批注记号：待改（bot 的活）/ 待复查（人的活） */
export function noteMarksOf(unit: UnitItem): { toFix: number; toCheck: number } {
    const open = unit.reviewNotes.filter((note) => !note.resolved);
    const toFix = open.filter((note) => !note.botDone).length;
    return { toFix, toCheck: open.length - toFix };
}

/** 批注徽标：两档分开是因为行动者不同。颜色只当记号，不当状态机（DESIGN §1.5）。 */
function NoteMarks({ unit }: { unit: UnitItem }): React.JSX.Element | null {
    const { toFix, toCheck } = noteMarksOf(unit);
    if (toFix === 0 && toCheck === 0) return null;
    return (
        <span className="flex shrink-0 items-center gap-2">
            {/* 2026-12-12 用户：三处都要、但**文字换图标** —— 徽标只留图标 + 数字，解释在 title 里 */}
            {toFix > 0 && (
                <span className="inline-flex items-center gap-0.5" title={`${String(toFix)} 条意见还没改（bot 的活）`}>
                    <Pencil className="size-3 text-amber-500" aria-hidden />
                    {toFix}
                </span>
            )}
            {toCheck > 0 && (
                <span className="inline-flex items-center gap-0.5" title={`${String(toCheck)} 条改完了、等你复查`}>
                    <Eye className="size-3 text-sky-500" aria-hidden />
                    {toCheck}
                </span>
            )}
        </span>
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

/** 批级字段（做法 / 统一的勾 / 验收 / 不变量 / 现场） */
function BatchFields({ batch }: { batch: UnitBatchView }): React.JSX.Element {
    const git = [batch.git.worktree, batch.git.branch === '' ? '' : `分支 ${batch.git.branch}`, batch.git.pr].filter(
        (part) => part !== '',
    );
    const block = (label: string, text: string): React.JSX.Element | null =>
        text.trim() === '' ? null : (
            <div className="flex min-w-0 gap-2">
                <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
                <span className="min-w-0 whitespace-pre-wrap break-words text-foreground/90">{text}</span>
            </div>
        );
    return (
        <div className="flex flex-col gap-1 border-t border-border pt-1.5 text-xs">
            {block('做法', batch.plan)}
            {batch.todos.length > 0 && (
                <div className="flex min-w-0 gap-2">
                    <span className="w-14 shrink-0 text-muted-foreground">统一的勾</span>
                    <span className="flex min-w-0 flex-col gap-0.5">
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
                <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
                    <span className="w-14 shrink-0">现场</span>
                    <span className="flex min-w-0 items-center gap-1">
                        <GitBranch className="size-3 shrink-0" />
                        <span className="truncate">{git.join(' · ')}</span>
                    </span>
                </div>
            )}
        </div>
    );
}

export function BatchPanel({
    batch,
    units,
    focusedId,
    onAccept,
    onKick,
    onClose,
}: BatchPanelProps): React.JSX.Element {
    const [yamlOpen, setYamlOpen] = React.useState(false);
    const members = membersOf(batch, units);
    const stats = statsOf(members);
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    // todo 没勾完不许收（不替 bot 勾 todo —— 那是「谁干的活」的证据；服务端也会拒）
    const canAccept = batch.todos.every((todo) => todo.done);

    return (
        <section className="mb-2 flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
            {/* 标题行：批号 + 标题 + 进度 + 源码 + 收批/放弃 */}
            <div className="flex min-w-0 items-center gap-2 text-xs">
                <Package className="size-3.5 shrink-0 text-foreground/70" aria-hidden />
                <span className="shrink-0 text-sm font-medium text-foreground">{`批 ${batch.id}`}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                    {batch.title === '' ? '（没写标题）' : batch.title}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                    {`已完成 ${String(stats.closed)} / ${String(stats.total)}`}
                </span>
                {stats.waiting > 0 && (
                    <span className="shrink-0 text-muted-foreground">{`待验收 ${String(stats.waiting)}`}</span>
                )}
                <Button
                    variant="ghost"
                    size="icon-2xs"
                    onClick={() => setYamlOpen((prev) => !prev)}
                    aria-pressed={yamlOpen}
                    title={yamlOpen ? '收起 YAML' : '看这一批的 YAML（库里的字段原样）'}
                    className="shrink-0 text-muted-foreground"
                >
                    <Code2 aria-hidden />
                </Button>
                {canAccept ? (
                    <Button variant="outline" size="xs" onClick={onAccept} className="shrink-0">
                        收批
                    </Button>
                ) : (
                    <span
                        className="shrink-0 text-muted-foreground"
                        title="bot 还有 todo 没勾完 —— 不替它勾，勾完才能收批"
                    >
                        {`todo ${String(todosDone)}/${String(batch.todos.length)}`}
                    </span>
                )}
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={onClose}
                    title="放弃这批：条目回待选池（不关任何条目）"
                    className="shrink-0 text-muted-foreground"
                >
                    放弃
                </Button>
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

            {/* 步骤条：条目有序 = 做的顺序；编号圆圈 / 已完成打勾划线 */}
            <ol className="flex min-w-0 flex-col gap-1">
                {members.map((unit, index) => {
                    const done = unit.status === 'closed';
                    const claimed = unit.todos.filter((todo) => todo.done).length;
                    const focused = unit.id === focusedId;
                    return (
                        <li key={unit.id} className="flex min-w-0 items-center gap-2 text-xs">
                            <span
                                className={`flex size-4 shrink-0 items-center justify-center rounded-full border text-xs leading-none tabular-nums ${
                                    done
                                        ? 'border-foreground/20 bg-foreground/10 text-foreground/70'
                                        : 'border-border text-muted-foreground'
                                }`}
                            >
                                {done ? '✓' : index + 1}
                            </span>
                            <span
                                className={`min-w-0 flex-1 truncate ${
                                    done ? 'text-muted-foreground line-through' : 'text-foreground/90'
                                }`}
                                title={unit.requirement}
                            >
                                {unit.requirement}
                            </span>
                            <span className="shrink-0 font-mono text-muted-foreground">{`#${String(unit.number)}`}</span>
                            {/* 每条自己的 todo（bot 勾的）：没勾完的用弱底，勾完只留数字 */}
                            {unit.todos.length > 0 && (
                                <span
                                    title={`这条的 todo：做完 ${String(claimed)} / 共 ${String(unit.todos.length)} 件（bot 勾）`}
                                    className={`shrink-0 rounded-sm px-1 tabular-nums ${
                                        claimed === unit.todos.length
                                            ? 'font-medium text-foreground/70'
                                            : 'bg-foreground/10 font-medium text-foreground/80'
                                    }`}
                                >
                                    {`${String(claimed)}/${String(unit.todos.length)}`}
                                </span>
                            )}
                            {unit.owner !== '' && (
                                <span
                                    title={`在实现：${unit.owner}`}
                                    className="max-w-24 shrink-0 truncate rounded-sm bg-foreground/10 px-1 text-foreground/70"
                                >
                                    {unit.owner}
                                </span>
                            )}
                            <NoteMarks unit={unit} />
                            {focused && <span className="shrink-0 text-muted-foreground">现在</span>}
                            {unit.status === 'open' && (
                                <Button
                                    variant="ghost"
                                    size="icon-2xs"
                                    onClick={() => onKick(unit.id)}
                                    title="从这批移走（那条回待选池，不算取消）"
                                    className="shrink-0 text-muted-foreground"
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
    );
}
