// BatchPanel.tsx —— 批次中心卡片（2026-12-16 u18：以批次为中心、减少信息、增加层次）。
//
// 用户原话（2026-12-16）：
//   「我们应该把 todo 验收等信息折叠起来，人只看批次，由 bot 对需求标注完成，人去点『验收』，
//    当需求全部打勾，人可以去验收，人不关注步骤」
//   「账本界面以批次为中心、减少信息增加层次；步骤 / todo / plan / 验收等内部记录折叠起来，
//    人只看批次与需求是否完成；『统一的勾』改叫『待办』；『工作17』改为未完成批次数；
//    『验收』与当前批次用更强层次的设计 token 强调（不新增颜色，只用设计层级）」
//
// 所以这一版：
//   · 一张批次卡 = 标题行（批号 / 状态 / 进度） + 需求行（打勾与否） + 意见 + 可折叠的「内部记录」；
//   · plan / todos / accept / invariant / memo / git 全收在「内部记录」里（默认折叠）；
//   · 人的动作只有两个：**验收**（整批）与**给意见**（不满意时写一条批注）。
import * as React from 'react';

import {
    Button,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Textarea,
} from '@diy-agent/ui-shadcn';
import { CheckCircle2, ChevronRight, Circle, GitBranch, Package, Pencil } from 'lucide-react';

import type { UnitBatchView, UnitItem } from '@diy-agent/chat-transport-rpc';

import { Markdown } from './Markdown';
import { UnitNeedDetail } from './UnitNeedDetail';

function membersOf(batch: UnitBatchView, units: readonly UnitItem[]): UnitItem[] {
    return batch.requirements
        .map((id) => units.find((unit) => unit.id === id))
        .filter((unit): unit is UnitItem => unit !== undefined);
}

function statsOf(members: readonly UnitItem[]): { total: number; checked: number; closed: number } {
    return {
        total: members.length,
        // done + closed 都算「打勾了」（closed 是人验收收口后的终态）
        checked: members.filter((unit) => unit.status === 'done' || unit.status === 'closed').length,
        closed: members.filter((unit) => unit.status === 'closed').length,
    };
}

