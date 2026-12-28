// BotSideColumn.tsx —— bot 页（dir bot 房）左栏（批 15 / lab，u62 + u63）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · 待我处理：待答提问（点 → jumpToAsk 跳 AskCard）+ 待验收批（点标题进 Work 账本 / 就地收批）；
//   · Works：每张 Work 卡片内直接列出它的 WorkItem 列表（含 worker 状态；点带 worker 的条目
//     → 中间对话区切到该 worker session 的会话）。
//
// 2026-12-28（u63）：右栏 BotWorkPanel 删掉（所有工作信息已在左栏工作卡片上）；
// 原来的只读 worker 抽屉改成中间对话区的 WorkerConversationView（见 WorkerView.tsx）。

import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';
import {
    BotAvatar,
    actions,
    chatTitle,
    diy,
    navigate,
    useBots,
    useConversationOf,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useWorks,
    workAddressOf,
    type Chat,
} from '@diy-agent/entity-chat';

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

export function leaseStatusLabel(status: string | undefined): string {
    if (status === 'active') return '运行中';
    if (status === 'released') return '已释放';
    if (status === 'expired') return '已过期';
    if (status === 'revoked') return '已回收';
    return status ?? '—';
}

/** 中间对话区要展示的 worker 会话（点左栏 WorkItem / 蜂窝绿格得到） */
export type WorkerTarget = {
    sessionId: string;
    lease: WorkerLease;
    workId: string;
    workTitle: string;
    workitemLabel: string;
};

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
    awaiting: Array<{ id: string; title: string }>;
    items: WorkItemRow[];
    leases: WorkerLease[];
};

const EMPTY_SUMMARY: WorkSummary = { total: 0, finished: 0, awaiting: [], items: [], leases: [] };

/** 每个 Work 的 WorkItem 清单 + 待验收批次 + worker 租约（逐 Work 拉三个 RPC） */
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
                    const [board, batchRes, leaseRes] = await Promise.all([
                        diy.workItems.list(id),
                        diy.batches.list(id),
                        diy.workerLeases.list({ workId: id }),
                    ]);
                    const rows = (board.rows ?? []) as unknown as WorkItemRow[];
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    const awaiting = ((batchRes.batches ?? []) as Array<{ status?: string; id?: string; title?: string }>)
                        .filter((batch) => batch.status === 'awaiting_accept')
                        .map((batch) => ({ id: batch.id ?? '', title: batch.title ?? '' }));
                    const leases = (leaseRes.leases ?? []) as unknown as WorkerLease[];
                    return [id, { total: rows.length, finished, awaiting, items: rows, leases }];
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

/** bot 页左栏（u62 + u63）：dir bot 头像入口 + 待我处理 + Works 卡片（卡内直列 WorkItem / worker） */
export function BotSideColumn({
    chat,
    activeWorkerSessionId,
    onOpenWorker,
    onOpenDirBot,
    onJumpToAsk,
}: {
    chat: Chat;
    /** 中间对话区当前在看哪个 worker 会话（高亮对应条目）；null = 在看 dir bot 会话 */
    activeWorkerSessionId: string | null;
    onOpenWorker: (target: WorkerTarget) => void;
    onOpenDirBot: () => void;
    onJumpToAsk: (askId: string) => void;
}): React.JSX.Element {
    const works = useWorks();
    const bots = useBots();
    const mine = works.filter((work) => work.projectId === chat.id);
    const { map: summaries, reload: reloadSummaries } = useWorkSummaries(mine);
    const pendingAsk = usePendingAskOf(chat.id);
    const askTitles = usePendingAskTitlesOf(chat.id);
    const askRows = usePendingAskRows(chat.id);
    const [confirmKey, setConfirmKey] = React.useState<string | null>(null);
    const [busyKey, setBusyKey] = React.useState<string | null>(null);
    const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
    const dirBot = Object.values(bots).find((bot) => bot.homeChatId === chat.id);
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

    // 侧栏蜂窝绿格点击（`diy:open-worker` 自定义事件）→ 也走同一个入口进 worker 会话
    const openWorkerByLease = React.useCallback(
        (lease: WorkerLease): void => {
            if (lease.sessionId === undefined || lease.sessionId === '') return;
            const workId = lease.workId ?? '';
            const work = mine.find((item) => item.id === workId);
            const item = summaries[workId]?.items.find((row) => row.id === lease.workitemId);
            onOpenWorker({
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
        [mine, summaries, onOpenWorker],
    );
    React.useEffect(() => {
        const onOpen = (event: Event): void => {
            const detail = (event as CustomEvent).detail as WorkerLease | undefined;
            if (detail !== undefined) openWorkerByLease(detail);
        };
        window.addEventListener('diy:open-worker', onOpen);
        return () => window.removeEventListener('diy:open-worker', onOpen);
    }, [openWorkerByLease]);

    return (
        <div
            className="flex w-64 shrink-0 flex-col gap-1.5 overflow-y-auto border-r border-border p-3 text-xs"
            data-bot-side-column
        >
            <button
                type="button"
                data-dir-bot-entry
                title="回到 dir bot 管理者会话"
                className={`flex min-w-0 items-center gap-2 rounded-md border px-2 py-1.5 text-left hover:bg-accent ${
                    activeWorkerSessionId === null ? 'border-border' : 'border-sky-400/50 bg-sky-500/10'
                }`}
                onClick={onOpenDirBot}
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
                          onClick={() => onJumpToAsk(ask.askId)}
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
                const summary = summaries[work.id] ?? EMPTY_SUMMARY;
                const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
                const number = (work as unknown as { number?: number }).number;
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
                            title="聚焦这个 Work（来自右侧 Work 面板的聚焦入口）"
                            onClick={() => {
                                void actions.focusWork(work.id, true).catch(() => undefined);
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
                                    <li key={row.id} className="min-w-0" data-workitem={`${work.id}:${row.id}`}>
                                        {canOpen ? (
                                            <button
                                                type="button"
                                                data-workitem-worker={`${work.id}:${row.id}`}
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
