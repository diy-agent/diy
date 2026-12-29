// BotSideColumn.tsx —— 项目页左栏「工作」视图（批 15 / lab，u62 + u63；u74 改 Work 级验收；u78 租约/工作全按 Work 级）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · Worker 会话：该 bot 下所有 Work 的 worker 租约（u78：租约是 Work 级，一个 Work 一个 worker），
//     点开走普通 worker 会话页 `/chat/<sessionId>`；
//   · 待我处理：待答提问（点 → 跳 AskCard）+ 待验收 **Work**（有 WorkItem 且全部 done/closed 的
//     open Work；Work 级「验收 / 打回」，u74）；
//   · Works：每张 Work 卡片内直接列出它的 WorkItem 列表；整 Work worker 挂在卡片头下一行
//     （点开 worker 会话）；全 done/closed 的 open Work 卡上也有 Work 级「验收 / 打回」；
//     点条目 → 看 WorkItem 详情（全文 / deliverable / receipt）；
//     卡片头显示「x 分钟前活动」（u81 Work 最后活动时间：只读展示，不做门禁）；
//   · 历史工作（closed Work + 无 WorkItem 的旧 Work）统一收进折叠区，默认收起（u75 / #262）：
//     主视图只显示进行中 Work；Worker 会话每个进行中 Work 最多一条（当前/最新租约，active 优先）；
//     历史工作的 worker 会话在展开后仍可点开（#262）。
// 2026-12-28 u80：取消「聚焦 Work」—— 点 Work 不再聚焦（无 tasks.focus）。
//
// 与 ChatBody 的联动走 `workView.ts` 的模块级小 store（左栏现在挂在项目页 viewset 里）。
import * as React from 'react';

import { Button, Input } from '@diy-agent/ui-shadcn';
import {
    BotAvatar,
    addressOf,
    chatTitle,
    diy,
    formatAtAbsolute,
    formatWorkActivity,
    navigate,
    openLinkedChat,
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

/** Work 行里带的最后活动时刻（tasks.list 投影字段） */
function workActivityAtOf(work: Chat): number | undefined {
    const at = (work as unknown as Record<string, unknown>)['lastActivityAt'];
    return typeof at === 'number' ? at : undefined;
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

/**
 * 一个 Work 的当前/最新租约（#262）：active 优先，否则按 fencingToken 最新（再按 createdAt）。
 * 「Worker 会话」每个进行中 Work 只列这一条，不再把历史租约全部摊开。
 */
export function currentLeaseOf(leases: WorkerLease[]): WorkerLease | undefined {
    if (leases.length === 0) return undefined;
    const active = leases.filter((lease) => lease.status === 'active');
    const pool = active.length > 0 ? active : leases;
    return pool
        .slice()
        .sort(
            (a, b) =>
                (b.fencingToken ?? 0) - (a.fencingToken ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0),
        )[0];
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

/**
 * 每个 Work 的 WorkItem 清单 + worker 租约。
 *
 * 两个**批量**口（#263）：账本一次 `workItems.boards(ids)`，租约一次 `workerLeases.list({ activity: false })`
 * （左栏只用租约行，不画蜂窝状态）。以前逐 Work 各发两条 RPC：135 个 Work 的项目一打开
 * 就是 270 条并发 RPC × 每条 4+ 次 store 往返 → 单进程 store-worker 被排满，页面与其它请求一起卡十几秒。
 */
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
        void Promise.all([diy.workItems.boards(ids), diy.workerLeases.list({ activity: false })])
            .then(([boardsRes, leaseRes]) => {
                const boards = (boardsRes.boards ?? {}) as Record<string, { rows?: WorkItemRow[] }>;
                const leasesByWork = new Map<string, WorkerLease[]>();
                for (const lease of (leaseRes.leases ?? []) as unknown as WorkerLease[]) {
                    const workId = lease.workId;
                    if (workId === undefined || workId === '') continue;
                    const list = leasesByWork.get(workId) ?? [];
                    list.push(lease);
                    leasesByWork.set(workId, list);
                }
                const entries = ids.map((id): [string, WorkSummary] => {
                    const rows = (boards[id]?.rows ?? []) as WorkItemRow[];
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    return [
                        id,
                        { total: rows.length, finished, items: rows, leases: leasesByWork.get(id) ?? [] },
                    ];
                });
                if (alive) setMap(Object.fromEntries(entries));
            })
            .catch(() => {
                if (alive) setMap(Object.fromEntries(ids.map((id): [string, WorkSummary] => [id, EMPTY_SUMMARY])));
            });
        return () => {
            alive = false;
        };
    }, [key, tick]);
    return { map, reload };
}