/** 待办 / 做法 / 验收 / 不变量 / 记事本 / 现场 —— 全收在「内部记录」里 */
function InternalRecords({
    batch,
    onSaveGit,
}: {
    batch: UnitBatchView;
    onSaveGit: (git: { worktree: string; branch: string; pr: string }) => Promise<boolean>;
}): React.JSX.Element {
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    const git = [batch.git.worktree, batch.git.branch === '' ? '' : `分支 ${batch.git.branch}`, batch.git.pr].filter(
        (part) => part !== '',
    );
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
                <div className="whitespace-pre-wrap break-words text-foreground/90">{text}</div>
            </div>
        );
    return (
        <div className="flex flex-col gap-2 text-xs">
            {batch.todos.length > 0 && (
                <div className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">{`待办 ${String(todosDone)} / ${String(batch.todos.length)}`}</span>
                    <span className="flex flex-col gap-0.5">
                        {batch.todos.map((todo) => (
                            <span key={todo.id} className={todo.done ? 'text-foreground/90' : 'text-muted-foreground'}>
                                {`${todo.done ? '✓' : '○'} ${todo.text}`}
                            </span>
                        ))}
                    </span>
                </div>
            )}
            {block('做法', batch.plan)}
            {block('验收场景', batch.accept)}
            {block('不变量', batch.invariant)}
            {block('记事本', batch.memo)}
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
                        title={gitOpen ? '不改了' : '改现场（worktree / 分支 / PR）'}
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
                                className="min-w-0 rounded-md border border-input bg-background px-1.5 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-foreground/30 focus-visible:outline-none"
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
 * 三态一条批注：人写 → 待改（bot 的活）；bot 盖章 → 待复查（人的活）；人点「收掉」→ done。
 * 没收掉的会挡住验收（服务端也挡）。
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
    // 2026-12-16 用户批注：输入框默认不显示 —— 只列已有意见；点「提意见」再开输入
    const [draftOpen, setDraftOpen] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const pending = notes.filter((note) => note.state !== 'done');
    const submit = (): void => {
        const text = draft.trim();
        if (text === '' || busy) return;
        setBusy(true);
        void onAnnotate(text).then((ok) => {
            setBusy(false);
            if (ok) {
                setDraft('');
                setDraftOpen(false);
            }
        });
    };
    return (
        <section className="flex flex-col gap-1.5 border-t border-border pt-2 text-xs">
            <div className="flex items-center gap-2">
                <span className="text-muted-foreground">
                    {'我的意见'}
                    {pending.length > 0 && <span className="ml-1 text-foreground/80">{`${String(pending.length)} 条没收`}</span>}
                </span>
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setDraftOpen((prev) => !prev)}
                    aria-expanded={draftOpen}
                    title={draftOpen ? '收起' : '写一条意见（对整批）'}
                    className="ml-auto shrink-0 text-muted-foreground"
                >
                    {draftOpen ? '收起' : '提意见'}
                </Button>
            </div>
            {notes.length === 0 && !draftOpen && (
                <span className="text-muted-foreground/70">还没有意见</span>
            )}
            {/* 2026-12-16 用户批注：意见就是需求的补充形式 —— 不包框，图标/勾选状态与需求行一致，
                去掉「已收」「等 bot 改」文字（只有待复查那条还留一颗「收掉」动作） */}
            {notes.map((note) => {
                const done = note.state === 'done';
                return (
                    <div key={note.id} className="flex min-w-0 items-start gap-1.5 px-1 py-0.5">
                        <span
                            className="mt-0.5 shrink-0"
                            title={done ? '已收掉' : '还没收掉'}
                            aria-label={done ? '已收掉' : '还没收掉'}
                        >
                            {done ? (
                                <CheckCircle2 className="size-3.5 text-foreground/70" aria-hidden />
                            ) : (
                                <Circle className="size-3.5 text-muted-foreground/40" aria-hidden />
                            )}
                        </span>
                        <div className="min-w-0 flex-1">
                            <div
                                className={`whitespace-pre-wrap break-words text-xs ${
                                    done ? 'text-muted-foreground' : 'text-foreground/90'
                                }`}
                            >
                                {note.text}
                            </div>
                            {note.reply !== '' && (
                                <div className="mt-0.5 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                                    {`bot：${note.reply}`}
                                </div>
                            )}
                        </div>
                        {note.state === 'check' && (
                            <Button
                                variant="outline"
                                size="xs"
                                onClick={() => void onResolveNote(note.id)}
                                title="复查通过：收掉这条意见"
                                className="shrink-0 text-muted-foreground"
                            >
                                收掉
                            </Button>
                        )}
                    </div>
                );
            })}
            {draftOpen && (
                <div className="flex items-start gap-1.5">
                    <Textarea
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
                        className="min-h-8 min-w-0 flex-1 resize-y text-xs"
                    />
                    <Button variant="outline" size="xs" onClick={submit} disabled={busy || draft.trim() === ''}>
                        提意见
                    </Button>
                </div>
            )}
        </section>
    );
}

