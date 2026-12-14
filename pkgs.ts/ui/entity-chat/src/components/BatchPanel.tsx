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
    /** 点需求：展开那条需求并滚过去 */
    onOpenUnit: (id: string) => void;
    /** 人写一条批注：**对整批**（2026-12-13 用户裁：意见只挂在批次上，单条没有批注入口） */
    onAnnotate: (text: string) => Promise<boolean>;
    /** 人收掉一条批注（复查通过） */
    onResolveNote: (noteId: string) => Promise<boolean>;
    /** 人改 git 现场（worktree / 分支 / PR）：这是批次级的落点，改完走 `units.batch.save` */
    onSaveGit: (git: { worktree: string; branch: string; pr: string }) => Promise<boolean>;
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

function statsOf(members: readonly UnitItem[]): { total: number; closed: number } {
    return {
        total: members.length,
        closed: members.filter((unit) => unit.status === 'closed').length,
    };
}

/** 批级字段：**名字一行、值一行**（名字不再和值抢同一行的宽度），值两行折叠、点开看全 */
function BatchFields({
    batch,
    onSaveGit,
}: {
    batch: UnitBatchView;
    onSaveGit: (git: { worktree: string; branch: string; pr: string }) => Promise<boolean>;
}): React.JSX.Element {
    const git = [batch.git.worktree, batch.git.branch === '' ? '' : `分支 ${batch.git.branch}`, batch.git.pr].filter(
        (part) => part !== '',
    );
    // git 现场是人手填的那一格（2026-12-13，u7）：bot 写 worktree/branch/pr 时没人核对，改起来只能找它
    const [gitOpen, setGitOpen] = React.useState(false);
    const [gitDraft, setGitDraft] = React.useState(batch.git);
    const [gitBusy, setGitBusy] = React.useState(false);
    const gitDirty =
        gitDraft.worktree !== batch.git.worktree ||
        gitDraft.branch !== batch.git.branch ||
        gitDraft.pr !== batch.git.pr;
    const saveGit = (): void => {
        if (gitBusy) return;
        setGitBusy(true);
        void onSaveGit(gitDraft).then((ok) => {
            setGitBusy(false);
            if (ok) setGitOpen(false);
        });
    };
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
            <div className="flex flex-col gap-0.5">
                <span className="flex items-center gap-1 text-muted-foreground">
                    现场
                    <button
                        type="button"
                        onClick={() => {
                            setGitDraft(batch.git);
                            setGitOpen((prev) => !prev);
                        }}
                        aria-expanded={gitOpen}
                        aria-label="编辑现场（worktree / 分支 / PR）"
                        title={gitOpen ? '不改了' : '改现场（worktree / 分支 / PR）—— 这是人核对的那一格'}
                        className="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                        <Pencil className="size-3" aria-hidden />
                    </button>
                </span>
                {gitOpen ? (
                    <div className="flex flex-col gap-1">
                        {(
                            [
                                ['worktree', 'worktree 路径'],
                                ['branch', '分支'],
                                ['pr', 'PR（#123）'],
                            ] as const
                        ).map(([key, label]) => (
                            <input
                                key={key}
                                value={gitDraft[key]}
                                onChange={(event) => setGitDraft((prev) => ({ ...prev, [key]: event.target.value }))}
                                placeholder={label}
                                aria-label={label}
                                className="min-w-0 rounded border border-border bg-background px-1.5 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-foreground/30 focus-visible:outline-none"
                            />
                        ))}
                        <span className="flex items-center gap-1">
                            <Button
                                variant="outline"
                                size="xs"
                                onClick={saveGit}
                                disabled={gitBusy || !gitDirty}
                                title={gitDirty ? '保存到批次' : '没改东西'}
                            >
                                保存
                            </Button>
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                    setGitDraft(batch.git);
                                    setGitOpen(false);
                                }}
                                className="text-muted-foreground"
                            >
                                不改了
                            </Button>
                        </span>
                    </div>
                ) : (
                    <span className="flex min-w-0 items-center gap-1 text-foreground/90">
                        <GitBranch className="size-3 shrink-0 text-muted-foreground" />
                        <span className="truncate">{git.length === 0 ? '没填' : git.join(' · ')}</span>
                    </span>
                )}
            </div>
        </div>
    );
}

