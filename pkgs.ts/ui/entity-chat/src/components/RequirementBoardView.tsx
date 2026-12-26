// RequirementBoardView —— 任务页「目标」视图：**以批次为中心**的账本页（2026-12-16，u18）。
//
// 用户裁（2026-12-16）：
//   · 「把 todo 验收等信息折叠起来，人只看批次，由 bot 对需求标注完成，人去点『验收』，
//      当需求全部打勾，人可以去验收，人不关注步骤」
//   · 「账本界面以批次为中心、减少信息增加层次」「『统一的勾』改叫『待办』」
//   · 「『工作17』改为未完成批次数」「『验收』与当前批次用更强层次的设计 token 强调」
//   · 「提醒 / 提示补横幅式表达」
//
// 所以这一页只回答两个问题：**哪些批还没收**、**这批做完没有**。
// 批次里的 plan / todos / git 全部收进「内部记录」折叠区（默认收起）。
//
// 为什么仍然只读：writer 只有 agent 的 `requirement_*` / `batch` 工具；
// 人只做两个动作 —— 点「验收」整批收口、提修改要求。修改要求永远挂在批次上。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`requirements.text`），核对上下文预算时离不开它。
import * as React from 'react';

import { Button, TooltipProvider } from '@diy-agent/ui-shadcn';

import type { RequirementItem, RequirementStorageView } from '@diy-agent/chat-transport-rpc';
import { BatchCard } from './BatchPanel';
import { CodePane } from './CodePane';
import { humanizeTimestamps } from '../lib/yaml';
import { type Chat } from '../model';
import { useRequirementsSource } from '../requirementsSource';
import { Markdown } from './Markdown';
import { requirementStatusMeta } from './requirementStatus';
import { onLocateBatch, onLocateRequirement } from '../requirementLocate';
import { useRequirementBoard } from '../useRequirementBoard';
import { useRequirementText } from '../useRequirementText';
import { useRequirementBatches } from '../useRequirementBatches';
import { useLedgerChange } from '../useLedgerChange';
import { diy2 } from '../store';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

