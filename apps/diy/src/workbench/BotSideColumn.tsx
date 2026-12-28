// BotSideColumn.tsx —— 项目页左栏「工作」视图（批 15 / lab，u62 + u63；2026-12-28 u74 改 Work 级验收）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · 待我处理：待答提问（点 → 跳 AskCard）+ 待验收 **Work**（该 bot 下 WorkItem 全 done/closed 的
//     open Work；Work 级「验收 / 打回」）；
//   · Works：每张 Work 卡片内直接列出它的 WorkItem 列表（含 worker 状态；全 done/closed 的 open Work
//     卡上也有 Work 级「验收 / 打回」；点带 worker 的条目 → 中间对话区切到该 worker 会话）。
//
// 与 ChatBody 的联动走 `workView.ts` 的模块级小 store（左栏现在挂在项目页 viewset 里）。
import * as React from 'react';

import { Button, Input } from '@diy-agent/ui-shadcn';
import {
    BotAvatar,
    chatTitle,
    diy,
    openWork,
    useBots,
    useConversationOf,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useWorks,
    type Chat,
} from '@diy-agent/entity-chat';

import { requestJumpAsk, setWorkerView, useWorkView, type WorkerLease, type WorkerTarget } from './workView';

export type { WorkerLease, WorkerTarget } from './workView';

