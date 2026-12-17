// UnitBoardView —— 任务页「目标」视图：**以批次为中心**的账本页（2026-12-16，u18）。
//
// 用户裁（2026-12-16）：
//   · 「把 todo 验收等信息折叠起来，人只看批次，由 bot 对需求标注完成，人去点『验收』，
//      当需求全部打勾，人可以去验收，人不关注步骤」
//   · 「账本界面以批次为中心、减少信息增加层次」「『统一的勾』改叫『待办』」
//   · 「『工作17』改为未完成批次数」「『验收』与当前批次用更强层次的设计 token 强调」
//   · 「提醒 / 提示补横幅式表达」
//
// 所以这一页只回答两个问题：**哪些批还没收**、**这批做完没有**。
// 批次里的 plan / todos / accept / invariant / git 全部收进「内部记录」折叠区（默认收起）。
//
// 为什么仍然只读：writer 只有 agent 的 `requirement_*` / `batch` 工具；
// 人只做两个动作 —— 点「验收」整批收口、写意见（批注）。意见永远挂在批次上。
//
// 为什么还留「源码」开关：这一页所有形态都从同一份数据算，但「模型到底读到了什么」只能看原文
// （`units.text`），核对上下文预算时离不开它。
import { CheckCircle2, Code2, ListTree, Package } from 'lucide-react';
import * as React from 'react';

import { Button, TooltipProvider } from '@diy-agent/ui-shadcn';

import type { UnitBatchView, UnitItem, UnitStorageView } from '@diy-agent/chat-transport-rpc';
import { BatchCard, ClosedBatchPanel } from './BatchPanel';
import { chatTitle, type Chat } from '../model';
import { Markdown } from './Markdown';
import { unitStatusMeta } from './unitStatus';
import { locateUnit, onLocateUnit } from '../unitLocate';
import { useUnitBoard } from '../useUnitBoard';
import { useUnitText } from '../useUnitText';
import { useUnitBatches } from '../useUnitBatches';
import { diy2 } from '../store';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

/** 这一批是不是「全部打勾了」（done/closed 都算勾上；人验收看的是这档） */
function allChecked(batch: UnitBatchView, units: readonly UnitItem[]): boolean {
    const members = batch.requirements
        .map((id) => units.find((unit) => unit.id === id))
        .filter((unit): unit is UnitItem => unit !== undefined);
    if (members.length === 0) return false;
    return members.every((unit) => unit.status === 'done' || unit.status === 'closed');
}

function pendingNotesOf(batch: UnitBatchView): number {
    return (batch.notes ?? []).filter((note) => note.state !== 'done').length;
}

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
            {meta !== undefined && meta !== '' && <span className="ml-1 truncate text-muted-foreground/70">{meta}</span>}
        </button>
    );
}

/**
 * 验收提示横幅（2026-12-16 u19：完成后用类似 ask 的提示选择形式）。
 *
 * 像 AskCard 一样就地渲染在正文里（不做浮层）：一批的需求全打勾了，就把它摆在一屏最上面，
 * 人看一眼点「验收」或写条意见退回。层级用设计 token（描边 + 底 + 字重），不上颜色。
 */
function AcceptBanner({
    batch,
    onAccept,
    onAnnotate,
}: {
    batch: UnitBatchView;
    onAccept: () => Promise<boolean>;
    onAnnotate: (text: string) => Promise<boolean>;
}): React.JSX.Element {
    const [draftOpen, setDraftOpen] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const submitNote = (): void => {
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
    const accept = (): void => {
        if (busy) return;
        setBusy(true);
        void onAccept().then(() => setBusy(false));
    };
    return (
        <section
            data-accept-banner={batch.id}
            className="mb-2 flex flex-col gap-1.5 rounded-lg border border-foreground/25 bg-card px-2.5 py-2 text-xs shadow-sm"
        >
            <div className="flex items-center gap-1.5">
                <Package className="size-3.5 shrink-0 text-foreground/80" aria-hidden />
                <span className="text-sm font-medium text-foreground">{`批 ${batch.id} 全部打勾了 —— 等你验收`}</span>
            </div>
            <div className="leading-relaxed text-muted-foreground">
                需求都勾上了（打勾 = bot 标注完成）。看一遍没问题就点「验收」；不满意写条意见退回。
            </div>
            {draftOpen ? (
                <div className="flex items-start gap-1.5">
                    <textarea
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.shiftKey) {
                                event.preventDefault();
                                submitNote();
                            }
                        }}
                        rows={2}
                        placeholder="这一批哪里不行？一句话（bot 下一轮看得到；Enter 提交，Shift+Enter 换行）"
                        className="min-h-8 min-w-0 flex-1 resize-y rounded-md border border-input bg-background px-1.5 py-1 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-foreground/30 focus-visible:outline-none"
                    />
                    <Button variant="outline" size="xs" onClick={submitNote} disabled={busy || draft.trim() === ''}>
                        给意见
                    </Button>
                </div>
            ) : (
                <div className="flex items-center justify-end gap-1.5">
                    <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setDraftOpen(true)}
                        className="text-muted-foreground"
                    >
                        给意见
                    </Button>
                    <Button
                        variant="outline"
                        size="xs"
                        onClick={accept}
                        disabled={busy}
                        className="border-foreground/30 bg-foreground/10 font-medium text-foreground"
                    >
                        验收
                    </Button>
                </div>
            )}
        </section>
    );
}

