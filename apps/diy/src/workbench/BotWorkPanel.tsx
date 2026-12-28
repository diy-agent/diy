// BotWorkPanel.tsx —— bot 页（dir bot 房）右侧的 Work 面板 + 上浮流条（批 15 / lab 实验 A+C）。
//
// A：右栏 Work 面板 = 聚焦 Work 的摘要（标题 / 状态 / WorkItem 列表 / 「Work 页 ↗」）；
//    没聚焦时列这个 bot 的 Works（点一下聚焦 + 进 Work 页）。
// C（首版）：对话上方一条「上浮流」卡带 —— 聚焦 Work 的最近 journal 事件，点进 Work 页。
//   后面再把它融进对话条目流（agent-only 折叠卡）。
//
// lab 阶段：读的都是现成 RPC（workItems.list / journal.list），没有新接口。

import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';
import {
    actions,
    chatTitle,
    diy,
    focusWorkOfChat,
    jumpToAsk,
    navigate,
    useConversationOf,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useWorks,
    workAddressOf,
    type Chat,
} from '@diy-agent/entity-chat';

type WorkItemRow = {
    id: string;
    number?: number;
    workitem?: string;
    status?: string;
};

function shortText(text: string | undefined, max = 40): string {
    const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

const STATUS_TONE: Record<string, string> = {
    open: 'text-amber-500',
    done: 'text-emerald-500',
    closed: 'text-muted-foreground',
};

export type WorkerLease = {
    id: string;
    workId?: string;
    workitemId?: string;
    workerBotId?: string;
    sessionId?: string;
    fencingToken?: number;
    status?: string;
    createdAt?: number;
    heartbeatAt?: number;
    expiresAt?: number;
    endedAt?: number | null;
};

function leaseStatusLabel(status: string | undefined): string {
    if (status === 'active') return '运行中';
    if (status === 'released') return '已释放';
    if (status === 'expired') return '已过期';
    if (status === 'revoked') return '已回收';
    return status ?? '—';
}

function WorkItemsMini({
    workId,
    leases,
    onOpenWorker,
}: {
    workId: string;
    leases: WorkerLease[];
    onOpenWorker: (lease: WorkerLease) => void;
}): React.JSX.Element {
    const [rows, setRows] = React.useState<WorkItemRow[] | null>(null);
    React.useEffect(() => {
        let alive = true;
        setRows(null);
        void diy.workItems
            .list(workId)
            .then((res) => {
                if (alive) setRows((res.rows ?? []) as unknown as WorkItemRow[]);
            })
            .catch(() => {
                if (alive) setRows([]);
            });
        return () => {
            alive = false;
        };
    }, [workId]);

    if (rows === null) return <div className="text-xs text-muted-foreground">加载中…</div>;
    if (rows.length === 0) return <div className="text-xs text-muted-foreground">（没有 WorkItem）</div>;
    return (
        <ul className="flex flex-col gap-1" data-workitems-mini>
            {rows.map((row) => (
                <li key={row.id} className="flex min-w-0 items-start gap-1.5 text-xs">
                    <span className={`shrink-0 tabular-nums ${STATUS_TONE[row.status ?? 'open'] ?? ''}`}>
                        {row.status === 'done' || row.status === 'closed' ? '✓' : '○'}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">#{row.number ?? '?'}</span>
                    <span className="min-w-0 flex-1 break-words">{shortText(row.workitem, 40)}</span>
                    {(() => {
                        const lease = leases.find((item) => item.workitemId === row.id);
                        if (lease === undefined) return null;
                        const active = lease.status === 'active';
                        return (
                            <button
                                type="button"
                                className={`shrink-0 rounded-full border px-1.5 text-xs ${
                                    active ? 'border-emerald-600/50 text-emerald-500' : 'border-border text-muted-foreground'
                                }`}
                                title={`worker 会话 · ${leaseStatusLabel(lease.status)}`}
                                onClick={() => onOpenWorker(lease)}
                            >
                                {active ? '●' : '○'} worker
                            </button>
                        );
                    })()}
                </li>
            ))}
        </ul>
    );
}

/** 右栏 Work 面板（A） */
export function BotWorkPanel({ chat }: { chat: Chat }): React.JSX.Element {
    const works = useWorks();
    const focus = focusWorkOfChat(chat);
    const mine = works.filter((work) => work.projectId === chat.id);
    const open = mine.filter((work) => work.status !== 'closed');
    const [leases, setLeases] = React.useState<WorkerLease[]>([]);
    const [openLease, setOpenLease] = React.useState<WorkerLease | null>(null);

    // 侧栏蜂窝格点击 → 打开对应 worker 会话抽屉（批 15 / lab：自定义事件接线）
    React.useEffect(() => {
        const onOpen = (event: Event): void => {
            const detail = (event as CustomEvent).detail as WorkerLease | undefined;
            if (detail !== undefined && detail.sessionId !== undefined) setOpenLease(detail);
        };
        window.addEventListener('diy:open-worker', onOpen);
        return () => window.removeEventListener('diy:open-worker', onOpen);
    }, []);

    const focusId = focus?.id;
    React.useEffect(() => {
        if (focusId === undefined) {
            setLeases([]);
            return;
        }
        let alive = true;
        void diy.workerLeases
            .list({ workId: focusId })
            .then((res) => {
                if (alive) setLeases((res.leases ?? []) as unknown as WorkerLease[]);
            })
            .catch(() => {
                if (alive) setLeases([]);
            });
        return () => {
            alive = false;
        };
    }, [focusId]);

    return (
        <aside
            className="flex w-72 shrink-0 flex-col gap-2 overflow-y-auto border-l border-border bg-sidebar/40 p-3 text-xs"
            data-bot-work-panel
        >
            <div className="flex items-center justify-between gap-2">
                <span className="font-medium">Works</span>
                <span className="text-muted-foreground">{open.length} 个未关闭</span>
            </div>

            {focus === undefined ? (
                <div className="flex flex-col gap-1">
                    <div className="text-muted-foreground">还没聚焦 Work —— 点一个进入：</div>
                    {open.length === 0 ? (
                        <div className="text-muted-foreground">（没有未关闭的 Work）</div>
                    ) : (
                        open.map((work) => (
                            <button
                                key={work.id}
                                type="button"
                                className="flex min-w-0 items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left hover:bg-accent"
                                onClick={() => {
                                    void actions.focusWork(work.id, true).then(() => {
                                        navigate(workAddressOf(work.id));
                                    });
                                }}
                            >
                                <span className="shrink-0 text-muted-foreground">
                                    #{typeof work.number === 'number' ? work.number : '?'}
                                </span>
                                <span className="min-w-0 truncate">{chatTitle(work)}</span>
                            </button>
                        ))
                    )}
                </div>
            ) : (
                <div className="flex flex-col gap-2" data-focus-work>
                    <div className="flex items-center gap-1.5">
                        <span className="shrink-0 text-muted-foreground">#{focus.number}</span>
                        <span className="min-w-0 truncate font-medium">{chatTitle(focus as unknown as Chat) || focus.title}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                        <Button size="xs" variant="ghost" onClick={() => navigate(workAddressOf(focus.id))}>
                            Work 页 ↗
                        </Button>
                        <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => void actions.focusWork(focus.id, false).catch(() => undefined)}
                        >
                            取消聚焦
                        </Button>
                    </div>
                    <div className="mt-1 border-t border-border pt-2">
                        <WorkItemsMini workId={focus.id} leases={leases} onOpenWorker={setOpenLease} />
                    </div>
                    {open.length > 1 ? (
                        <div className="mt-1 border-t border-border pt-2">
                            <div className="mb-1 text-muted-foreground">其它 Work</div>
                            {open
                                .filter((work) => work.id !== focus.id)
                                .slice(0, 6)
                                .map((work) => (
                                    <button
                                        key={work.id}
                                        type="button"
                                        className="flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-accent"
                                        onClick={() => {
                                            void actions.focusWork(work.id, true).catch(() => undefined);
                                        }}
                                    >
                                        <span className="shrink-0 text-muted-foreground">
                                            #{typeof work.number === 'number' ? work.number : '?'}
                                        </span>
                                        <span className="min-w-0 truncate">{chatTitle(work)}</span>
                                    </button>
                                ))}
                        </div>
                    ) : null}
                </div>
            )}
            {openLease === null ? null : (
                <WorkerSessionDrawer lease={openLease} onClose={() => setOpenLease(null)} />
            )}
        </aside>
    );
}

