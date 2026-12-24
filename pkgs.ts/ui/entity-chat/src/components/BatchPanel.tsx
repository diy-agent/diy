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
//   · 一张批次卡 = 标题行（批号 / 状态 / 进度） + 需求行（打勾与否） + 修改要求 + 可折叠的「内部记录」；
//   · plan / todos / git 全收在「内部记录」里（默认折叠）；2026-12-22 删了记事本（memo）
//   · 人的动作只有两个：**验收**（整批）与**提修改要求**（不满意时写一条要求更改）。
import * as React from 'react';

import { useEnterSubmit } from '@diy-agent/agent-ui';
import {
    Button,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Textarea,
} from '@diy-agent/ui-shadcn';
import { gatePendingSteps, rejectTargets } from '@diy-agent/protocol';
import { CheckCircle2, ChevronRight, Circle, GitBranch, Package, Pencil, Trash2, Undo2 } from 'lucide-react';

import type { RequirementBatchView, RequirementItem } from '@diy-agent/chat-transport-rpc';

import { Markdown } from './Markdown';
import { formatActivityAgo, formatAtAbsolute } from '../model';

function membersOf(batch: RequirementBatchView, requirements: readonly RequirementItem[]): RequirementItem[] {
    return batch.requirements
        .map((id) => requirements.find((requirement) => requirement.id === id))
        .filter((requirement): requirement is RequirementItem => requirement !== undefined);
}

function statsOf(members: readonly RequirementItem[]): { total: number; checked: number; closed: number } {
    return {
        total: members.length,
        // done + closed 都算「打勾了」（closed 是人验收收口后的终态）
        checked: members.filter((requirement) => requirement.status === 'done' || requirement.status === 'closed')
            .length,
        closed: members.filter((requirement) => requirement.status === 'closed').length,
    };
}

export type GitSite = { worktree: string; branch: string; pr: string };

const cloneGitSites = (sites: readonly GitSite[]): GitSite[] => sites.map((site) => ({ ...site }));

function gitSiteLabel(site: GitSite): string {
    const parts = [site.worktree, site.branch === '' ? '' : `分支 ${site.branch}`, site.pr].filter(
        (part) => part !== '',
    );
    return parts.length === 0 ? '没填' : parts.join(' · ');
}

/** 待办 / 做法 / 现场 —— 全收在「内部记录」里（2026-12-22 删了记事本 memo） */
function InternalRecords({
    batch,
    onSaveGit,
}: {
    batch: RequirementBatchView;
    onSaveGit: (git: GitSite[]) => Promise<boolean>;
}): React.JSX.Element {
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    const [gitOpen, setGitOpen] = React.useState(false);
    const [gitDraft, setGitDraft] = React.useState<GitSite[]>(() => cloneGitSites(batch.git));
    const [gitBusy, setGitBusy] = React.useState(false);
    const gitDirty = JSON.stringify(gitDraft) !== JSON.stringify(batch.git);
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
            <div className="flex flex-col gap-1">
                <span className="flex items-center gap-1 text-muted-foreground">
                    现场
                    {batch.git.length > 1 && <span>{`${String(batch.git.length)} 个`}</span>}
                    <button
                        type="button"
                        onClick={() => {
                            setGitDraft(cloneGitSites(batch.git));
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
                    <div className="flex flex-col gap-1.5">
                        {gitDraft.map((site, index) => (
                            <div
                                key={index}
                                className="flex flex-col gap-1 rounded-md border border-border/60 p-1.5"
                            >
                                <span className="flex items-center justify-between text-muted-foreground">
                                    <span>{`现场 ${String(index + 1)}`}</span>
                                    <button
                                        type="button"
                                        onClick={() => setGitDraft((prev) => prev.filter((_, at) => at !== index))}
                                        aria-label={`删掉现场 ${String(index + 1)}`}
                                        title="删掉这个现场"
                                        className="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                        <Trash2 className="size-3" aria-hidden />
                                    </button>
                                </span>
                                {(
                                    [
                                        ['worktree', 'worktree 路径'],
                                        ['branch', '分支'],
                                        ['pr', 'PR（#123）'],
                                    ] as const
                                ).map(([key, label]) => (
                                    <input
                                        key={key}
                                        value={site[key]}
                                        onChange={(event) =>
                                            setGitDraft((prev) =>
                                                prev.map((item, at) =>
                                                    at === index ? { ...item, [key]: event.target.value } : item,
                                                ),
                                            )
                                        }
                                        placeholder={label}
                                        aria-label={`现场 ${String(index + 1)} ${label}`}
                                        className="min-w-0 rounded-md border border-input bg-background px-1.5 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-foreground/30 focus-visible:outline-none"
                                    />
                                ))}
                            </div>
                        ))}
                        <span className="flex items-center gap-1">
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() =>
                                    setGitDraft((prev) => [...prev, { worktree: '', branch: '', pr: '' }])
                                }
                                className="text-muted-foreground"
                            >
                                加一个现场
                            </Button>
                        </span>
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
                                    setGitDraft(cloneGitSites(batch.git));
                                    setGitOpen(false);
                                }}
                                className="text-muted-foreground"
                            >
                                不改了
                            </Button>
                        </span>
                    </div>
                ) : batch.git.length === 0 ? (
                    <span className="text-foreground/90">没填</span>
                ) : (
                    <span className="flex min-w-0 flex-col gap-0.5 text-foreground/90">
                        {batch.git.map((site, index) => (
                            <span key={index} className="flex min-w-0 items-center gap-1">
                                <GitBranch className="size-3 shrink-0 text-muted-foreground" />
                                <span className="truncate">{gitSiteLabel(site)}</span>
                            </span>
                        ))}
                    </span>
                )}
            </div>
        </div>
    );
}