/**
 * 批次上的「人的意见」（2026-12-13 用户裁：批注只在这里写、永远对整批）。
 *
 * 三态一条批注，写手各不相同：人写 → 待改（bot 的活）；bot 盖章 → 待复查（人的活）；
 * 人点「收掉」→ done。没收掉的会挡住收批（服务端也挡）。
 */
function BatchNotes({
    notes,
    onAnnotate,
    onResolveNote,
}: {
    notes: NonNullable<UnitBatchView['notes']>;
    onAnnotate: (text: string) => Promise<boolean>;
    onResolveNote: (noteId: string) => Promise<boolean>;
}): React.JSX.Element {
    const [draft, setDraft] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const pending = notes.filter((note) => note.state !== 'done');
    const submit = (): void => {
        const text = draft.trim();
        if (text === '' || busy) return;
        setBusy(true);
        void onAnnotate(text).then((ok) => {
            setBusy(false);
            if (ok) setDraft('');
        });
    };
    return (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2 text-xs">
            <span className="text-muted-foreground">
                {'我的意见'}
                {pending.length > 0 && <span className="ml-1 text-foreground/80">{`${String(pending.length)} 条没收`}</span>}
            </span>
            {pending.map((note) => (
                <div key={note.id} className="flex min-w-0 items-start gap-1.5 rounded border border-border px-1.5 py-1">
                    <Pencil
                        className={`mt-0.5 size-3 shrink-0 ${note.state === 'todo' ? 'text-amber-500' : 'text-sky-500'}`}
                        aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                        <div className="whitespace-pre-wrap break-words text-foreground/90">{note.text}</div>
                        {note.reply !== '' && (
                            <div className="mt-0.5 whitespace-pre-wrap break-words text-muted-foreground">
                                {`bot：${note.reply}`}
                            </div>
                        )}
                    </div>
                    {note.state === 'check' ? (
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={() => void onResolveNote(note.id)}
                            title="复查通过：收掉这条意见"
                            className="shrink-0 text-muted-foreground"
                        >
                            收掉
                        </Button>
                    ) : (
                        <span className="shrink-0 text-muted-foreground">等 bot 改</span>
                    )}
                </div>
            ))}
            <div className="flex items-start gap-1.5">
                <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        // Enter 提交、Shift+Enter 换行：这是一句话的意见，不是写文档
                        if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            submit();
                        }
                    }}
                    rows={2}
                    placeholder="这一批哪里不行？一句话（bot 下一轮看得到；Enter 提交，Shift+Enter 换行）"
                    className="min-h-8 min-w-0 flex-1 resize-y rounded border border-border bg-background px-1.5 py-1 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-foreground/30 focus-visible:outline-none"
                />
                <Button variant="outline" size="xs" onClick={submit} disabled={busy || draft.trim() === ''}>
                    退回
                </Button>
            </div>
        </div>
    );
}