/** 收批时间：`12-13 17:20`（老数据没有 closedAt 时给空串，不编时间） */
function fmtClosedAt(at: number | null): string {
    if (at === null || at === 0) return '';
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface BatchCardProps {
    chatId: string;
    batch: UnitBatchView;
    units: readonly UnitItem[];
    /** 展开的需求（点需求行展开详情，同一份展开态由列表持有） */
    expanded: ReadonlySet<string>;
    /** 当前正在编辑的需求 id（悬浮铅笔 / 双击发起） */
    editingUnit: string | null;
    onToggleUnit: (id: string) => void;
    onEditUnit: (id: string) => void;
    onEditingChange: (unitId: string, open: boolean) => void;
    /** 人验收整批（需求全打勾才可以点） */
    onAccept: () => void;
    /** 放弃这批（还 open 的需求挪进收件箱，不删） */
    onClose: () => void;
    /** 写一条批注（对整批） */
    onAnnotate: (text: string) => Promise<boolean>;
    /** 收掉一条批注（复查通过） */
    onResolveNote: (noteId: string) => Promise<boolean>;
    /** 人改 git 现场（worktree / 分支 / PR） */
    onSaveGit: (git: { worktree: string; branch: string; pr: string }) => Promise<boolean>;
}

/**
 * 一张批次卡（准备 / 进行中）。
 *
 * 层次：画布 `background` + 列表底 `muted` → 卡片 `card` + 描边。
 * 「当前批（active）」用更强的描边与底（`border-foreground/25`）强调；准备批是普通描边。
 * 「验收」按钮是这一批唯一一顆需要被看见的动作 —— 用 outline + 更重的层级（`border-foreground/30 bg-foreground/10`），
 * **不上任何颜色**（DESIGN §1.5：列表里不许填色）。
 */
export function BatchCard({
    chatId,
    batch,
    units,
    expanded,
    editingUnit,
    onToggleUnit,
    onEditUnit,
    onEditingChange,
    onAccept,
    onClose,
    onAnnotate,
    onResolveNote,
    onSaveGit,
}: BatchCardProps): React.JSX.Element {
    const members = membersOf(batch, units);
    const stats = statsOf(members);
    const notes = batch.notes ?? [];
    const notesPending = notes.filter((note) => note.state !== 'done').length;
    const allChecked = stats.total > 0 && stats.checked === stats.total;
    const active = batch.status === 'active';
    const canAccept = active && allChecked && notesPending === 0;
    const [recordsOpen, setRecordsOpen] = React.useState(false);
    const todosDone = batch.todos.filter((todo) => todo.done).length;

    return (
        <section
            data-batch-id={batch.id}
            className={`flex min-w-0 flex-col gap-2 rounded-lg border bg-card px-2 py-2 ${
                active ? 'border-foreground/25 shadow-sm' : 'border-border'
            }`}
        >
            {/* 标题行：批号 + 状态 + 进度 + 标题 */}
            <div className="flex min-w-0 items-center gap-2 text-xs">
                <Package className={`size-3.5 shrink-0 ${active ? 'text-foreground/80' : 'text-muted-foreground'}`} aria-hidden />
                <span className={`shrink-0 font-medium ${active ? 'text-sm text-foreground' : 'text-sm text-foreground/80'}`}>
                    {`批 ${batch.id}`}
                </span>
                <span
                    className={`shrink-0 rounded-sm px-1.5 py-0.5 ${
                        active ? 'bg-foreground/10 text-foreground' : 'bg-muted text-muted-foreground'
                    }`}
                >
                    {active ? '进行中' : '准备'}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                    {`已完成 ${String(stats.checked)} / ${String(stats.total)}`}
                </span>
                {active && (
                    <span className="ml-auto flex shrink-0 items-center gap-1">
                        {/* 2026-12-16 用户批注：验收按钮放上面（标题行），不再单独占一行 */}
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={onAccept}
                            disabled={!canAccept}
                            title={
                                canAccept
                                    ? '验收整批：需求全关闭、这批收口'
                                    : !allChecked
                                      ? `还差 ${String(stats.total - stats.checked)} 条需求没打勾（bot 标注完成）`
                                      : '还不能验收：有未处理的意见'
                            }
                            className={`shrink-0 ${
                                canAccept
                                    ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
                                    : 'text-muted-foreground'
                            }`}
                        >
                            验收
                        </Button>
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={onClose}
                            title="取消这批：还 open 的需求挪进准备批「收件箱」（不删）"
                            className="shrink-0 text-muted-foreground"
                        >
                            取消
                        </Button>
                    </span>
                )}
            </div>

            {/* 2026-12-16 用户批注：批次标题放单独一行、在需求上面 */}
            {batch.title !== '' && (
                <div className={`min-w-0 truncate text-xs ${active ? 'text-foreground/80' : 'text-muted-foreground'}`}>
                    {batch.title}
                </div>
            )}

            {/* 需求行：人只看「这条打勾了没有」；点一下展开详情（改需求正文等） */}
            {members.length > 0 ? (
                <ol className="m-0 flex min-w-0 list-none flex-col p-0">
                    {members.map((unit) => {
                        const done = unit.status === 'done' || unit.status === 'closed';
                        const closed = unit.status === 'closed';
                        const open = expanded.has(unit.id);
                        return (
                            <li key={unit.id} data-unit-id={unit.id} className="min-w-0">
                                <div
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => onToggleUnit(unit.id)}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            onToggleUnit(unit.id);
                                        }
                                    }}
                                    aria-expanded={open}
                                    className="group flex min-w-0 cursor-pointer items-start gap-1.5 rounded-md px-1 py-1 text-xs hover:bg-muted"
                                >
                                    <span
                                        className="mt-0.5 shrink-0"
                                        title={done ? (closed ? '已验收' : '已完成（bot 标注）') : '还没完成'}
                                        aria-label={done ? (closed ? '已验收' : '已完成') : '还没完成'}
                                    >
                                        {done ? (
                                            <CheckCircle2
                                                className={`size-3.5 ${closed ? 'text-muted-foreground/50' : 'text-foreground/70'}`}
                                                aria-hidden
                                            />
                                        ) : (
                                            <Circle className="size-3.5 text-muted-foreground/40" aria-hidden />
                                        )}
                                    </span>
                                    {unit.number > 0 && (
                                        <span className="mt-0.5 shrink-0 font-mono text-muted-foreground">
                                            {`#${String(unit.number)}`}
                                        </span>
                                    )}
                                    <div
                                        onDoubleClick={(event) => {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            onEditUnit(unit.id);
                                        }}
                                        title="双击编辑需求"
                                        className={`min-w-0 flex-1 [&_p]:m-0 ${
                                            closed ? 'text-muted-foreground' : done ? 'text-foreground/80' : 'text-foreground/90'
                                        } ${open ? '' : 'max-h-10 overflow-hidden'}`}
                                    >
                                        <Markdown text={unit.requirement} />
                                    </div>
                                    {/* 编辑按钮悬浮出现（不占一行）；双击需求正文也能编辑 */}
                                    <button
                                        type="button"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onEditUnit(unit.id);
                                        }}
                                        title="编辑需求"
                                        aria-label="编辑需求"
                                        className="mt-0.5 shrink-0 rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-muted hover:text-foreground"
                                    >
                                        <Pencil className="size-3" aria-hidden />
                                    </button>
                                    <ChevronRight
                                        aria-hidden
                                        className={`mt-0.5 size-3.5 shrink-0 text-muted-foreground/60 transition-transform ${
                                            open ? 'rotate-90' : ''
                                        }`}
                                    />
                                </div>
                                {open && (
                                    <div className="mb-1 ml-1 rounded-md border border-border bg-muted/40">
                                        <UnitNeedDetail
                                            chatId={chatId}
                                            unitId={unit.id}
                                            editing={editingUnit === unit.id}
                                            onEditingChange={(next) => onEditingChange(unit.id, next)}
                                        />
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ol>
            ) : (
                <div className="px-1 text-xs text-muted-foreground">这一批还没有需求。</div>
            )}

            {/* 人的意见（独立区域）：默认只列已有意见，点「提意见」才开输入框 */}
            <BatchNotes notes={notes} onAnnotate={onAnnotate} onResolveNote={onResolveNote} />

            {/* 内部记录：步骤 / 待办 / 做法 / 验收场景全折叠在这里（默认收起，放在卡片最下面） */}
            <div className="border-t border-border pt-2">
                <Collapsible open={recordsOpen} onOpenChange={setRecordsOpen}>
                    <CollapsibleTrigger
                        render={
                            <button
                                type="button"
                                className="flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left text-xs text-muted-foreground hover:bg-muted"
                            />
                        }
                    >
                        <ChevronRight
                            aria-hidden
                            className={`size-3 transition-transform ${recordsOpen ? 'rotate-90' : ''}`}
                        />
                        <span>内部记录</span>
                        <span className="truncate text-muted-foreground/70">
                            {[
                                batch.todos.length > 0 ? `待办 ${String(todosDone)}/${String(batch.todos.length)}` : '',
                                batch.plan.trim() === '' ? '' : '做法',
                                batch.accept.trim() === '' ? '' : '验收场景',
                                batch.memo.trim() === '' ? '' : '记事本',
                            ]
                                .filter((part) => part !== '')
                                .join(' · ')}
                        </span>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                        <div className="px-1 pt-2">
                            <InternalRecords batch={batch} onSaveGit={onSaveGit} />
                        </div>
                    </CollapsibleContent>
                </Collapsible>
            </div>
        </section>
    );
}

/**
 * 一批**已经过去**的样子（2026-12-13，u13）：批号 / 收批时间 / 成员 / 当时人的意见与 bot 的答复。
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
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-card px-2 py-1.5 text-xs">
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
                            <span
                                className={`min-w-0 break-words ${
                                    note.state === 'done' ? 'text-muted-foreground' : 'text-foreground/80'
                                }`}
                            >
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