/** 没进任何批的遗留需求（正常不会有：迁移 117 把它们放进「迁移遗留」准备批） */
function OrphanRow({
    unit,
    expanded,
    onToggle,
}: {
    unit: UnitItem;
    expanded: boolean;
    onToggle: () => void;
}): React.JSX.Element {
    const meta = unitStatusMeta(unit.status);
    return (
        <div
            data-unit-id={unit.id}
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
            className="flex min-w-0 cursor-pointer items-start gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
        >
            {unit.number > 0 && <span className="shrink-0 font-mono text-muted-foreground">{`#${String(unit.number)}`}</span>}
            <div className="min-w-0 flex-1 overflow-hidden">
                <Markdown text={unit.requirement} />
            </div>
            <span className="shrink-0 text-muted-foreground">{meta.label}</span>
        </div>
    );
}

export function UnitBoardView({ chat }: { chat: Chat }): React.JSX.Element {
    const [source, setSource] = React.useState(false);
    // 展开的是**哪几条需求**（可以同时展开多条）
    const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(new Set());
    const toggleExpanded = (id: string): void =>
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    // 2026-12-16 u24：产物 view 已整个去掉（人也不看、存量 4787 条太多）——
    // 这一页不再拉产物清单。
    const { board, error, acceptBatch, closeBatch, annotate, resolveNote, saveBatch } = useUnitBoard(chat.id);
    const { batches } = useUnitBatches(chat.id);
    // 源码只在切过去时才拉：列表每 5 秒轮询一次已经够，没必要每次多打一个 RPC
    const { view: textView, error: textError } = useUnitText(chat.id, source);
    // 「源码」面板分两段：默认给库里那几行原样，切到「上下文」才看注入 system 的 units 节。
    const [sourceTab, setSourceTab] = React.useState<'storage' | 'context'>('storage');
    const [storage, setStorage] = React.useState<UnitStorageView | null>(null);
    const [storageError, setStorageError] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (!source || sourceTab !== 'storage') return;
        let alive = true;
        const load = (): void => {
            void diy2.units
                .storage(chat.id)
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
    }, [chat.id, source, sourceTab]);
    // 正文里的 `#41` 点一下就定位到这里（不改状态，只把 UI 指到那条）
    React.useEffect(() => {
        return onLocateUnit((unitId) => {
            const card = document.querySelector<HTMLElement>(`[data-unit-id="${CSS.escape(unitId)}"]`);
            if (card === null) return;
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            card.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => card.classList.remove('ring-2', 'ring-amber-400'), 1600);
        });
    }, []);

    if (chat.type !== 'task') {
        return <div className="p-3 text-xs text-muted-foreground">只有任务有内部拆分。</div>;
    }

    const loading = board === null;
    const units = board?.rows ?? [];
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);

    // 批次分三组：active 在最上（当前批）、准备批 prep 其次、已收的折叠在底部历史
    const activeBatches = batches.filter((batch) => batch.status === 'active');
    const prepBatches = batches.filter((batch) => batch.status === 'prep');
    const closedBatches = batches.filter((batch) => batch.status === 'closed').slice().reverse();
    const openBatchCount = activeBatches.length + prepBatches.length;
    const readyBatch = activeBatches.find(
        (batch) => allChecked(batch, units) && pendingNotesOf(batch) === 0 && batch.status === 'active',
    );
    // 没有任何批引用的 open 需求（迁移兜底）：不该有，但别把它们藏没
    const claimed = new Set(batches.flatMap((batch) => batch.requirements));
    const orphans = units.filter((unit) => unit.status !== 'closed' && !claimed.has(unit.id));
    const [historyOpen, setHistoryOpen] = React.useState(false);
    const [orphansOpen, setOrphansOpen] = React.useState(false);

    return (
        <TooltipProvider>
            <div className="flex h-full min-w-0 flex-col">
                {/* 标题栏：任务名 + 未完成批次数 + 源码开关 */}
                <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
                    <span className="min-w-0 truncate text-sm font-medium text-foreground">{chatTitle(chat)}</span>
                    {board !== null && (
                        <span className="flex shrink-0 items-center gap-1.5 text-xs">
                            <span className="rounded-sm bg-muted px-1.5 py-0.5 text-muted-foreground">
                                未完成批次 <span className="tabular-nums text-foreground">{openBatchCount}</span>
                            </span>
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={() => setSource((prev) => !prev)}
                        title={source ? '回到批次列表' : '看源码（模型读到的 YAML 原文）'}
                        aria-pressed={source}
                        className={`ml-auto flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                            source
                                ? 'border-foreground/25 bg-foreground/10 text-foreground'
                                : 'border-border text-muted-foreground hover:bg-muted'
                        }`}
                    >
                        {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
                    </button>
                </div>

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
                                <span>库里 work_units / work_batches 原样（不补缺省、不做投影）</span>
                            ) : (
                                <span>注入 system 的 vars.batches / units 原文</span>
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
                                <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed whitespace-pre text-foreground">
                                    {JSON.stringify({ task_batches: storage.batches, task_units: storage.units }, null, 2)}
                                </pre>
                            )
                        ) : textView === null ? (
                            <div className="text-muted-foreground">读取中…</div>
                        ) : textView.text === '' ? (
                            <div className="text-muted-foreground">还没有工作：这一节不注入（整段缺席，不是空节）。</div>
                        ) : (
                            <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed whitespace-pre text-foreground">
                                {textView.text}
                            </pre>
                        )}
                    </div>
                ) : loading ? (
                    <div className="p-3 text-xs text-muted-foreground">读取中…</div>
                ) : batches.length === 0 && orphans.length === 0 && units.length === 0 ? (
                    <div className="flex flex-col gap-2 p-3 text-xs text-muted-foreground">
                        <div className="font-medium text-foreground">还没有工作</div>
                        <p className="leading-relaxed">
                            跟 agent 说一句「这件事要解决成什么样」，批次会长在这里：一批一张卡，
                            打完勾点一下「验收」。
                        </p>
                    </div>
                ) : (
                    <div className="min-h-0 flex-1 overflow-auto bg-muted p-1.5">
                        {/* 验收提示横幅：当前批需求全打勾了 → 人只看这一条 */}
                        {readyBatch !== undefined && (
                            <AcceptBanner
                                batch={readyBatch}
                                onAccept={() => acceptBatch(readyBatch.id)}
                                onAnnotate={(text) => annotate(readyBatch.id, text)}
                            />
                        )}

                        {/* 当前批（active） → 准备批（prep） */}
                        <div className="flex flex-col gap-2">
                            {[...activeBatches, ...prepBatches].map((batch) => (
                                <BatchCard
                                    key={batch.id}
                                    chatId={chat.id}
                                    batch={batch}
                                    units={units}
                                    expanded={expanded}
                                    onToggleUnit={toggleExpanded}
                                    onAccept={() => void acceptBatch(batch.id)}
                                    onClose={() => void closeBatch(batch.id)}
                                    onAnnotate={(text) => annotate(batch.id, text)}
                                    onResolveNote={(noteId) => resolveNote(batch.id, noteId)}
                                    onSaveGit={(git) => saveBatch({ batch: batch.id, git })}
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
                                        {orphans.map((unit) => (
                                            <OrphanRow
                                                key={unit.id}
                                                unit={unit}
                                                expanded={expanded.has(unit.id)}
                                                onToggle={() => toggleExpanded(unit.id)}
                                            />
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 历史批次（已收的批）：视图最下面、默认收起 */}
                        {closedBatches.length > 0 && (
                            <div className="mt-2 flex flex-col gap-1.5">
                                <FoldHeader
                                    open={historyOpen}
                                    onToggle={() => setHistoryOpen((prev) => !prev)}
                                    title={`历史批次 ${String(closedBatches.length)}`}
                                    meta={`最近 批 ${closedBatches[0]?.id ?? ''}`}
                                />
                                {historyOpen && (
                                    <div className="flex flex-col gap-1.5">
                                        {closedBatches.map((item) => (
                                            <ClosedBatchPanel key={item.id} batch={item} units={units} />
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