/** 项目页左栏「工作」视图：dir bot 头像入口 + Worker 会话 + 待我处理 + Works 卡片 */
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
    const [historyOpen, setHistoryOpen] = React.useState(false);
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

    // 点 worker 条目 / 蜂窝格子 → 导航到 `/chat/<sessionId>`（worker 会话有独立地址，可分享 / 刷新 / 后退）
    const openWorkerByLease = React.useCallback((lease: WorkerLease): void => {
        if (lease.sessionId === undefined || lease.sessionId === '') return;
        void openLinkedChat(lease.sessionId);
    }, []);

    // 进行中 Work = open 且有 WorkItem（或还在读取）；closed / 无 WorkItem 的旧 Work 进「历史工作」（#262）
    const activeWorks = mine.filter((work) => {
        if (work.status === 'closed') return false;
        const summary = summaries[work.id];
        return summary === undefined || summary.total > 0;
    });
    const legacyWorks = mine.filter((work) => {
        if (work.status === 'closed') return false;
        const summary = summaries[work.id];
        return summary !== undefined && summary.total === 0;
    });
    const historyWorks = React.useMemo(() => {
        const rows = [...mine.filter((work) => work.status === 'closed'), ...legacyWorks];
        return rows.sort(
            (a, b) => (workActivityAtOf(b) ?? 0) - (workActivityAtOf(a) ?? 0),
        );
    }, [mine, legacyWorks]);
    // 进行中 Work 的 worker 会话（u78：Work 级租约 —— 一条租约 = 一个 Work 的 worker 会话）：
    // 每个 Work 只列当前/最新一条（#262），active 在前、新的在前
    const workerRows = React.useMemo(() => {
        const rows: Array<{ lease: WorkerLease; workId: string; workTitle: string }> = [];
        for (const work of activeWorks) {
            const summary = summaries[work.id];
            if (summary === undefined) continue;
            const lease = currentLeaseOf(summary.leases);
            if (lease === undefined) continue;
            rows.push({ lease, workId: work.id, workTitle: chatTitle(work) });
        }
        rows.sort(
            (a, b) =>
                (a.lease.status === 'active' ? 0 : 1) - (b.lease.status === 'active' ? 0 : 1) ||
                (b.lease.createdAt ?? 0) - (a.lease.createdAt ?? 0),
        );
        return rows;
    }, [activeWorks, summaries]);

    const openDetail = (workId: string, workTitle: string, row: WorkItemRow): void => {
        setDetail({
            workId,
            workTitle,
            workitemId: row.id,
            label: `#${row.number ?? '?'} ${shortText(row.workitem, 28)}`,
        });
    };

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
                workerRows.map(({ lease, workId, workTitle }) => {
                    const canOpen = lease.sessionId !== undefined && lease.sessionId !== '';
                    const active = lease.status === 'active';
                    const activeRow = canOpen && lease.sessionId === activeWorkerSessionId;
                    const body = (
                        <>
                            <span className={`shrink-0 ${active ? 'text-emerald-500' : 'text-muted-foreground'}`}>
                                {active ? '●' : '○'}
                            </span>
                            <span className="min-w-0 flex-1 break-words">{shortText(workTitle, 24)}</span>
                            <span className="shrink-0 text-muted-foreground">
                                {leaseStatusLabel(lease.status)}
                            </span>
                        </>
                    );
                    return canOpen ? (
                        <button
                            key={lease.id}
                            type="button"
                            data-worker-entry={lease.id}
                            title={`打开 worker 会话（${leaseStatusLabel(lease.status)}）`}
                            className={`flex min-w-0 items-start gap-1.5 rounded-md border border-border px-2 py-1 text-left hover:bg-accent ${
                                activeRow ? 'bg-accent ring-1 ring-sky-400' : ''
                            }`}
                            onClick={() => openWorkerByLease({ ...lease, workId })}
                        >
                            {body}
                        </button>
                    ) : (
                        <div
                            key={lease.id}
                            data-worker-entry={lease.id}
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
                        <div className="flex min-w-0 gap-1.5">
                            <span className="shrink-0 text-amber-500">◐</span>
                            <span className="min-w-0 break-words">
                                待验收：{shortText(chatTitle(work), 18)} · #{typeof number === 'number' ? number : '?'}{' '}
                                （{summary.finished}/{summary.total} 条）
                            </span>
                        </div>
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

            <div className="mt-2 font-medium">Works ({activeWorks.length})</div>
            {activeWorks.length === 0 ? (
                <div className="text-muted-foreground">（没有进行中的 Work）</div>
            ) : null}
            {activeWorks.map((work) => {
                const loaded = summaries[work.id];
                const summary = loaded ?? EMPTY_SUMMARY;
                const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
                const number = (work as unknown as { number?: number }).number;
                const activityAt = workActivityAtOf(work);
                const activityText = formatWorkActivity(activityAt, Date.now());
                const cardKey = `card:${work.id}`;
                const cardBusy = busyKey === cardKey;
                const readyForAccept =
                    work.status !== 'closed' &&
                    summary.items.length > 0 &&
                    summary.items.every((row) => row.status === 'done' || row.status === 'closed');
                // 整 Work worker（u78：租约是 Work 级，挂在 Work 一级）；只列当前/最新一条（#262）
                const workLease = currentLeaseOf(summary.leases);
                return (
                    <div
                        key={work.id}
                        className="flex flex-col rounded-md border border-border"
                        data-work-card-wrap={work.id}
                    >
                        <div
                            data-work-card={work.id}
                            className="flex flex-col gap-1 rounded-md px-2 py-1.5 text-left"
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
                                    <div className="flex items-center gap-1.5 text-muted-foreground">
                                        <span>
                                            {summary.finished}/{summary.total} 条 WorkItem
                                        </span>
                                        {activityText === undefined ? null : (
                                            <span
                                                className="ml-auto shrink-0"
                                                data-work-activity={work.id}
                                                title={formatAtAbsolute(activityAt)}
                                            >
                                                {activityText}
                                            </span>
                                        )}
                                    </div>
                                    <div className="h-1 overflow-hidden rounded bg-muted">
                                        <div className="h-1 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                                    </div>
                                </>
                            )}
                        </div>
                        {workLease === undefined
                            ? null
                            : (() => {
                                  const lease = workLease;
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
                                          <span className="min-w-0 flex-1 truncate text-muted-foreground">
                                              worker · {leaseStatusLabel(lease.status)}
                                          </span>
                                      </>
                                  );
                                  return canOpen ? (
                                      <button
                                          key={lease.id}
                                          type="button"
                                          data-work-worker={work.id}
                                          title={`打开这个 Work 的 worker 会话（${leaseStatusLabel(lease.status)}）`}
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
                                          data-work-worker={work.id}
                                          title={leaseStatusLabel(lease.status)}
                                          className="flex min-w-0 items-center gap-1.5 border-t border-border px-2 py-1"
                                      >
                                          {body}
                                      </div>
                                  );
                              })()}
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
                            {summary.items.length === 0 && loaded === undefined ? (
                                <li className="text-muted-foreground">读取中…</li>
                            ) : null}
                            {summary.items.length === 0 && loaded !== undefined ? (
                                <li className="text-muted-foreground">（没有 WorkItem）</li>
                            ) : null}
                            {summary.items.map((row) => {
                                const rowKey = `${work.id}:${row.id}`;
                                return (
                                    <li key={row.id} className="min-w-0" data-workitem={rowKey}>
                                        <button
                                            type="button"
                                            data-workitem-detail={rowKey}
                                            title="点开看这条 WorkItem 全文 / deliverable / receipt"
                                            className="flex w-full min-w-0 items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent"
                                            onClick={() => openDetail(work.id, chatTitle(work), row)}
                                        >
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
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    </div>
                );
            })}

            {historyWorks.length > 0 ? (
                <div className="mt-2" data-history-works>
                    <button
                        type="button"
                        data-history-toggle
                        title="历史工作（closed Work + 无 WorkItem 的旧 Work）—— 点开/收起"
                        className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent"
                        onClick={() => setHistoryOpen((open) => !open)}
                    >
                        <span className="shrink-0">{historyOpen ? '▾' : '▸'}</span>
                        <span className="min-w-0 flex-1">历史工作 ({historyWorks.length})</span>
                    </button>
                    {historyOpen
                        ? historyWorks.map((work) => {
                              const number = (work as unknown as { number?: number }).number;
                              const activityAt = workActivityAtOf(work);
                              const activityText = formatWorkActivity(activityAt, Date.now());
                              const summary = summaries[work.id];
                              const isLegacy = work.status !== 'closed' && summary?.total === 0;
                              const leases = (summary?.leases ?? [])
                                  .slice()
                                  .sort(
                                      (a, b) =>
                                          (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) ||
                                          (b.createdAt ?? 0) - (a.createdAt ?? 0),
                                  );
                              return (
                                  <div key={work.id} className="min-w-0" data-history-work={work.id}>
                                      <div className="flex w-full min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left text-muted-foreground">
                                          <span className="shrink-0 tabular-nums">
                                              #{typeof number === 'number' ? number : '?'}
                                          </span>
                                          <span className="min-w-0 flex-1 truncate">{chatTitle(work)}</span>
                                          {activityText === undefined ? null : (
                                              <span className="shrink-0" title={formatAtAbsolute(activityAt)}>
                                                  {activityText}
                                              </span>
                                          )}
                                          {isLegacy ? (
                                              <span className="shrink-0 rounded-full border border-border px-1.5">
                                                  历史任务
                                              </span>
                                          ) : null}
                                          <span className="shrink-0">
                                              {work.status === 'closed' ? 'closed' : 'open'}
                                          </span>
                                      </div>
                                      {leases.map((lease) => {
                                          const active = lease.status === 'active';
                                          const canOpen =
                                              lease.sessionId !== undefined && lease.sessionId !== '';
                                          const activeRow =
                                              canOpen && lease.sessionId === activeWorkerSessionId;
                                          const body = (
                                              <>
                                                  <span
                                                      className={`shrink-0 ${active ? 'text-emerald-500' : 'text-muted-foreground'}`}
                                                  >
                                                      {active ? '●' : '○'}
                                                  </span>
                                                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                                                      worker · {leaseStatusLabel(lease.status)}
                                                  </span>
                                              </>
                                          );
                                          return canOpen ? (
                                              <button
                                                  key={lease.id}
                                                  type="button"
                                                  data-history-worker={lease.id}
                                                  title={`打开历史 worker 会话（${leaseStatusLabel(lease.status)}）`}
                                                  className={`flex w-full min-w-0 items-center gap-1.5 rounded px-3 py-1 text-left text-muted-foreground hover:bg-accent ${
                                                      activeRow ? 'bg-accent ring-1 ring-sky-400' : ''
                                                  }`}
                                                  onClick={() => openWorkerByLease({ ...lease, workId: work.id })}
                                              >
                                                  {body}
                                              </button>
                                          ) : (
                                              <div
                                                  key={lease.id}
                                                  data-history-worker={lease.id}
                                                  title={leaseStatusLabel(lease.status)}
                                                  className="flex w-full min-w-0 items-center gap-1.5 px-3 py-1 text-muted-foreground"
                                              >
                                                  {body}
                                              </div>
                                          );
                                      })}
                                  </div>
                              );
                          })
                        : null}
                </div>
            ) : null}

            {detail !== null ? (
                <WorkItemDetailDialog target={detail} onClose={() => setDetail(null)} />
            ) : null}
        </div>
    );
}
