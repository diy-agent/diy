// BotSideColumn.tsx —— 项目页左栏「工作」视图（批 15 / lab，u62 + u63；2026-12-28 u64 改 WorkItem 级）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · 待我处理：待答提问（点 → 跳 AskCard）+ 待验收 WorkItem（该 bot 下 Work 中 status=done 的条目；
//     批已退役 → 没有「待验收批」，直接到条目级；就地「验收 / 打回」）；
//   · Works：每张 Work 卡片内直接列出它的 WorkItem 列表（含 worker 状态；done 的条目给
//     「验收」「打回」按钮；点带 worker 的条目 → 中间对话区切到该 worker 会话）。
//
// 与 ChatBody 的联动走 `workView.ts` 的模块级小 store（左栏现在挂在项目页 viewset 里）。
import * as React from 'react';

import { Button, Input } from '@diy-agent/ui-shadcn';
import {
    BotAvatar,
    addressOf,
    chatTitle,
    diy,
    navigate,
    openLinkedChat,
    openWork,
    useBots,
    useConversationOf,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useSelectedChat,
    useWorks,
    type Chat,
} from '@diy-agent/entity-chat';

import { requestJumpAsk, type WorkerLease } from './workView';
import { WorkItemDetailDialog, type WorkItemDetailRef } from './WorkItemDetailDialog';