/** 收批时间：`12-13 17:20`（老数据没有 closedAt 时给空串，不编时间） */
function fmtClosedAt(at: number | null): string {
    if (at === null || at === 0) return '';
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 一批**已经过去**的样子（2026-12-13，u13）：批号 / 收批时间 / 成员 / 当时人的意见与 bot 的答复。
 *
 * 为什么要它：批次卡只画 active 那一条，一收就消失 —— 人回头看「上一批做了啥、当时提了什么」
 * 就只剩「源码·存储」里的 JSON。这里按批次号列出来，数据来自 `units.batch.list`。
 */
export function ClosedBatchPanel({
    batch,
    units,
}: {
    batch: UnitBatchView;
    units: readonly UnitItem[];
}): React.JSX.Element {
    const members = membersOf(batch, units);
    const stats = statsOf(members);
    const notes = batch.notes ?? [];
    const at = fmtClosedAt(batch.closedAt);
    return (
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-card px-1.5 py-1.5 text-xs">
            <div className="flex min-w-0 items-center gap-2">
                <Package className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden />
                <span className="shrink-0 font-medium text-foreground/80">{`批 ${batch.id}`}</span>
                <span className="shrink-0 text-muted-foreground">{`已完成 ${String(stats.closed)} / ${String(stats.total)}`}</span>
                {at !== '' && <span className="shrink-0 text-muted-foreground">{`收于 ${at}`}</span>}
                {batch.title !== '' && <span className="min-w-0 truncate text-muted-foreground/80">{batch.title}</span>}
            </div>
            {members.length > 0 && (
                <div className="flex min-w-0 flex-col gap-0.5">
                    {members.map((unit) => (
                        <span key={unit.id} className="min-w-0 truncate text-foreground/70">
                            {`${unit.number > 0 ? `#${String(unit.number)} ` : ''}${unit.requirement.split('\n')[0] ?? ''}`}
                        </span>
                    ))}
                </div>
            )}
            {notes.length > 0 && (
                <div className="flex flex-col gap-0.5 border-t border-border pt-1">
                    <span className="text-muted-foreground">{`人的意见 ${String(notes.length)} 条`}</span>
                    {notes.map((note) => (
                        <div key={note.id} className="flex min-w-0 flex-col">
                            <span className={`min-w-0 break-words ${note.state === 'done' ? 'text-muted-foreground' : 'text-foreground/80'}`}>
                                {`· ${note.text}`}
                            </span>
                            {note.reply !== '' && (
                                <span className="min-w-0 break-words pl-2 text-muted-foreground">{`bot：${note.reply}`}</span>
                            )}
                        </div>
                    ))}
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
    onOpenUnit,
    onAnnotate,
    onResolveNote,
    onSaveGit,
}: BatchPanelProps): React.JSX.Element {
    const [yamlOpen, setYamlOpen] = React.useState(false);
    const members = membersOf(batch, units);
    const stats = statsOf(members);
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    // 收批两把闸：todo 全勾完（不替 bot 勾，那是「谁干的活」的证据）+ 人的批注全收掉（服务端也挡）
    const notes = batch.notes ?? [];
    const notesPending = notes.filter((note) => note.state !== 'done').length;
    const todosDoneAll = batch.todos.every((todo) => todo.done);
    const canAccept = todosDoneAll && notesPending === 0;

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
                                            {todosDoneAll
                                                ? `批注 ${String(notesPending)} 条没收`
                                                : `todo ${String(todosDone)}/${String(batch.todos.length)}`}
                                        </span>
                                    }
                                />
                                <TooltipContent>
                                    {todosDoneAll
                                        ? '还有批注没收掉 —— 按意见改完、你复查点「收掉」才收批'
                                        : 'bot 的 todo 还没勾完 —— 勾完才能收批（不替它勾）'}
                                </TooltipContent>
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
                            notes: notes,
                            created_at: batch.createdAt,
                            closed_at: batch.closedAt,
                        })}
                    </pre>
                )}

                {/* 步骤条：编号圆圈 + 需求（左对齐、两行折叠、可点开）+ 批注图标 + 移出 */}
                <ol className="m-0 flex min-w-0 list-none flex-col gap-1.5 p-0">
                    {members.map((unit) => {
                        const done = unit.status === 'closed';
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
                                {/* 需求号（`#4`）：2026-12-12 为了「是否完成」的图标把它摘掉过，
                                    但人对照聊天里的 `#N`、账本上下文里的 `(u4)` 时还是要这个号 —— 加回来（2026-12-13） */}
                                {unit.number > 0 && (
                                    <span className="mt-0.5 shrink-0 font-mono text-muted-foreground">
                                        {`#${String(unit.number)}`}
                                    </span>
                                )}
                                <div className="min-w-0 flex-1">
                                    <Clampable
                                        text={unit.requirement}
                                        className={`text-sm ${done ? 'text-muted-foreground line-through' : 'text-foreground/90'}`}
                                    />
                                </div>
                                {focused && <span className="mt-0.5 shrink-0 text-muted-foreground">现在</span>}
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

                <BatchNotes notes={notes} onAnnotate={onAnnotate} onResolveNote={onResolveNote} />

                <BatchFields batch={batch} onSaveGit={onSaveGit} />
            </section>
        </TooltipProvider>
    );
}