type JournalRow = { seq?: number; kind?: string; text?: string; at?: number };

function fmtTime(at: unknown): string {
    if (typeof at !== 'number') return '';
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 上浮流（C / lab 升级）：聚焦 Work 的最近 journal 事件 —— 可折叠的条目卡列表，点进 Work 页 */
export function WorkStreamStrip({ workId }: { workId: string }): React.JSX.Element | null {
    const [rows, setRows] = React.useState<JournalRow[] | null>(null);
    const [openState, setOpenState] = React.useState(true);
    React.useEffect(() => {
        let alive = true;
        setRows(null);
        void diy.journal
            .list(workId, 6)
            .then((res) => {
                if (alive) setRows((res.entries ?? []) as unknown as JournalRow[]);
            })
            .catch(() => {
                if (alive) setRows([]);
            });
        return () => {
            alive = false;
        };
    }, [workId]);

    if (rows === null || rows.length === 0) return null;
    const list = [...rows].reverse();
    return (
        <div className="shrink-0 border-b border-border bg-sidebar/30 px-3 py-1.5" data-work-stream>
            <div className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">上浮流</span>
                <span className="rounded-full border border-border px-1.5 text-xs text-muted-foreground">
                    {list.length}
                </span>
                <Button
                    size="xs"
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => setOpenState((v) => !v)}
                >
                    {openState ? '收起 ▾' : '展开 ▸'}
                </Button>
            </div>
            {openState ? (
                <div className="mt-1 flex max-h-32 flex-col gap-1 overflow-y-auto">
                    {list.map((row) => (
                        <button
                            key={row.seq}
                            type="button"
                            className="flex min-w-0 items-baseline gap-1.5 rounded-md border border-dashed border-border bg-background/60 px-2 py-1 text-left text-xs hover:bg-accent"
                            title={row.text ?? ''}
                            onClick={() => navigate(workAddressOf(workId))}
                        >
                            <span className="shrink-0 rounded border border-border px-1 text-xs text-muted-foreground">
                                {row.kind ?? 'log'}
                            </span>
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                {fmtTime(row.at)}
                            </span>
                            <span className="min-w-0 truncate">{shortText(row.text, 80)}</span>
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

/** worker 会话抽屉（批 15 / lab）：读 lease.sessionId 的 chat.history，只读 + 追加指令占位 */
export function WorkerSessionDrawer({
    lease,
    onClose,
}: {
    lease: WorkerLease;
    onClose: () => void;
}): React.JSX.Element {
    const sessionId = lease.sessionId ?? '';
    const [state, setState] = React.useState<{
        items: Array<Record<string, unknown>>;
        total?: number;
        hasMore?: boolean;
    } | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        if (sessionId === '') return;
        let alive = true;
        setState(null);
        setError(null);
        void diy.chat
            .history(sessionId, 60)
            .then((res) => {
                if (alive) setState(res as unknown as { items: Array<Record<string, unknown>>; total?: number; hasMore?: boolean });
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [sessionId]);

    const items = state?.items ?? [];
    return (
        <div
            className="fixed inset-y-0 right-0 z-50 flex w-115 max-w-full flex-col border-l border-border bg-sidebar text-xs shadow-2xl"
            data-worker-drawer
        >
            <div className="border-b border-border p-3">
                <div className="flex items-center justify-between gap-2">
                    <b>子 bot 会话 · worker</b>
                    <Button size="xs" variant="ghost" onClick={onClose} aria-label="关闭 worker 会话">
                        ×
                    </Button>
                </div>
                <div className="mt-1 text-muted-foreground">
                    绑定：{(lease.workId ?? '').slice(0, 8)} / {lease.workitemId ?? '—'} · 状态：{leaseStatusLabel(lease.status)} · token{' '}
                    {lease.fencingToken ?? '?'}
                </div>
                <div className="mt-0.5 break-all text-xs text-muted-foreground">session {sessionId}</div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
                {error !== null ? <div className="text-destructive">读取会话失败：{error}</div> : null}
                {state === null && error === null ? <div className="text-muted-foreground">加载中…</div> : null}
                {state !== null && items.length === 0 ? (
                    <div className="text-muted-foreground">（这个 worker session 没有消息）</div>
                ) : null}
                {[...items].reverse().map((item, index) => {
                    const data = item['data'] as Record<string, unknown> | undefined;
                    const author = item['author'] as { name?: string; role?: string } | undefined;
                    const text = typeof data?.['text'] === 'string' ? (data['text'] as string) : '';
                    if (text === '') return null;
                    return (
                        <div key={`${String(item['id'] ?? index)}`} className="mb-2">
                            <div className="text-xs text-muted-foreground">
                                {author?.name ?? author?.role ?? 'worker'} · {fmtTime(item['at'])}
                            </div>
                            <div className="mt-0.5 whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1">
                                {text}
                            </div>
                        </div>
                    );
                })}
            </div>
            <div className="border-t border-border p-2">
                <input
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none"
                    placeholder="追加指令给 worker…（占位，尚未接线）"
                    disabled
                />
            </div>
        </div>
    );
}


type WorkSummary = { total: number; finished: number; awaiting: Array<{ id: string; title: string }> };

/** 每个 Work 的 WorkItem 进度 + 待验收批次（lab：逐 Work 拉 workItems.list / batches.list） */
function useWorkSummaries(works: Chat[]): {
    map: Record<string, WorkSummary>;
    reload: () => void;
} {
    const key = works.map((work) => work.id).join(',');
    const [map, setMap] = React.useState<Record<string, WorkSummary>>({});
    const [tick, setTick] = React.useState(0);
    const reload = React.useCallback(() => setTick((n) => n + 1), []);
    React.useEffect(() => {
        let alive = true;
        const ids = key === '' ? [] : key.split(',');
        if (ids.length === 0) {
            setMap({});
            return;
        }
        void Promise.all(
            ids.map(async (id): Promise<[string, WorkSummary]> => {
                try {
                    const [board, batchRes] = await Promise.all([diy.workItems.list(id), diy.batches.list(id)]);
                    const rows = (board.rows ?? []) as Array<{ status?: string }>;
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    const awaiting = ((batchRes.batches ?? []) as Array<{ status?: string; id?: string; title?: string }>)
                        .filter((batch) => batch.status === 'awaiting_accept')
                        .map((batch) => ({ id: batch.id ?? '', title: batch.title ?? '' }));
                    return [id, { total: rows.length, finished, awaiting }];
                } catch {
                    return [id, { total: 0, finished: 0, awaiting: [] }];
                }
            }),
        ).then((entries) => {
            if (alive) setMap(Object.fromEntries(entries));
        });
        return () => {
            alive = false;
        };
    }, [key, tick]);
    return { map, reload };
}

/** 当前房间的待答提问（带 askId）：从会话流的快照拿，点一下才能交给 jumpToAsk */
function usePendingAskRows(chatId: string): Array<{ askId: string; title: string }> {
    const conversation = useConversationOf(chatId);
    const snapshot = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    return snapshot.asks.map((request) => ({
        askId: request.askId,
        title: request.questions[0]?.question ?? '（无题干）',
    }));
}

/** bot 页左栏（批 15 / lab）：待我处理（待答提问 + 待验收批）+ Works 卡片（进度条） */
export function BotSideColumn({ chat }: { chat: Chat }): React.JSX.Element {
    const works = useWorks();
    const mine = works.filter((work) => work.projectId === chat.id);
    const { map: summaries, reload: reloadSummaries } = useWorkSummaries(mine);
    const pendingAsk = usePendingAskOf(chat.id);
    const askTitles = usePendingAskTitlesOf(chat.id);
    const askRows = usePendingAskRows(chat.id);
    const [confirmKey, setConfirmKey] = React.useState<string | null>(null);
    const [busyKey, setBusyKey] = React.useState<string | null>(null);
    const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
    const awaiting = Object.entries(summaries).flatMap(([workId, summary]) =>
        summary.awaiting.map((batch) => ({ workId, ...batch })),
    );
    const askCount = askRows.length > 0 ? askRows.length : pendingAsk;
    const todoCount = askCount + awaiting.length;

    const acceptBatch = async (rowKey: string, workId: string, batchId: string): Promise<void> => {
        setBusyKey(rowKey);
        setRowErrors((prev) => {
            const next = { ...prev };
            delete next[rowKey];
            return next;
        });
        try {
            await diy.batches.accept(workId, batchId);
            setConfirmKey(null);
            reloadSummaries();
            setBusyKey(null);
        } catch (cause: unknown) {
            setRowErrors((prev) => ({
                ...prev,
                [rowKey]: cause instanceof Error ? cause.message : String(cause),
            }));
            setBusyKey(null);
        }
    };

    return (
        <div
            className="flex w-60 shrink-0 flex-col gap-1.5 overflow-y-auto border-r border-border p-3 text-xs"
            data-bot-side-column
        >
            <div className="font-medium">待我处理 ({todoCount})</div>
            {todoCount === 0 ? <div className="text-muted-foreground">（暂时没有）</div> : null}
            {askRows.length > 0
                ? askRows.map((ask) => (
                      <button
                          key={`ask-${ask.askId}`}
                          type="button"
                          data-todo-ask={ask.askId}
                          title="跳到这条提问（滚到卡片并高亮）"
                          className="flex min-w-0 gap-1.5 rounded-md border border-border px-2 py-1 text-left hover:bg-accent"
                          onClick={() => jumpToAsk(ask.askId)}
                      >
                          <span className="shrink-0 text-amber-500">◐</span>
                          <span className="min-w-0 break-words">待答：{ask.title}</span>
                      </button>
                  ))
                : askTitles.map((title, index) => (
                      <div
                          key={`ask-fallback-${index}`}
                          className="flex gap-1.5 rounded-md border border-border px-2 py-1"
                      >
                          <span className="shrink-0 text-amber-500">◐</span>
                          <span className="min-w-0 break-words">待答：{title}</span>
                      </div>
                  ))}
            {awaiting.map((item) => {
                const rowKey = `${item.workId}:${item.id}`;
                const confirming = confirmKey === rowKey;
                const busy = busyKey === rowKey;
                const error = rowErrors[rowKey];
                return (
                    <div
                        key={`aw-${rowKey}`}
                        className="flex flex-col gap-1 rounded-md border border-border px-2 py-1"
                        data-todo-batch={rowKey}
                    >
                        <button
                            type="button"
                            title="打开这个 Work 的批次账本"
                            className="flex min-w-0 gap-1.5 text-left hover:underline"
                            onClick={() => {
                                void actions
                                    .focusWork(item.workId, true)
                                    .then(() => navigate(workAddressOf(item.workId)))
                                    .catch(() => undefined);
                            }}
                        >
                            <span className="shrink-0 text-amber-500">◐</span>
                            <span className="min-w-0 break-words">
                                待验收：批 {item.id} {item.title}
                            </span>
                        </button>
                        <div className="flex items-center gap-1.5 pl-3.5">
                            {confirming ? (
                                <>
                                    <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={busy}
                                        data-todo-accept-confirm
                                        title="确认收掉这一批（WorkItem全部 closed + 批 closed）"
                                        onClick={() => void acceptBatch(rowKey, item.workId, item.id)}
                                    >
                                        {busy ? '验收中…' : '确认收批'}
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant="ghost"
                                        disabled={busy}
                                        onClick={() => setConfirmKey(null)}
                                    >
                                        取消
                                    </Button>
                                </>
                            ) : (
                                <Button
                                    size="xs"
                                    variant="outline"
                                    className="border-foreground/30 bg-foreground/10"
                                    data-todo-accept
                                    title="验收收批（先点一下确认）"
                                    onClick={() => setConfirmKey(rowKey)}
                                >
                                    收批
                                </Button>
                            )}
                        </div>
                        {error === undefined ? null : (
                            <div className="break-words pl-3.5 text-destructive">{error}</div>
                        )}
                    </div>
                );
            })}

            <div className="mt-2 font-medium">Works ({mine.length})</div>
            {mine.length === 0 ? <div className="text-muted-foreground">（没有 Work）</div> : null}
            {mine.map((work) => {
                const summary = summaries[work.id] ?? { total: 0, finished: 0, awaiting: [] };
                const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
                const number = (work as unknown as { number?: number }).number;
                return (
                    <button
                        key={work.id}
                        type="button"
                        data-work-card={work.id}
                        className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5 text-left hover:bg-accent"
                        onClick={() => {
                            void actions.focusWork(work.id, true).catch(() => undefined);
                        }}
                    >
                        <div className="flex items-center gap-1.5">
                            <span className="shrink-0 text-muted-foreground">
                                #{typeof number === 'number' ? number : '?'}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{chatTitle(work)}</span>
                            <span className="shrink-0 text-muted-foreground">{work.status === 'closed' ? 'closed' : 'open'}</span>
                        </div>
                        <div className="text-muted-foreground">
                            {summary.finished}/{summary.total} 条 WorkItem
                        </div>
                        <div className="h-1 overflow-hidden rounded bg-muted">
                            <div className="h-1 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                        </div>
                    </button>
                );
            })}
        </div>
    );
}