/** 折叠区标题行（「历史批次 N」「未入批需求 N」共用）：对齐与留白只在这一处定义 */
function FoldHeader({
    open,
    onToggle,
    title,
    meta,
}: {
    open: boolean;
    onToggle: () => void;
    title: string;
    /** 右侧的补充（「最近 批 4」） */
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

/** 没进任何批的遗留需求（正常不会有：迁移 119/120 把未入批需求全归进「待处理」/「已完成未分批次」批） */
function OrphanRow({ requirement }: { requirement: RequirementItem }): React.JSX.Element {
    const meta = requirementStatusMeta(requirement.status, false);
    return (
        <div
            data-requirement-id={requirement.id}
            className="flex min-w-0 items-start gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
        >
            {requirement.number > 0 && (
                <span className="shrink-0 font-mono text-muted-foreground">{`#R${String(requirement.number)}`}</span>
            )}
            <div className="min-w-0 flex-1 overflow-hidden">
                <Markdown text={requirement.requirement} />
            </div>
            <span className="shrink-0 text-muted-foreground">{meta.label}</span>
        </div>
    );
}

export function RequirementBoardView({
    chat,
    stageFilter,
}: {
    chat: Chat;
    /** 批 24：只显示当前阶段 === 这个值的在办批（顶部阶段条点击筛选；null / 缺省 = 不筛） */
    stageFilter?: string | null;
}): React.JSX.Element {
    // 源码开关在区域标题栏（`RequirementSourceToggle`），两边共用这一份状态（requirementsSource.ts）
    const [source] = useRequirementsSource();
    // 需求全文展开态（点需求行切换；折叠态 line-clamp-2）
    const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(new Set());
    const toggleExpanded = (id: string): void =>
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    // 需求编辑态（悬浮铅笔 / 双击需求行发起）：同一时刻只编一条；现场编辑，不再展开详情区
    const [editingRequirement, setEditingRequirement] = React.useState<string | null>(null);
    const editRequirement = (id: string): void => setEditingRequirement(id);
    // 2026-12-16 u24：产物 view 已整个去掉（人也不看、存量 4787 条太多）——
    // 这一页不再拉产物清单。
    const {
        board,
        error,
        advanceBatch,
        skipBatch,
        assessBatch,
        assessAllBatches,
        acceptBatch,
        rejectBatch,
        closeBatch,
        restoreBatch,
        annotate,
        resolveNote,
        removeNote,
        saveBatch,
        saveRequirement,
        removeRequirement,
    } = useRequirementBoard(chat.id);
    const { batches, reload: reloadBatches } = useRequirementBatches(chat.id);
    /**
     * 写操作之后立刻把批次也重拉一次（u36，2026-12-20）：以前验收/取消/修改要求完只 load() 了 board，
     * 卡片读的 batches 要等 5 秒轮询（后台还会被节流）才变 —— 点了验收半天没反应。
     */
    const withReload = <T,>(action: Promise<T>): Promise<T> => {
        void action.then(
            () => reloadBatches(),
            () => reloadBatches(),
        );
        return action;
    };
    // 源码只在切过去时才拉（常量开关：不轮询浪费 RPC）
    const { view: textView, error: textError } = useRequirementText(chat.id, source);
    // 「源码」面板分三段：存储（库里几行原样）/ 任务（work_tasks 那一行）/ 上下文（注入 system 的 YAML）
    const [sourceTab, setSourceTab] = React.useState<'storage' | 'task' | 'context'>('storage');
    const [storage, setStorage] = React.useState<RequirementStorageView | null>(null);
    const [storageError, setStorageError] = React.useState<string | null>(null);
    const [storageRev, setStorageRev] = React.useState(0);
    const storageEnabled = source && sourceTab !== 'context';
    React.useEffect(() => {
        if (!storageEnabled) return;
        let alive = true;
        void diy2.requirements
            .storage(chat.id)
            .then((body) => {
                if (!alive) return;
                setStorage(body);
                setStorageError(null);
            })
            .catch((cause: unknown) => {
                if (alive) setStorageError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [chat.id, storageEnabled, storageRev]);
    // 2026-12-20（u39）：账本变更走房间事件订阅（原来 5 秒轮询）
    useLedgerChange(chat.id, () => setStorageRev((n) => n + 1), storageEnabled);
    // 正文里的 `#41` 点一下就定位到这里（不改状态，只把 UI 指到那条）
    React.useEffect(() => {
        return onLocateRequirement((requirementId) => {
            const card = document.querySelector<HTMLElement>(`[data-requirement-id="${CSS.escape(requirementId)}"]`);
            if (card === null) return;
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            card.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => card.classList.remove('ring-2', 'ring-amber-400'), 1600);
        });
    }, []);
    // `#B2` 批号 chip 点一下 → 左栏那张批卡片滚到可见并闪边
    React.useEffect(() => {
        return onLocateBatch((batchId) => {
            const card = document.querySelector<HTMLElement>(`[data-batch-id="${CSS.escape(batchId)}"]`);
            if (card === null) return;
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            card.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => card.classList.remove('ring-2', 'ring-amber-400'), 1600);
        });
    }, []);
    // hook 必须在早退之前（Chat 不是 task 时也会走到这里，条件调用会破 hooks 顺序）
    const [historyOpen, setHistoryOpen] = React.useState(false);
    const [orphansOpen, setOrphansOpen] = React.useState(false);

    if (chat.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const requirements = board?.rows ?? [];
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    // 2026-12-20：状态按内容派生 —— 未关闭的批按「最近活动」（updatedAt）倒序排
    //（卡片上直接写最后更新相对时间；2026-12-21 去掉「最近在做」焦点标签）；
    // 待验收 / 进行中可多条并行；已收的按收批时间倒序、折叠在底部历史。
    const openBatches = batches
        .filter((batch) => batch.status !== 'closed')
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id, undefined, { numeric: true }));
    const visibleOpenBatches =
        stageFilter === undefined || stageFilter === null
            ? openBatches
            : openBatches.filter((batch) => (batch.flowView?.current ?? null) === stageFilter);
    // 待评估的批（换流 / 改模板 / 启用工作后）：支持一键全部从第一步开始重设
    const assessBatches = openBatches.filter((batch) => batch.flowView?.assess === true);
    const closedBatches = batches
        .filter((batch) => batch.status === 'closed')
        .slice()
        .sort((a, b) => (b.closedAt ?? b.createdAt) - (a.closedAt ?? a.createdAt));
    // 没有任何批引用的 open 需求（迁移兜底）：不该有，但别把它们藏没
    const claimed = new Set(batches.flatMap((batch) => batch.requirements));
    const orphans = requirements.filter(
        (requirement) => requirement.status !== 'closed' && !claimed.has(requirement.id),
    );

    return (
        <TooltipProvider>
            <div className="flex h-full min-w-0 flex-col">
                {/* 2026-12-16 用户：顶部「任务名 / 未完成批次 N」去掉；源码开关已移去区域标题栏 */}
                {source ? (
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 p-2 text-xs">
                        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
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
                                    onClick={() => setSourceTab('task')}
                                    aria-current={sourceTab === 'task' ? 'true' : undefined}
                                    className={`rounded-sm px-1.5 py-0.5 ${
                                        sourceTab === 'task' ? 'bg-foreground/10 text-foreground' : 'hover:bg-muted'
                                    }`}
                                >
                                    任务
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
                                <span>库里 work_requirements / work_batches 原样（不补缺省、不做投影）</span>
                            ) : sourceTab === 'task' ? (
                                <span>work_tasks 那一行（任务数据的原始行）</span>
                            ) : (
                                <span>注入 system 的 vars.batches / requirements 原文</span>
                            )}
                            {sourceTab === 'context' && textView !== null && (
                                <span>
                                    {textView.chars} 字 · ≈{tokens} tok
                                </span>
                            )}
                            {(sourceTab === 'context' ? textError : storageError) !== null && (
                                <span className="text-destructive">
                                    {sourceTab === 'context' ? textError : storageError}
                                </span>
                            )}
                        </div>
                        {sourceTab === 'storage' ? (
                            storage === null ? (
                                <div className="text-muted-foreground">读取中…</div>
                            ) : (
                                // 2026-12-16 用户：存储 / 上下文原文都给「编辑器质感」（行号 + 缩进导轨 + 折叠），
                                // 与 TraceLedger 同一套 CodePane，不再裸 <pre>
                                <CodePane
                                    text={JSON.stringify(
                                        // 时间字段展示成本地可读时间（2026-12-21 用户：不要裸数字）
                                        humanizeTimestamps({
                                            work_batches: storage.batches,
                                            work_requirements: storage.requirements,
                                        }),
                                        null,
                                        2,
                                    )}
                                    empty="库里没有这两张表的行。"
                                    height="min-h-0 flex-1"
                                />
                            )
                        ) : sourceTab === 'task' ? (
                            storage === null ? (
                                <div className="text-muted-foreground">读取中…</div>
                            ) : (
                                <CodePane
                                    text={
                                        storage.task === undefined || storage.task === null
                                            ? ''
                                            : JSON.stringify(humanizeTimestamps(storage.task), null, 2)
                                    }
                                    empty="还没有任务行。"
                                    height="min-h-0 flex-1"
                                />
                            )
                        ) : textView === null ? (
                            <div className="text-muted-foreground">读取中…</div>
                        ) : (
                            <CodePane
                                text={textView.text}
                                empty="还没有工作：这一节不注入（整段缺席，不是空节）。"
                                height="min-h-0 flex-1"
                            />
                        )}
                    </div>
                ) : loading ? (
                    <div className="p-3 text-xs text-muted-foreground">读取中…</div>
                ) : batches.length === 0 && orphans.length === 0 && requirements.length === 0 ? (
                    <div className="flex flex-col gap-2 p-3 text-xs text-muted-foreground">
                        <div className="font-medium text-foreground">还没有工作</div>
                        <p className="leading-relaxed">
                            跟 agent 说一句「这件事要解决成什么样」，批次会长在这里：一批一张卡； 需求打勾由 AI
                            完成，全部打勾后你点一下「验收」（人只写修改要求和验收）。
                        </p>
                    </div>
                ) : (
                    <div className="min-h-0 flex-1 overflow-auto bg-muted p-1.5">
                        {assessBatches.length > 0 && (
                            <div
                                className="mb-2 flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-xs"
                                data-flow-assess-bar=""
                            >
                                <span className="min-w-0 text-muted-foreground">
                                    待评估 {String(assessBatches.length)} 批（
                                    {assessBatches.map((batch) => `#B${batch.id}`).join('、')}）
                                </span>
                                <Button
                                    size="xs"
                                    variant="outline"
                                    data-agent-id="flow.assess.all"
                                    onClick={() => void withReload(assessAllBatches())}
                                >
                                    全部从第一步开始
                                </Button>
                            </div>
                        )}
                        {/* 未关闭的批（按最近活动倒序）；验收/修改要求都在各自的批次卡上（不再另画横幅） */}
                        <div className="flex flex-col gap-2">
                            {visibleOpenBatches.map((batch) => (
                                <BatchCard
                                    key={batch.id}
                                    owner={chat.id}
                                    batch={batch}
                                    requirements={requirements}
                                    expanded={expanded}
                                    onToggleRequirement={toggleExpanded}
                                    editingRequirement={editingRequirement}
                                    onEditRequirement={editRequirement}
                                    onEndEdit={() => setEditingRequirement(null)}
                                    onSaveRequirement={saveRequirement}
                                    onRemoveRequirement={removeRequirement}
                                    onAccept={() => void withReload(acceptBatch(batch.id))}
                                    onReject={(to, reason) => withReload(rejectBatch(batch.id, to, reason))}
                                    onAdvance={() => withReload(advanceBatch(batch.id))}
                                    onSkip={() => withReload(skipBatch(batch.id))}
                                    onAssess={(to) => withReload(assessBatch(batch.id, to))}
                                    onClose={() => void withReload(closeBatch(batch.id))}
                                    onRestore={() => void withReload(restoreBatch(batch.id))}
                                    onAnnotate={(text) => withReload(annotate(batch.id, text))}
                                    onResolveNote={(noteId) => withReload(resolveNote(batch.id, noteId))}
                                    onRemoveNote={(noteId) => withReload(removeNote(batch.id, noteId))}
                                    onSaveGit={(git) => withReload(saveBatch({ batch: batch.id, git }))}
                                />
                            ))}
                        </div>

                        {orphans.length > 0 && (
                            <div className="mt-2 flex flex-col gap-1.5">
                                <FoldHeader
                                    open={orphansOpen}
                                    onToggle={() => setOrphansOpen((prev) => !prev)}
                                    title={`未入批需求 ${String(orphans.length)}`}
                                />
                                {orphansOpen && (
                                    <div className="flex flex-col gap-1.5">
                                        {orphans.map((requirement) => (
                                            <OrphanRow key={requirement.id} requirement={requirement} />
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 历史批次（已收 / 已取消）：视图最下面、默认收起；
                            2026-12-16 用户：历史批与非历史批**同构**（同一张 BatchCard，只是无验收、多一颗「恢复」） */}
                        {closedBatches.length > 0 && (
                            // 2026-12-22（u10 用户）：历史批次区用下沉底色 + 边框圈起来，与上面活动批次隔开。
                            <div className="mt-3 flex flex-col gap-1.5 rounded-lg border border-border bg-muted/40 p-2">
                                <FoldHeader
                                    open={historyOpen}
                                    onToggle={() => setHistoryOpen((prev) => !prev)}
                                    title={`历史批次 ${String(closedBatches.length)}`}
                                    meta={`最近 #B${closedBatches[0]?.id ?? ''}`}
                                />
                                {historyOpen && (
                                    <div className="flex flex-col gap-2">
                                        {closedBatches.map((item) => (
                                            <BatchCard
                                                key={item.id}
                                                owner={chat.id}
                                                batch={item}
                                                requirements={requirements}
                                                expanded={expanded}
                                                onToggleRequirement={toggleExpanded}
                                                editingRequirement={editingRequirement}
                                                onEditRequirement={editRequirement}
                                                onEndEdit={() => setEditingRequirement(null)}
                                                onSaveRequirement={saveRequirement}
                                                onRemoveRequirement={removeRequirement}
                                                onAccept={() => void withReload(acceptBatch(item.id))}
                                                onReject={(to, reason) => withReload(rejectBatch(item.id, to, reason))}
                                                onAdvance={() => withReload(advanceBatch(item.id))}
                                                onSkip={() => withReload(skipBatch(item.id))}
                                                onAssess={(to) => withReload(assessBatch(item.id, to))}
                                                onClose={() => void withReload(closeBatch(item.id))}
                                                onRestore={() => void withReload(restoreBatch(item.id))}
                                                onAnnotate={(text) => withReload(annotate(item.id, text))}
                                                onResolveNote={(noteId) => withReload(resolveNote(item.id, noteId))}
                                                onRemoveNote={(noteId) => withReload(removeNote(item.id, noteId))}
                                                onSaveGit={(git) => withReload(saveBatch({ batch: item.id, git }))}
                                            />
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {error !== null && <div className="px-3 py-1 text-xs text-destructive">{error}</div>}
            </div>
        </TooltipProvider>
    );
}