export type WorkItemRow = {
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

export function leaseStatusLabel(status: string | undefined): string {
    if (status === 'active') return '运行中';
    if (status === 'released') return '已释放';
    if (status === 'expired') return '已过期';
    if (status === 'revoked') return '已回收';
    return status ?? '—';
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

type WorkSummary = {
    total: number;
    finished: number;
    items: WorkItemRow[];
    leases: WorkerLease[];
};

const EMPTY_SUMMARY: WorkSummary = { total: 0, finished: 0, items: [], leases: [] };

/** 每个 Work 的 WorkItem 清单 + worker 租约（逐 Work 拉两个 RPC；批退役后不再拉 batches.list） */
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
                    const [board, leaseRes] = await Promise.all([
                        diy.workItems.list(id),
                        diy.workerLeases.list({ workId: id }),
                    ]);
                    const rows = (board.rows ?? []) as unknown as WorkItemRow[];
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    const leases = (leaseRes.leases ?? []) as unknown as WorkerLease[];
                    return [id, { total: rows.length, finished, items: rows, leases }];
                } catch {
                    return [id, EMPTY_SUMMARY];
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

/** 项目页左栏「工作」视图：dir bot 头像入口 + 待我处理 + Works 卡片（卡内直列 WorkItem / worker） */
export function BotSideColumn({ chat }: { chat: Chat }): React.JSX.Element {
    const works = useWorks();
    const bots = useBots();
    const mine = works.filter((work) => work.projectId === chat.id);
    const { map: summaries, reload: reloadSummaries } = useWorkSummaries(mine);
    const pendingAsk = usePendingAskOf(chat.id);
    const askTitles = usePendingAskTitlesOf(chat.id);
    const askRows = usePendingAskRows(chat.id);
    const { worker: activeWorker } = useWorkView();
    const activeWorkerSessionId = activeWorker?.sessionId ?? null;
    const [busyKey, setBusyKey] = React.useState<string | null>(null);
    const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
    const [rejectKey, setRejectKey] = React.useState<string | null>(null);
    const [rejectText, setRejectText] = React.useState('');
    const dirBot = Object.values(bots).find((bot) => bot.homeChatId === chat.id);

    // 待验收 = **Work 级**（2026-12-28 u74）：有 WorkItem 且全部 done/closed 的 open Work（人验收后收口并归档）
    const pendingWorks = mine
        .filter((work) => {
            if (work.status === 'closed') return false;
            const items = summaries[work.id]?.items ?? [];
            return items.length > 0 && items.every((row) => row.status === 'done' || row.status === 'closed');
        })
        .map((work) => ({ work, summary: summaries[work.id] ?? EMPTY_SUMMARY }));
    const askCount = askRows.length > 0 ? askRows.length : pendingAsk;
    const todoCount = askCount + pendingWorks.length;

    const act = async (key: string, action: () => Promise<unknown>): Promise<void> => {
        setBusyKey(key);
        setRowErrors((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
        });
        try {
            await action();
            reloadSummaries();
            setBusyKey(null);
        } catch (cause: unknown) {
            setRowErrors((prev) => ({ ...prev, [key]: cause instanceof Error ? cause.message : String(cause) }));
            setBusyKey(null);
        }
    };

    const acceptWork = (key: string, workId: string): Promise<void> => act(key, () => diy.tasks.accept(workId));

    const rejectWork = (key: string, workId: string, reason?: string): Promise<void> =>
        act(key, () => diy.tasks.reject(workId, reason)).then(() => {
            setRejectKey(null);
            setRejectText('');
        });

    // 侧栏蜂窝绿格点击（`diy:open-worker` 自定义事件）→ 也走同一个入口进 worker 会话
    const openWorkerByLease = React.useCallback(
        (lease: WorkerLease): void => {
            if (lease.sessionId === undefined || lease.sessionId === '') return;
            const workId = lease.workId ?? '';
            const work = mine.find((item) => item.id === workId);
            const item = summaries[workId]?.items.find((row) => row.id === lease.workitemId);
            setWorkerView({
                sessionId: lease.sessionId,
                lease,
                workId,
                workTitle: work === undefined ? workId : chatTitle(work),
                workitemLabel:
                    item === undefined
                        ? (lease.workitemId ?? '')
                        : `#${item.number ?? '?'} ${shortText(item.workitem, 40)}`,
            });
        },
        [mine, summaries],
    );
    React.useEffect(() => {
        const onOpen = (event: Event): void => {
            const detail = (event as CustomEvent).detail as WorkerLease | undefined;
            if (detail !== undefined) openWorkerByLease(detail);
        };
        window.addEventListener('diy:open-worker', onOpen);
        return () => window.removeEventListener('diy:open-worker', onOpen);
    }, [openWorkerByLease]);

    const rejectControls = (key: string, workId: string): React.JSX.Element => {
        if (rejectKey !== key) return <></>;
        const busy = busyKey === key;
        return (
            <div className="flex min-w-0 flex-wrap items-center gap-1 pl-1">
                <Input
                    value={rejectText}
                    onChange={(event) => setRejectText(event.target.value)}
                    placeholder="打回原因（写进 journal，可空）"
                    className="h-6 min-w-0 flex-1 text-xs"
                />
                <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    data-reject-confirm
                    onClick={() => void rejectWork(key, workId, rejectText.trim() || undefined)}
                >
                    确认打回
                </Button>
                <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                        setRejectKey(null);
                        setRejectText('');
                    }}
                >
                    取消
                </Button>
            </div>
        );
    };

    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-y-auto p-3 text-xs" data-bot-side-column>
            <button
                type="button"
                data-dir-bot-entry
                title="回到 dir bot 管理者会话"
                className={`flex min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent ${
                    activeWorkerSessionId === null ? 'border-border' : 'border-sky-400/50 bg-sky-500/10'
                }`}
                onClick={() => setWorkerView(null)}
            >
                <BotAvatar
                    author={{
                        id: dirBot?.id ?? '',
                        name: dirBot?.name ?? 'bot',
                        color: dirBot?.color ?? '',
                        role: 'bot',
                    }}
                    chatId={chat.id}
                    size={22}
                />
                <span className="min-w-0 flex-1 truncate font-medium">{chatTitle(chat)} · dir bot</span>
                <span className="shrink-0 text-muted-foreground">
                    {activeWorkerSessionId === null ? '当前会话' : '回会话'}
                </span>
            </button>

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
                          onClick={() => requestJumpAsk(ask.askId)}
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
            {pendingWorks.map(({ work, summary }) => {
                const rowKey = `work:${work.id}`;
                const busy = busyKey === rowKey;
                const error = rowErrors[rowKey];
                const number = (work as unknown as { number?: number }).number;
                return (
                    <div
                        key={`todo-${rowKey}`}
                        className="flex flex-col gap-1 rounded-md border border-border px-2 py-1"
                        data-todo-work={work.id}
                    >
                        <button
                            type="button"
                            className="flex min-w-0 gap-1.5 text-left hover:underline"
                            title="聚焦这个 Work"
                            onClick={() => {
                                void openWork(work.id);
                            }}
                        >
                            <span className="shrink-0 text-amber-500">◐</span>
                            <span className="min-w-0 break-words">
                                待验收：{shortText(chatTitle(work), 18)} · #{typeof number === 'number' ? number : '?'}{' '}
                                （{summary.finished}/{summary.total} 条）
                            </span>
                        </button>
                        {rejectKey === rowKey ? (
                            rejectControls(rowKey, work.id)
                        ) : (
                            <div className="flex items-center gap-1.5 pl-3.5">
                                <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    data-todo-accept
                                    title="Work 级验收：done WorkItem 全 closed + Work 归档"
                                    onClick={() => void acceptWork(rowKey, work.id)}
                                >
                                    {busy ? '验收中…' : '验收'}
                                </Button>
                                <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    data-todo-reject
                                    title="Work 级打回：done WorkItem 退回 open，原因写 journal"
                                    onClick={() => {
                                        setRejectKey(rowKey);
                                        setRejectText('');
                                    }}
                                >
                                    打回
                                </Button>
                            </div>
                        )}
                        {error === undefined ? null : (
                            <div className="break-words pl-3.5 text-destructive">{error}</div>
                        )}
                    </div>
                );
            })}

            <div className="mt-2 font-medium">Works ({mine.length})</div>
            {mine.length === 0 ? <div className="text-muted-foreground">（没有 Work）</div> : null}
            {mine.map((work) => {
                const summary = summaries[work.id] ?? EMPTY_SUMMARY;
                const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
                const number = (work as unknown as { number?: number }).number;
                const cardKey = `card:${work.id}`;
                const cardBusy = busyKey === cardKey;
                const readyForAccept =
                    work.status !== 'closed' &&
                    summary.items.length > 0 &&
                    summary.items.every((row) => row.status === 'done' || row.status === 'closed');
                return (
                    <div
                        key={work.id}
                        className="flex flex-col rounded-md border border-border"
                        data-work-card-wrap={work.id}
                    >
                        <button
                            type="button"
                            data-work-card={work.id}
                            className="flex flex-col gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                            title="聚焦这个 Work"
                            onClick={() => {
                                void openWork(work.id);
                            }}
                        >
                            <div className="flex items-center gap-1.5">
                                <span className="shrink-0 text-muted-foreground">
                                    #{typeof number === 'number' ? number : '?'}
                                </span>
                                <span className="min-w-0 flex-1 truncate">{chatTitle(work)}</span>
                                <span className="shrink-0 text-muted-foreground">
                                    {work.status === 'closed' ? 'closed' : 'open'}
                                </span>
                            </div>
                            <div className="text-muted-foreground">
                                {summary.finished}/{summary.total} 条 WorkItem
                            </div>
                            <div className="h-1 overflow-hidden rounded bg-muted">
                                <div className="h-1 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                            </div>
                        </button>
                        {readyForAccept ? (
                            <div className="flex flex-col gap-1 border-t border-border px-2 py-1">
                                {rejectKey === cardKey ? (
                                    rejectControls(cardKey, work.id)
                                ) : (
                                    <div className="flex items-center gap-1.5">
                                        <span className="min-w-0 flex-1 text-muted-foreground">
                                            WorkItem 全 done/closed，可验收归档
                                        </span>
                                        <Button
                                            size="xs"
                                            variant="outline"
                                            disabled={cardBusy}
                                            data-work-card-accept={work.id}
                                            onClick={() => void acceptWork(cardKey, work.id)}
                                        >
                                            {cardBusy ? '验收中…' : '验收'}
                                        </Button>
                                        <Button
                                            size="xs"
                                            variant="ghost"
                                            disabled={cardBusy}
                                            data-work-card-reject={work.id}
                                            onClick={() => {
                                                setRejectKey(cardKey);
                                                setRejectText('');
                                            }}
                                        >
                                            打回
                                        </Button>
                                    </div>
                                )}
                                {rowErrors[cardKey] === undefined ? null : (
                                    <div className="break-words text-destructive">{rowErrors[cardKey]}</div>
                                )}
                            </div>
                        ) : null}
                        <ul
                            className="flex flex-col gap-0.5 border-t border-border px-2 py-1"
                            data-work-items={work.id}
                        >
                            {summary.items.length === 0 ? (
                                <li className="text-muted-foreground">（没有 WorkItem）</li>
                            ) : null}
                            {summary.items.map((row) => {
                                const lease = summary.leases.find((item) => item.workitemId === row.id);
                                const active = lease?.status === 'active';
                                const canOpen =
                                    lease !== undefined && lease.sessionId !== undefined && lease.sessionId !== '';
                                const activeRow = canOpen && lease.sessionId === activeWorkerSessionId;
                                const rowKey = `${work.id}:${row.id}`;
                                const busy = busyKey === rowKey;
                                const body = (
                                    <>
                                        <span
                                            className={`shrink-0 tabular-nums ${
                                                STATUS_TONE[row.status ?? 'open'] ?? ''
                                            }`}
                                        >
                                            {row.status === 'done' || row.status === 'closed' ? '✓' : '○'}
                                        </span>
                                        <span className="shrink-0 tabular-nums text-muted-foreground">
                                            #{row.number ?? '?'}
                                        </span>
                                        <span className="min-w-0 flex-1 break-words">
                                            {shortText(row.workitem, 40)}
                                        </span>
                                        {lease === undefined ? null : (
                                            <span
                                                className={`shrink-0 rounded-full border px-1.5 ${
                                                    active
                                                        ? 'border-emerald-600/50 text-emerald-500'
                                                        : 'border-border text-muted-foreground'
                                                }`}
                                            >
                                                {active ? '●' : '○'} worker
                                            </span>
                                        )}
                                    </>
                                );
                                return (
                                    <li key={row.id} className="min-w-0" data-workitem={rowKey}>
                                        {canOpen ? (
                                            <button
                                                type="button"
                                                data-workitem-worker={rowKey}
                                                title={`打开 worker 会话（${leaseStatusLabel(lease.status)}）`}
                                                className={`flex w-full min-w-0 items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent ${
                                                    activeRow ? 'bg-accent ring-1 ring-sky-400' : ''
                                                }`}
                                                onClick={() =>
                                                    openWorkerByLease({
                                                        ...lease,
                                                        workId: work.id,
                                                        workitemId: row.id,
                                                    })
                                                }
                                            >
                                                {body}
                                            </button>
                                        ) : (
                                            <div
                                                className="flex min-w-0 items-start gap-1.5 px-1 py-0.5"
                                                title={
                                                    lease === undefined
                                                        ? '没有 worker 租约'
                                                        : leaseStatusLabel(lease.status)
                                                }
                                            >
                                                {body}
                                            </div>
                                        )}

                                        {rowErrors[rowKey] === undefined ? null : (
                                            <div className="break-words pl-4 text-destructive">
                                                {rowErrors[rowKey]}
                                            </div>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </div>
                );
            })}
        </div>
    );
}