/**
 * 批次上的「人的修改要求」（2026-12-13 用户裁：只在这里写、永远对整批）。
 *
 * 三态一条修改要求：人写 → 待改（bot 的活）；bot 盖章 → 待复查（人的活）；人点「收掉」→ done。
 * 没收掉的会挡住验收（服务端也挡）。
 */
function BatchNotes({
    notes,
    onAnnotate,
    onResolveNote,
    onRemoveNote,
}: {
    notes: NonNullable<RequirementBatchView['notes']>;
    onAnnotate: (text: string) => Promise<boolean>;
    onResolveNote: (noteId: string) => Promise<boolean>;
    onRemoveNote: (noteId: string) => Promise<boolean>;
}): React.JSX.Element {
    // 2026-12-16 用户修改要求：输入框默认不显示 —— 只列已有修改要求；点「提修改要求」再开输入
    const [draftOpen, setDraftOpen] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [busy, setBusy] = React.useState(false);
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
    // Enter 提交、Shift+Enter 换行；IME 组合态（中文选词回车）不提交
    const enterSubmit = useEnterSubmit({ onSubmit: submit, multiline: true });
    return (
        <section className="flex flex-col gap-1.5 border-t border-border pt-2 text-xs">
            <div className="flex items-center gap-2">
                {/* 2026-12-21 用户：空态提示与「提修改要求」同一行（之前分两行） */}
                {notes.length === 0 && !draftOpen && (
                    <span className="text-muted-foreground/70">还没有修改要求</span>
                )}
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setDraftOpen((prev) => !prev)}
                    aria-expanded={draftOpen}
                    title={draftOpen ? '收起' : '写一条修改要求（对整批）'}
                    className="ml-auto shrink-0 text-muted-foreground"
                >
                    {draftOpen ? '收起' : '提修改要求'}
                </Button>
            </div>
            {/* 2026-12-16 用户修改要求：修改要求就是需求的补充形式 —— 不包框，图标/勾选状态与需求行一致，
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
                            // 2026-12-21 用户：主行动档（一级，实心 primary）—— 它是这一行的唯一动作，
                            // 也是解除验收阻塞的那一步；不要叠 text-muted-foreground（那会把字压灰）
                            <Button
                                variant="default"
                                size="xs"
                                onClick={() => void onResolveNote(note.id)}
                                title="复查通过：收掉这条修改要求"
                                className="shrink-0"
                            >
                                收掉
                            </Button>
                        )}
                        {/* 2026-12-20 用户：自己提的修改要求作废了（写错 / 不需要）就删掉，不再挡验收 */}
                        {!done && (
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => void onRemoveNote(note.id)}
                                aria-label="删除修改要求"
                                title="删除这条修改要求（作废；删掉后不再挡验收）"
                                className="shrink-0 px-1 text-muted-foreground"
                            >
                                <Trash2 className="size-3.5" aria-hidden />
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
                        {...enterSubmit}
                        rows={2}
                        placeholder="这一批哪里不行？一句话（bot 下一轮看得到；Enter 提交，Shift+Enter 换行）"
                        className="min-h-8 min-w-0 flex-1 resize-y text-xs"
                    />
                    <Button variant="outline" size="xs" onClick={submit} disabled={busy || draft.trim() === ''}>
                        提修改要求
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

/**
 * 需求的**现场编辑**（2026-12-16 用户：「需求编辑上级后应该现场编辑，不要多处一个框，
 * 就像任务标题编辑一样只有一个文本，点编辑只有一个框」）——
 * 点悬浮铅笔 / 双击需求：那一行文本直接换成唯一一个输入框，不再另开详情区里的第二个框。
 */
function NeedEditor({
    initial,
    onSave,
    onCancel,
}: {
    initial: string;
    onSave: (text: string) => Promise<boolean>;
    onCancel: () => void;
}): React.JSX.Element {
    const [draft, setDraft] = React.useState(initial);
    const [saving, setSaving] = React.useState(false);
    const save = (): void => {
        const text = draft.trim();
        if (text === '' || saving) return;
        setSaving(true);
        void onSave(text).then((ok) => {
            if (!ok) setSaving(false);
        });
    };
    // Esc 取消 / Cmd(Ctrl)+Enter 保存；IME 组合态不触发
    const enterSubmit = useEnterSubmit({ onSubmit: save, onCancel, modifierOnly: true });
    return (
        <div className="flex min-w-0 flex-1 items-start gap-1">
            <textarea
                autoFocus
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                {...enterSubmit}
                rows={2}
                className="min-h-12 min-w-0 flex-1 resize-y rounded-md border border-input bg-background px-1.5 py-1 text-xs leading-relaxed text-foreground outline-none focus-visible:border-ring"
            />
            <span className="flex shrink-0 flex-col gap-1">
                <Button variant="outline" size="xs" onClick={save} disabled={saving || draft.trim() === ''}>
                    保存
                </Button>
                <Button variant="ghost" size="xs" onClick={onCancel} className="text-muted-foreground">
                    不改了
                </Button>
            </span>
        </div>
    );
}

/** 派生状态的文案（2026-12-20：状态按内容派生，不再有 prep / active 手工二态） */
const STATUS_LABEL: Record<RequirementBatchView['status'], string> = {
    not_started: '未开始',
    in_progress: '进行中',
    awaiting_accept: '待验收',
    closed: '已收',
};

export interface BatchCardProps {
    batch: RequirementBatchView;
    requirements: readonly RequirementItem[];
    /** 展开的需求（点需求行展开全文；折叠态 line-clamp-2） */
    expanded: ReadonlySet<string>;
    onToggleRequirement: (id: string) => void;
    /** 当前正在编辑的需求 id（悬浮铅笔 / 双击发起，现场编辑） */
    editingRequirement: string | null;
    onEditRequirement: (id: string) => void;
    onEndEdit: () => void;
    onSaveRequirement: (requirementId: string, text: string) => Promise<boolean>;
    /** 人删掉一条需求（真删，并从所在批移走） */
    onRemoveRequirement: (requirementId: string) => Promise<boolean>;
    /** 人验收整批（需求全打勾才可以点） */
    onAccept: () => void;
    /** 打回整批（批 22 / u68）：flow 打回到 `to` 步骤（级联清勾 + 留打回记录） */
    onReject: (to: string, reason: string) => Promise<boolean>;
    /** 批次类型下拉的选项（flows 配置里的 types；批 22 / u73） */
    typeOptions: ReadonlyArray<{ id: string; name: string }>;
    /** 换批次类型（走 batches.upsert type；换后 flow 模板跟着变） */
    onChangeType: (type: string) => Promise<boolean>;
    /** 取消这批（未关闭的批都能取消；成员不动） */
    onClose: () => void;
    /** 恢复取消的批（重新打开） */
    onRestore: () => void;
    /** 写一条修改要求（对整批） */
    onAnnotate: (text: string) => Promise<boolean>;
    /** 收掉一条修改要求（复查通过） */
    onResolveNote: (noteId: string) => Promise<boolean>;
    /** 删掉一条修改要求（作废；删掉后不再挡验收） */
    onRemoveNote: (noteId: string) => Promise<boolean>;
    /** 人改 git 现场列表（每项 worktree / 分支 / PR，可多条） */
    onSaveGit: (git: GitSite[]) => Promise<boolean>;
}

/**
 * 一张批次卡（准备 / 进行中）。
 *
 * 层次：画布 `background` + 列表底 `muted` → 卡片 `card` + 描边。
 * 「待验收」的批用更强的描边与底（`border-foreground/25`）强调（它等人点验收）；其他是普通描边。
 * 「验收」按钮是这一批唯一一顆需要被看见的动作 —— 用 outline + 更重的层级（`border-foreground/30 bg-foreground/10`），
 * **不上任何颜色**（DESIGN §1.5：列表里不许填色）。
 */
export function BatchCard({
    batch,
    requirements,
    expanded,
    onToggleRequirement,
    editingRequirement,
    onEditRequirement,
    onEndEdit,
    onSaveRequirement,
    onRemoveRequirement,
    onAccept,
    onReject,
    typeOptions,
    onChangeType,
    onClose,
    onRestore,
    onAnnotate,
    onResolveNote,
    onRemoveNote,
    onSaveGit,
}: BatchCardProps): React.JSX.Element {
    const members = membersOf(batch, requirements);
    const stats = statsOf(members);
    const notes = batch.notes ?? [];
    const notesPending = notes.filter((note) => note.state !== 'done').length;
    const allChecked = stats.total > 0 && stats.checked === stats.total;
    const isClosed = batch.status === 'closed';
    // flow 闸门（批 22）：有 flow 且还有要补的步骤不能验收（无 flow / 旧批不挡）
    // 批 22 / u85：不适用（skipped）不算；末步留给「人点验收」自动补勾（gatePendingSteps 同一份判据）
    const flowView = batch.flowView ?? null;
    const flowPending = flowView === null ? [] : gatePendingSteps(flowView);
    const isFlowOpen = flowPending.length > 0;
    // 待验收最需要人看见 → 强调；进行中次之；未开始 / 已收弱化
    const emphasized = batch.status === 'awaiting_accept';
    const active = batch.status === 'in_progress' || emphasized;
    // 未关闭的批都能验收（需求全 done + 修改要求收掉 + flow 步骤全 done）；closed 不显示验收
    const canAccept = !isClosed && allChecked && notesPending === 0 && !isFlowOpen;
    const closedAt = fmtClosedAt(batch.closedAt);
    // 最后更新相对时间（2026-12-21 用户：1m / 1d 那种，与任务列表同一个格式器）
    const updatedAgo = formatActivityAgo(batch.updatedAt, Date.now());
    const [recordsOpen, setRecordsOpen] = React.useState(false);
    const todosDone = batch.todos.filter((todo) => todo.done).length;
    // flow 步骤行默认收起（批 22 / u85）：9 步胶囊在窄中栏折 5~6 行、把卡撑太高 —— 只留一行汇总，点开看各步
    const [flowOpen, setFlowOpen] = React.useState(false);
    // 打回到某个阶段（批 22 / u68）：点「打回」才开表单（选目标阶段 + 一句话原因）
    const [rejectOpen, setRejectOpen] = React.useState(false);
    const [rejectTo, setRejectTo] = React.useState<string | null>(null);
    const [rejectReason, setRejectReason] = React.useState('');
    const [rejectBusy, setRejectBusy] = React.useState(false);
    const flowSteps = flowView?.flow != null ? flowView.steps : [];
    // 批 22 / u72：打回只能往回 —— 可选的只有当前步之前的阶段（flow 全 done = 全部；第一步未推进 = 没有）
    const rejectChoices = flowView === null ? [] : rejectTargets(flowView);
    const stepTitle = (id: string): string => flowSteps.find((step) => step.id === id)?.title ?? id;
    const toggleReject = (): void => {
        if (rejectOpen) {
            setRejectOpen(false);
            return;
        }
        setRejectTo(rejectChoices[0]?.id ?? null);
        setRejectReason('');
        setRejectOpen(true);
    };
    // 批 22 / u73·u80：类型下拉的选项（无类型旧批 = null 值 + placeholder「未设类型」；
    // 当前类型不在 types 里也补一项，不把显示弄丢）
    const typeValue = batch.type ?? null;
    const typeItems: Array<{ value: string; label: string }> = [
        ...typeOptions.map((type) => ({ value: type.id, label: type.name })),
        ...(batch.type != null && !typeOptions.some((type) => type.id === batch.type)
            ? [{ value: batch.type, label: flowView?.type?.name ?? batch.type }]
            : []),
    ];
    const submitReject = (): void => {
        if (rejectTo === null || rejectBusy) return;
        setRejectBusy(true);
        void onReject(rejectTo, rejectReason.trim()).then((ok) => {
            setRejectBusy(false);
            if (ok) {
                setRejectOpen(false);
                setRejectTo(null);
                setRejectReason('');
            }
        });
    };

    return (
        <section
            data-batch-id={batch.id}
            data-batch-status={batch.status}
            className={`flex min-w-0 flex-col gap-2 rounded-lg border bg-card px-2 py-2 ${
                emphasized ? 'border-foreground/25 shadow-sm' : 'border-border'
            }`}
        >
            {/* 标题行：批号 + 状态 + （历史）收于时间 + 动作；历史批用同一张卡（2026-12-16 用户：同构） */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <Package
                    className={`size-3.5 shrink-0 ${active ? 'text-foreground/80' : 'text-muted-foreground'}`}
                    aria-hidden
                />
                <span
                    className={`shrink-0 font-medium ${active ? 'text-sm text-foreground' : 'text-sm text-foreground/80'}`}
                >
                    {`#B${batch.id}`}
                </span>
                <span
                    className={`shrink-0 rounded-sm px-1.5 py-0.5 ${
                        active ? 'bg-foreground/10 text-foreground' : 'bg-muted text-muted-foreground'
                    }`}
                >
                    {STATUS_LABEL[batch.status]}
                </span>
                {typeItems.length > 0 && !isClosed ? (
                    <Select
                        items={typeItems}
                        value={typeValue}
                        onValueChange={(next) => {
                            const picked = next == null ? '' : String(next);
                            if (picked === '' || picked === (batch.type ?? '')) return;
                            void onChangeType(picked);
                        }}
                    >
                        <SelectTrigger
                            size="sm"
                            aria-label="批次类型"
                            className="h-6 w-auto min-w-0 shrink-0 gap-0.5 rounded-sm border-border px-1.5 py-0 text-xs text-muted-foreground"
                        >
                            <SelectValue placeholder="未设类型" />
                        </SelectTrigger>
                        <SelectContent>
                            {typeItems.map((item) => (
                                <SelectItem key={item.value} value={item.value}>
                                    {item.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                ) : (
                    flowView?.type != null && (
                        <span
                            className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-muted-foreground"
                            title={`批次类型：${flowView.type.name}`}
                        >
                            {flowView.type.name}
                        </span>
                    )
                )}
                {updatedAgo !== undefined && (
                    <span
                        className="shrink-0 text-muted-foreground"
                        title={`最后更新 ${formatAtAbsolute(batch.updatedAt) ?? ''}`}
                    >
                        {updatedAgo}
                    </span>
                )}
                {isClosed && closedAt !== '' && (
                    <span className="shrink-0 text-muted-foreground">{`收于 ${closedAt}`}</span>
                )}
                <span className="ml-auto flex shrink-0 items-center gap-1">
                    {!isClosed && rejectChoices.length > 0 && (
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={toggleReject}
                            aria-expanded={rejectOpen}
                            title="打回到某个阶段（只清 flow 勾，不改需求状态；批状态回到进行中）"
                            className="shrink-0 text-muted-foreground"
                        >
                            打回
                        </Button>
                    )}
                    {!isClosed && (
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
                                      : notesPending !== 0
                                        ? '还不能验收：有未处理的修改要求'
                                        : `flow 还没走完：${flowPending.map((step) => step.title).join('、')}`
                            }
                            className={`shrink-0 ${
                                canAccept
                                    ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
                                    : 'text-muted-foreground'
                            }`}
                        >
                            验收
                        </Button>
                    )}
                    {isClosed ? (
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={onRestore}
                            title="恢复这批（重新打开；成员原样还在）"
                            className="shrink-0 text-muted-foreground"
                        >
                            恢复
                        </Button>
                    ) : (
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={onClose}
                            title="取消这批（成员留在批上，可恢复）"
                            className="shrink-0 text-muted-foreground"
                        >
                            取消
                        </Button>
                    )}
                </span>
            </div>

            {/* 2026-12-16 用户修改要求：批次标题放单独一行、在需求上面 */}
            {batch.title !== '' && (
                <div
                    className={`min-w-0 break-words text-xs ${active ? 'text-foreground/80' : 'text-muted-foreground'}`}
                >
                    {batch.title}
                </div>
            )}

            {/* flow 汇总行 + 可展开步骤行（批 22 / u85）：默认收起只留 flow N/M · 当前 X（9 步胶囊不再把卡撑高），
                点「步骤」展开看各步状态 / hint；无 flow 的批 / 普通聊天不画 */}
            {flowView?.flow != null && flowView.steps.length > 0 && (
                <div className="flex min-w-0 flex-col gap-1 text-xs" data-flow-row={flowView.flow.id}>
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => setFlowOpen((open) => !open)}
                            aria-expanded={flowOpen}
                            title={flowOpen ? '收起 flow 步骤' : '展开 flow 步骤（每步状态 / hint）'}
                            className="shrink-0 text-muted-foreground"
                        >
                            {flowOpen ? '收起步骤' : '步骤'}
                        </Button>
                        <span className="shrink-0 text-muted-foreground">
                            {`flow ${String(flowView.doneCount)}/${String(flowView.total)}`}
                            {flowView.current === null
                                ? ' · 全部完成'
                                : ` · 当前 ${flowView.steps.find((step) => step.id === flowView.current)?.title ?? flowView.current}`}
                        </span>
                    </div>
                    {flowOpen && (
                        <div className="flex min-w-0 flex-wrap items-center gap-1">
                            {flowView.steps.map((step) => (
                                <span
                                    key={step.id}
                                    title={
                                        step.skipped === true
                                            ? `${step.title}：不适用（已跳过）${step.at === null ? '' : `（${formatAtAbsolute(step.at) ?? ''}）`}`
                                            : step.done
                                              ? `${step.title}：已完成${step.at === null ? '' : `（${formatAtAbsolute(step.at) ?? ''}）`}`
                                              : `${step.title}：未完成${step.hint === undefined ? '' : `——${step.hint}`}`
                                    }
                                    className={`inline-flex shrink-0 items-center gap-0.5 rounded-sm border px-1.5 py-0.5 ${
                                        step.done
                                            ? 'border-border bg-muted text-foreground/70'
                                            : step.skipped === true
                                              ? 'border-border bg-muted text-muted-foreground'
                                              : step.id === flowView.current
                                                ? 'border-foreground/25 text-foreground'
                                                : 'border-border text-muted-foreground'
                                    }`}
                                >
                                    {step.done ? '✓' : step.skipped === true ? '–' : '○'} {step.title}
                                </span>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* 最近一次打回记录（批 22 / u68）：从哪步回到哪步 / 什么时候 / 谁 / 为什么 */}
            {flowView?.reject !== undefined && (
                <div
                    className="flex min-w-0 items-start gap-1 text-xs text-muted-foreground"
                    data-flow-reject={flowView.reject.to}
                >
                    <Undo2 className="mt-0.5 size-3 shrink-0" aria-hidden />
                    <span className="min-w-0 break-words">
                        {[
                            `上次打回（${flowView.reject.by === 'bot' ? 'bot' : '人'}）：${
                                flowView.reject.from === null ? '已完成' : stepTitle(flowView.reject.from)
                            } → ${stepTitle(flowView.reject.to)}`,
                            flowView.reject.at === 0 ? '' : (formatAtAbsolute(flowView.reject.at) ?? ''),
                            flowView.reject.reason ?? '',
                        ]
                            .filter((part) => part !== '')
                            .join(' · ')}
                    </span>
                </div>
            )}

            {/* 打回表单（批 22 / u70）：选目标阶段 + 一句话原因 → 走 batches.reject（与 bot 同一原子操作） */}
            {rejectOpen && !isClosed && rejectChoices.length > 0 && (
                <div
                    className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-muted/50 p-1.5 text-xs"
                    data-reject-form=""
                >
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="text-muted-foreground">打回到</span>
                        {rejectChoices.map((step) => (
                            <Button
                                key={step.id}
                                variant={rejectTo === step.id ? 'default' : 'outline'}
                                size="xs"
                                onClick={() => setRejectTo(step.id)}
                                title={step.hint ?? step.title}
                                aria-pressed={rejectTo === step.id}
                                className="shrink-0"
                            >
                                {step.title}
                            </Button>
                        ))}
                    </div>
                    <div className="flex items-start gap-1.5">
                        <Textarea
                            value={rejectReason}
                            onChange={(event) => setRejectReason(event.target.value)}
                            rows={2}
                            placeholder="为什么打回（可选，一句话）"
                            className="min-h-8 min-w-0 flex-1 resize-y text-xs"
                        />
                        <span className="flex shrink-0 flex-col gap-1">
                            <Button
                                variant="outline"
                                size="xs"
                                onClick={submitReject}
                                disabled={rejectBusy || rejectTo === null}
                                title="确认打回：目标阶段及之后的勾全部清掉，留一条打回记录"
                            >
                                确认打回
                            </Button>
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setRejectOpen(false)}
                                className="text-muted-foreground"
                            >
                                不改了
                            </Button>
                        </span>
                    </div>
                </div>
            )}

            {/* 需求行：人只看「这条打勾了没有」；编辑 = 现场把这一行文本换成唯一一个框 */}
            {members.length > 0 ? (
                <ol className="m-0 flex min-w-0 list-none flex-col p-0">
                    {members.map((requirement) => {
                        const done = requirement.status === 'done' || requirement.status === 'closed';
                        const closed = requirement.status === 'closed';
                        const editing = editingRequirement === requirement.id;
                        const open = expanded.has(requirement.id);
                        return (
                            <li key={requirement.id} data-requirement-id={requirement.id} className="min-w-0">
                                {editing ? (
                                    <div className="flex min-w-0 items-start gap-1.5 px-1 py-1 text-xs">
                                        <NeedEditor
                                            initial={requirement.requirement}
                                            onSave={(text) =>
                                                onSaveRequirement(requirement.id, text).then((ok) => {
                                                    if (ok) onEndEdit();
                                                    return ok;
                                                })
                                            }
                                            onCancel={onEndEdit}
                                        />
                                    </div>
                                ) : (
                                    <div
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => onToggleRequirement(requirement.id)}
                                        onKeyDown={(event) => {
                                            if (event.key === 'Enter' || event.key === ' ') {
                                                event.preventDefault();
                                                onToggleRequirement(requirement.id);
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
                                        {requirement.number > 0 && (
                                            <span className="mt-0.5 shrink-0 font-mono text-muted-foreground">
                                                {`#R${String(requirement.number)}`}
                                            </span>
                                        )}
                                        <div
                                            onDoubleClick={(event) => {
                                                event.preventDefault();
                                                event.stopPropagation();
                                                onEditRequirement(requirement.id);
                                            }}
                                            title="双击编辑需求"
                                            className={`min-w-0 flex-1 [&_p]:m-0 ${
                                                closed
                                                    ? 'text-muted-foreground'
                                                    : done
                                                      ? 'text-foreground/80'
                                                      : 'text-foreground/90'
                                            } ${open ? '' : 'line-clamp-2'}`}
                                        >
                                            <Markdown text={requirement.requirement} />
                                        </div>
                                        {/* 编辑按钮悬浮出现（不占一行）；双击需求正文也能编辑 */}
                                        <button
                                            type="button"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                onEditRequirement(requirement.id);
                                            }}
                                            title="编辑需求"
                                            aria-label="编辑需求"
                                            className="mt-0.5 shrink-0 rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-muted hover:text-foreground"
                                        >
                                            <Pencil className="size-3" aria-hidden />
                                        </button>
                                        {/* 删除需求：真删 + 从所在批移走（误记 / 不做了 / 重复） */}
                                        <button
                                            type="button"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                void onRemoveRequirement(requirement.id);
                                            }}
                                            title="删除这条需求（真删，并从批里移走）"
                                            aria-label="删除需求"
                                            className="mt-0.5 shrink-0 rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-muted hover:text-foreground"
                                        >
                                            <Trash2 className="size-3" aria-hidden />
                                        </button>
                                        <ChevronRight
                                            aria-hidden
                                            className={`mt-0.5 size-3.5 shrink-0 text-muted-foreground/60 transition-transform ${
                                                open ? 'rotate-90' : ''
                                            }`}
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

            {/* 人的修改要求（独立区域）：默认只列已有修改要求，点「提修改要求」才开输入框 */}
            <BatchNotes
                notes={notes}
                onAnnotate={onAnnotate}
                onResolveNote={onResolveNote}
                onRemoveNote={onRemoveNote}
            />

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
