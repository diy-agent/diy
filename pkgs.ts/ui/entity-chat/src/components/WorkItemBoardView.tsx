// WorkItemBoardView —— 任务页「目标」视图：WorkItem 账本（2026-12-28 批退役后改 WorkItem 级）。
//
// 这一页回答两件事：**有哪些 WorkItem、各到什么状态**。
// 状态只有三档：open（未做）/ done（bot 标完成）/ closed（已验收）。
// 验收 / 打回是 **Work 级**（2026-12-28 u74，不是 WorkItem 级）；人可以改正文 / 删条目。
// 流内的工作流条（WorkflowBar）在 pages.tsx，这里不再挂批卡。
//
// 「源码」开关在区域标题栏（`WorkItemSourceToggle`），两边共用状态（workItemsSource.ts）。
import * as React from 'react';

import { Button, Textarea, TooltipProvider } from '@diy-agent/ui-shadcn';

import type { WorkItemPriority } from '@diy-agent/protocol';
import type { WorkItemItem, WorkItemStorageView } from '@diy-agent/chat-transport-rpc';
import { CodePane } from './CodePane';
import { PriorityBadge, PrioritySelect } from './WorkItemPriority';
import { humanizeTimestamps } from '../lib/yaml';
import { type Chat } from '../model';
import { useWorkItemsSource } from '../workItemsSource';
import { Markdown } from './Markdown';
import { workItemStatusMeta } from './workItemStatus';
import { onLocateWorkItem } from '../workItemLocate';
import { useWorkItemBoard } from '../useWorkItemBoard';
import { useWorkItemText } from '../useWorkItemText';
import { useLedgerChange } from '../useLedgerChange';
import { diy } from '../store';

/** 与服务端同一口径的粗略估算（中文 + 结构下约 0.78 tok / 字符，见 ContextPanel） */
const TOKENS_PER_CHAR = 0.78;

function WorkItemRow({
    workitem,
    editing,
    draft,
    busy,
    onEdit,
    onDraft,
    onCancelEdit,
    onSave,
    onRemove,
    onPriority,
}: {
    workitem: WorkItemItem;
    editing: boolean;
    draft: string;
    busy: boolean;
    onEdit: () => void;
    onDraft: (text: string) => void;
    onCancelEdit: () => void;
    onSave: () => void;
    onRemove: () => void;
    onPriority: (next: WorkItemPriority | null) => void;
}): React.JSX.Element {
    const meta = workItemStatusMeta(workitem.status, false);
    return (
        <div
            data-workitem-id={workitem.id}
            className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-xs"
        >
            <div className="flex min-w-0 items-start gap-1.5">
                <span
                    className={`mt-1 inline-block size-1.5 shrink-0 rounded-full ${meta.dot}`}
                    title={meta.label}
                    aria-label={meta.label}
                />
                {workitem.number > 0 && (
                    <span className="shrink-0 font-mono text-muted-foreground">{`#W${String(workitem.number)}`}</span>
                )}
                {workitem.priority === undefined ? null : <PriorityBadge priority={workitem.priority} />}
                <div className="min-w-0 flex-1 overflow-hidden">
                    {editing ? (
                        <div className="flex flex-col gap-1">
                            <Textarea
                                value={draft}
                                onChange={(event) => onDraft(event.target.value)}
                                rows={3}
                                className="text-xs"
                            />
                            <div className="flex items-center gap-1">
                                <Button size="xs" disabled={busy || draft.trim() === ''} onClick={onSave}>
                                    保存
                                </Button>
                                <Button size="xs" variant="ghost" disabled={busy} onClick={onCancelEdit}>
                                    取消
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <Markdown text={workitem.workitem} />
                    )}
                </div>
                <span className={`shrink-0 ${meta.text}`}>{meta.label}</span>
            </div>
            {editing ? null : (
                <div className="flex flex-wrap items-center gap-1 pl-3.5">
                    <PrioritySelect
                        value={workitem.priority ?? null}
                        disabled={busy}
                        ariaLabel={`优先级：#W${String(workitem.number)}`}
                        onChange={onPriority}
                    />
                    <Button size="xs" variant="ghost" disabled={busy} onClick={onEdit}>
                        改正文
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={onRemove}>
                        删除
                    </Button>
                </div>
            )}
        </div>
    );
}