export type { WorkerLease } from './workView';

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
    const selectedChat = useSelectedChat();
    const activeWorkerSessionId = selectedChat?.type === 'worker' ? selectedChat.id : null;
    const [busyKey, setBusyKey] = React.useState<string | null>(null);
    const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
    const [rejectKey, setRejectKey] = React.useState<string | null>(null);
    const [rejectText, setRejectText] = React.useState('');
    const [detail, setDetail] = React.useState<WorkItemDetailRef | null>(null);
    const [legacyOpen, setLegacyOpen] = React.useState(false);
    const dirBot = Object.values(bots).find((bot) => bot.homeChatId === chat.id);

    // 待验收 = 这些 Work 里 status === 'done' 的 WorkItem（批退役后直接到条目级）
    const pendingAccept = mine.flatMap((work) =>
        (summaries[work.id]?.items ?? [])
            .filter((row) => row.status === 'done')
            .map((row) => ({ workId: work.id, workTitle: chatTitle(work), row })),
    );
    const askCount = askRows.length > 0 ? askRows.length : pendingAsk;
    const todoCount = askCount + pendingAccept.length;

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

    const acceptItem = (key: string, workId: string, workitemId: string): Promise<void> =>
        act(key, () => diy.workItems.accept(workId, workitemId));

    const rejectItem = (key: string, workId: string, workitemId: string, reason?: string): Promise<void> =>
        act(key, () => diy.workItems.reject(workId, workitemId, reason)).then(() => {
            setRejectKey(null);
            setRejectText('');
        });

    // 点 worker 条目 / 蜂窝绿格 → 导航到 `/chat/<sessionId>`（worker 会话有独立地址，可分享 / 刷新 / 后退）
    const openWorkerByLease = React.useCallback((lease: WorkerLease): void => {
        if (lease.sessionId === undefined || lease.sessionId === '') return;
        void openLinkedChat(lease.sessionId);
    }, []);
    // 侧栏蜂窝绿格点击（diy:open-worker）的全页面监听已提到壳层（workView.ts 的 useGlobalOpenWorker）——
    // 这里不再重复接（只在项目页挂载时能听 → 别页点了没反应）。

    // 无 WorkItem 的旧 Work（历史任务）：区分显示、默认收起来（不画 0/0 空进度条）
    const activeWorks = mine.filter((work) => {
        const summary = summaries[work.id];
        return summary === undefined || summary.total > 0;
    });
    const legacyWorks = mine.filter((work) => {
        const summary = summaries[work.id];
        return summary !== undefined && summary.total === 0;
    });
    // 这一房全部 worker 租约（subbot 会话入口）：active 在前、新的在前
    const workerRows = React.useMemo(() => {
        const rows: Array<{ lease: WorkerLease; workId: string; workTitle: string; itemLabel: string }> = [];
        for (const work of mine) {
            const summary = summaries[work.id];
            if (summary === undefined) continue;
            for (const lease of summary.leases) {
                const item = lease.workitemId == null ? undefined : summary.items.find((row) => row.id === lease.workitemId);
                rows.push({
                    lease,
                    workId: work.id,
                    workTitle: chatTitle(work),
                    itemLabel:
                        lease.workitemId == null
                            ? '整 Work'
                            : item === undefined
                              ? lease.workitemId
                              : `#${item.number ?? '?'} ${shortText(item.workitem, 32)}`,
                });
            }
        }
        rows.sort(
            (a, b) =>
                (a.lease.status === 'active' ? 0 : 1) - (b.lease.status === 'active' ? 0 : 1) ||
                (b.lease.createdAt ?? 0) - (a.lease.createdAt ?? 0),
        );
        return rows;
    }, [mine, summaries]);

    const openDetail = (workId: string, workTitle: string, row: WorkItemRow): void => {
        setDetail({
            workId,
            workTitle,
            workitemId: row.id,
            label: `#${row.number ?? '?'} ${shortText(row.workitem, 28)}`,
        });
    };

    const rejectControls = (key: string, workId: string, workitemId: string): React.JSX.Element => {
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
                    onClick={() => void rejectItem(key, workId, workitemId, rejectText.trim() || undefined)}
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
                onClick={() => {
                    if (activeWorkerSessionId !== null) {
                        navigate(addressOf('project', chat.id.replace(/^proj:/, '')));
                    }
                }}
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

            <div className="mt-2 font-medium">Worker 会话 ({workerRows.length})</div>
            {workerRows.length === 0 ? (
                <div className="text-muted-foreground">（没有 subbot / worker）</div>
            ) : (
                workerRows.map(({ lease, workId, workTitle, itemLabel }) => {
                    const canOpen = lease.sessionId !== undefined && lease.sessionId !== '';
                    const active = lease.status === 'active';
                    const body = (
                        <>
                            <span className={`shrink-0 ${active ? 'text-emerald-500' : 'text-muted-foreground'}`}>
                                {active ? '●' : '○'}
                            </span>
                            <span className="min-w-0 flex-1 break-words">
                                {shortText(workTitle, 14)} · {itemLabel}
                            </span>
                            <span className="shrink-0 text-muted-foreground">{leaseStatusLabel(lease.status)}</span>
                        </>
                    );
                    return canOpen ? (
                        <button
                            key={lease.id}
                            type="button"
                            data-worker-entry={lease.id}
                            data-worker-whole={lease.workitemId == null ? 'true' : 'false'}
                            title={`打开 worker 会话（${leaseStatusLabel(lease.status)}）`}
                            className="flex min-w-0 items-start gap-1.5 rounded-md border border-border px-2 py-1 text-left hover:bg-accent"
                            onClick={() => openWorkerByLease({ ...lease, workId })}
                        >
                            {body}
                        </button>
                    ) : (
                        <div
                            key={lease.id}
                            data-worker-entry={lease.id}
                            data-worker-whole={lease.workitemId == null ? 'true' : 'false'}
                            title={leaseStatusLabel(lease.status)}
                            className="flex min-w-0 items-start gap-1.5 rounded-md border border-border px-2 py-1"
                        >
                            {body}
                        </div>
                    );
                })
            )}

            <div className="mt-2 font-medium">待我处理 ({todoCount})</div>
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
            {pendingAccept.map(({ workId, workTitle, row }) => {
                const rowKey = `${workId}:${row.id}`;
                const busy = busyKey === rowKey;
                const error = rowErrors[rowKey];
                return (
                    <div
                        key={`todo-${rowKey}`}
                        className="flex flex-col gap-1 rounded-md border border-border px-2 py-1"
                        data-todo-workitem={rowKey}
                    >
                        <button
                            type="button"
                            data-todo-open-detail={rowKey}
                            title="点开看这条 WorkItem 全文 / deliverable / receipt"
                            className="flex min-w-0 gap-1.5 rounded px-0.5 text-left hover:bg-accent"
                            onClick={() => openDetail(workId, workTitle, row)}
                        >
                            <span className="shrink-0 text-amber-500">◐</span>
                            <span className="min-w-0 break-words">
                                待验收：{shortText(workTitle, 16)} · #{row.number ?? '?'} {shortText(row.workitem, 28)}
                            </span>
                        </button>
                        {rejectKey === rowKey ? (
                            rejectControls(rowKey, workId, row.id)
                        ) : (
                            <div className="flex items-center gap-1.5 pl-3.5">
                                <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    data-todo-accept
                                    title="验收这条 WorkItem（done → closed）"
                                    onClick={() => void acceptItem(rowKey, workId, row.id)}
                                >
                                    {busy ? '验收中…' : '验收'}
                                </Button>
                                <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    data-todo-reject
                                    title="打回这条 WorkItem（回 open，原因写 journal）"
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

            <div className="mt-2 font-medium">Works ({activeWorks.length})</div>
            {activeWorks.length === 0 ? <div className="text-muted-foreground">（没有进行中的 Work）</div> : null}
            {activeWorks.map((work) => {
                const loaded = summaries[work.id];
                const summary = loaded ?? EMPTY_SUMMARY;
                const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
                const number = (work as unknown as { number?: number }).number;
                // 整 Work worker（u78）：挂在 Work 一级（不属于某条 WorkItem）；active 在前
                const wholeLeases = summary.leases
                    .filter((lease) => lease.workitemId === null)
                    .sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1));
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
                            {loaded === undefined ? (
                                <div className="text-muted-foreground">读取中…</div>
                            ) : (
                                <>
                                    <div className="text-muted-foreground">
                                        {summary.finished}/{summary.total} 条 WorkItem
                                    </div>
                                    <div className="h-1 overflow-hidden rounded bg-muted">
                                        <div className="h-1 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                                    </div>
                                </>
                            )}
                        </button>
                        {wholeLeases.map((lease) => {
                            const active = lease.status === 'active';
                            const canOpen = lease.sessionId !== undefined && lease.sessionId !== '';
                            const activeRow = canOpen && lease.sessionId === activeWorkerSessionId;
                            const body = (
                                <>
                                    <span
                                        className={`shrink-0 ${active ? 'text-emerald-500' : 'text-muted-foreground'}`}
                                    >
                                        {active ? '●' : '○'}
                                    </span>
                                    <span className="shrink-0 rounded-full border border-border px-1.5 text-muted-foreground">
                                        整 Work worker
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                                        {leaseStatusLabel(lease.status)}
                                    </span>
                                </>
                            );
                            return canOpen ? (
                                <button
                                    key={lease.id}
                                    type="button"
                                    data-work-whole-worker={work.id}
                                    title={`打开整 Work worker 会话（${leaseStatusLabel(lease.status)}）`}
                                    className={`flex min-w-0 items-center gap-1.5 border-t border-border px-2 py-1 text-left hover:bg-accent ${
                                        activeRow ? 'bg-accent ring-1 ring-sky-400' : ''
                                    }`}
                                    onClick={() => openWorkerByLease({ ...lease, workId: work.id })}
                                >
                                    {body}
                                </button>
                            ) : (
                                <div
                                    key={lease.id}
                                    data-work-whole-worker={work.id}
                                    title={leaseStatusLabel(lease.status)}
                                    className="flex min-w-0 items-center gap-1.5 border-t border-border px-2 py-1"
                                >
                                    {body}
                                </div>
                            );
                        })}
                        <ul
                            className="flex flex-col gap-0.5 border-t border-border px-2 py-1"
                            data-work-items={work.id}
                        >
                            {summary.items.length === 0 && loaded === undefined ? (
                                <li className="text-muted-foreground">读取中…</li>
                            ) : null}
                            {summary.items.length === 0 && loaded !== undefined ? (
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
                                            <div className="flex min-w-0 items-start gap-1">
                                                <button
                                                    type="button"
                                                    data-workitem-worker={rowKey}
                                                    title={`打开 worker 会话（${leaseStatusLabel(lease.status)}）`}
                                                    className={`flex min-w-0 flex-1 items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent ${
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
                                                <button
                                                    type="button"
                                                    data-workitem-detail={rowKey}
                                                    title="点开看这条 WorkItem 全文 / deliverable / receipt"
                                                    className="shrink-0 rounded px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                                                    onClick={() => openDetail(work.id, chatTitle(work), row)}
                                                >
                                                    详情
                                                </button>
                                            </div>
                                        ) : (
                                            <button
                                                type="button"
                                                data-workitem-detail={rowKey}
                                                title="点开看这条 WorkItem 全文 / deliverable / receipt"
                                                className="flex w-full min-w-0 items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent"
                                                onClick={() => openDetail(work.id, chatTitle(work), row)}
                                            >
                                                {body}
                                            </button>
                                        )}
                                        {row.status === 'done' ? (
                                            <div className="flex flex-col gap-0.5 pl-4">
                                                {rejectKey === rowKey ? (
                                                    rejectControls(rowKey, work.id, row.id)
                                                ) : (
                                                    <div className="flex items-center gap-1">
                                                        <Button
                                                            size="xs"
                                                            variant="outline"
                                                            disabled={busy}
                                                            data-workitem-accept={rowKey}
                                                            onClick={() => void acceptItem(rowKey, work.id, row.id)}
                                                        >
                                                            验收
                                                        </Button>
                                                        <Button
                                                            size="xs"
                                                            variant="ghost"
                                                            disabled={busy}
                                                            data-workitem-reject={rowKey}
                                                            onClick={() => {
                                                                setRejectKey(rowKey);
                                                                setRejectText('');
                                                            }}
                                                        >
                                                            打回
                                                        </Button>
                                                    </div>
                                                )}
                                            </div>
                                        ) : null}
                                        {rowErrors[rowKey] === undefined ? null : (
                                            <div className="break-words pl-4 text-destructive">{rowErrors[rowKey]}</div>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </div>
                );
            })}

            {legacyWorks.length > 0 ? (
                <div className="mt-2" data-legacy-works>
                    <button
                        type="button"
                        data-legacy-toggle
                        title="没有 WorkItem 的旧 Work（历史任务）—— 点开/收起"
                        className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent"
                        onClick={() => setLegacyOpen((open) => !open)}
                    >
                        <span className="shrink-0">{legacyOpen ? '▾' : '▸'}</span>
                        <span className="min-w-0 flex-1">历史任务（无 WorkItem）({legacyWorks.length})</span>
                    </button>
                    {legacyOpen
                        ? legacyWorks.map((work) => {
                              const number = (work as unknown as { number?: number }).number;
                              return (
                                  <button
                                      key={work.id}
                                      type="button"
                                      data-legacy-work={work.id}
                                      title="聚焦这个历史 Work"
                                      className="flex w-full min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left text-muted-foreground hover:bg-accent"
                                      onClick={() => void openWork(work.id)}
                                  >
                                      <span className="shrink-0 tabular-nums">
                                          #{typeof number === 'number' ? number : '?'}
                                      </span>
                                      <span className="min-w-0 flex-1 truncate">{chatTitle(work)}</span>
                                      <span className="shrink-0 rounded-full border border-border px-1.5">
                                          历史任务
                                      </span>
                                      <span className="shrink-0">{work.status === 'closed' ? 'closed' : 'open'}</span>
                                  </button>
                              );
                          })
                        : null}
                </div>
            ) : null}

            {detail !== null ? <WorkItemDetailDialog target={detail} onClose={() => setDetail(null)} /> : null}
        </div>
    );
}