export function WorkItemBoardView({ chat }: { chat: Chat }): React.JSX.Element {
    const [source] = useWorkItemsSource();
    const [editingId, setEditingId] = React.useState<string | null>(null);
    const [draft, setDraft] = React.useState('');
    const [busyId, setBusyId] = React.useState<string | null>(null);
    const { board, error, acceptWork, rejectWork, removeWorkItem, saveWorkItem, setPriority } = useWorkItemBoard(
        chat.id,
    );
    // 源码只在切过去时才拉（常量开关：不轮询浪费 RPC）
    const { view: textView, error: textError } = useWorkItemText(chat.id, source);
    const [sourceTab, setSourceTab] = React.useState<'storage' | 'task' | 'context'>('storage');
    const [storage, setStorage] = React.useState<WorkItemStorageView | null>(null);
    const [storageError, setStorageError] = React.useState<string | null>(null);
    const [storageRev, setStorageRev] = React.useState(0);
    const storageEnabled = source && sourceTab !== 'context';
    React.useEffect(() => {
        if (!storageEnabled) return;
        let alive = true;
        void diy.workItems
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
        // storageRev：ledger.changed 推进的版本号 —— 少了它，useLedgerChange 的重拉永远不生效
    }, [chat.id, storageEnabled, storageRev]);
    useLedgerChange(chat.id, () => setStorageRev((n) => n + 1), storageEnabled);
    React.useEffect(() => {
        return onLocateWorkItem((workItemId) => {
            const card = document.querySelector<HTMLElement>(`[data-workitem-id="${CSS.escape(workItemId)}"]`);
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
    const workItems = board?.rows ?? [];
    const allVerified =
        workItems.length > 0 && workItems.every((row) => row.status === 'done' || row.status === 'closed');
    const hasDone = workItems.some((row) => row.status === 'done');
    const tokens = textView === null ? 0 : Math.round(textView.chars * TOKENS_PER_CHAR);
    const act = async (id: string, action: () => Promise<boolean>): Promise<boolean> => {
        setBusyId(id);
        const ok = await action();
        setBusyId(null);
        return ok;
    };

    return (
        <TooltipProvider>
            <div className="flex h-full min-w-0 flex-col">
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
                                <span>库里 work_items 原样（不补缺省、不做投影）</span>
                            ) : sourceTab === 'task' ? (
                                <span>work_works 那一行（任务数据的原始行）</span>
                            ) : (
                                <span>注入 system 的 vars.works（这个 Work 的条目）</span>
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
                                <CodePane
                                    text={JSON.stringify(humanizeTimestamps({ workItems: storage.workItems }), null, 2)}
                                    empty="库里没有 work_items 的行。"
                                    height="min-h-0 flex-1"
                                />
                            )
                        ) : sourceTab === 'task' ? (
                            storage === null ? (
                                <div className="text-muted-foreground">读取中…</div>
                            ) : (
                                <CodePane
                                    text={
                                        storage.work === undefined || storage.work === null
                                            ? ''
                                            : JSON.stringify(humanizeTimestamps(storage.work), null, 2)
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
                ) : workItems.length === 0 ? (
                    <div className="flex flex-col gap-2 p-3 text-xs text-muted-foreground">
                        <div className="font-medium text-foreground">还没有工作</div>
                        <p className="leading-relaxed">
                            跟 agent 说一句「这件事要解决成什么样」，WorkItem 会长在这里；AI 做完标
                            done，你点「验收」或「打回」。
                        </p>
                    </div>
                ) : (
                    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto bg-muted p-1.5">
                        {board?.priority === undefined ? null : (
                            <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
                                <span>Work 优先级</span>
                                <PriorityBadge priority={board.priority} />
                                <span>（WorkItems 最大优先级投影）</span>
                            </div>
                        )}
                        {allVerified ? (
                            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-xs">
                                <span className="min-w-0 flex-1">
                                    Work 级验收：
                                    {hasDone ? 'done 条目全收成 closed 并归档 Work' : 'Work 已全验收，可归档'}
                                </span>
                                <Button
                                    size="xs"
                                    disabled={busyId === '__work__'}
                                    data-work-accept
                                    onClick={() => void act('__work__', () => acceptWork())}
                                >
                                    验收 Work（归档）
                                </Button>
                                {hasDone ? (
                                    <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={busyId === '__work__'}
                                        data-work-reject
                                        onClick={() => void act('__work__', () => rejectWork())}
                                    >
                                        打回 Work
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        {workItems.map((workitem) => (
                            <WorkItemRow
                                key={workitem.id}
                                workitem={workitem}
                                editing={editingId === workitem.id}
                                draft={draft}
                                busy={busyId === workitem.id}
                                onEdit={() => {
                                    setEditingId(workitem.id);
                                    setDraft(workitem.workitem);
                                }}
                                onDraft={setDraft}
                                onCancelEdit={() => setEditingId(null)}
                                onSave={() =>
                                    void act(workitem.id, () => saveWorkItem(workitem.id, draft)).then((ok) => {
                                        if (ok) setEditingId(null);
                                    })
                                }
                                onRemove={() => void act(workitem.id, () => removeWorkItem(workitem.id))}
                                onPriority={(next) => void act(workitem.id, () => setPriority(workitem.id, next))}
                            />
                        ))}
                    </div>
                )}
                {error !== null && <div className="px-3 py-1 text-xs text-destructive">{error}</div>}
            </div>
        </TooltipProvider>
    );
}
