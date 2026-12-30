// BotSideColumn.tsx —— 项目页左栏「工作」视图（批 15 / lab，u62 + u63；u74 改 Work 级验收；u78 租约/工作全按 Work 级）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · 待我处理：待答提问（点 → 跳 AskCard）+ 待验收 **Work**（有 WorkItem 且全部 done/closed 的
//     open Work；Work 级「验收 / 打回」，u74）。待验收行显示**完整标题**（不截断，#267）：
//     点标题 → 展开并定位到该 Work 卡片（高亮）；带 worker 的另有「去 worker」一键导航；
//   · Works（#267 一体化：Work 是唯一主列表，worker 融进它的 Work 卡片，不再有独立的「Worker 会话」区块）：
//     卡片头 = 折角 + #号 + Work 标题（不截断）+ 状态 + 进度 + 活动时间；点卡片头展开/收起。
//     默认展开 = 可验收 或 有 active 租约，其余收起；收起只露摘要行，展开显示
//     worker 行（当前/最新租约，点开 worker 会话）+ 验收/打回 + WorkItem 列表（点条目看详情）；
//   · 历史工作（closed Work + 无 WorkItem 的旧 Work）统一收进折叠区，默认收起（u75 / #262）：
//     主视图只显示进行中 Work；worker 每个进行中 Work 最多一条（当前/最新租约，active 优先）；
//     历史工作的 worker 会话在展开后仍可点开（#262）。
// 2026-12-28 u80：取消「聚焦 Work」—— 点 Work 不再聚焦（无 works.focus）。
//
// 与 ChatBody 的联动走 `workView.ts` 的模块级小 store（左栏现在挂在项目页 viewset 里）。
import * as React from 'react';

import { Badge, Button, Input } from '@diy-agent/ui-shadcn';
import { workItemPriorityRank, type WorkItemPriority } from '@diy-agent/protocol';
import type { WorkEventRow, WorkReviewState, WorkStepRow } from '@diy-agent/chat-transport-rpc';
import {
    BotAvatar,
    PriorityBadge,
    actions,
    addressOf,
    chatTitle,
    diy,
    formatAtAbsolute,
    formatWorkActivity,
    navigate,
    openLinkedChat,
    useBots,
    useConversationOf,
    useLedgerChange,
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
    /** 优先级（P0 最高…）；没有这个键 = 未设（2026-12-30 Work #278） */
    priority?: WorkItemPriority;
};

function shortText(text: string | undefined, max = 40): string {
    const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** Work 行里带的最后活动时刻（works.list 投影字段） */
function workActivityAtOf(work: Chat): number | undefined {
    const at = (work as unknown as Record<string, unknown>)['lastActivityAt'];
    return typeof at === 'number' ? at : undefined;
}

/** Work 行里带的优先级（works.list 投影字段：WorkItems 最大优先级） */
function workPriorityOfRow(work: Chat): WorkItemPriority | undefined {
    const p = (work as unknown as Record<string, unknown>)['priority'];
    return p === 'P0' || p === 'P1' || p === 'P2' || p === 'P3' ? p : undefined;
}

const STATUS_TONE: Record<string, string> = {
    open: 'text-amber-500',
    done: 'text-emerald-500',
    closed: 'text-muted-foreground',
};

/** Work 评审态六档文案（Work #281：review_state 并回 Work 行） */
export const REVIEW_STATE_LABEL: Record<WorkReviewState, string> = {
    not_requested: '未请审',
    pending: '待审',
    approved: '已通过',
    rejected: '已打回',
    merged: '已合入',
    abandoned: '已放弃',
};

/**
 * 评审态的墨色（design.md 状态色只有四档）：待审 sky（人在等你）、
 * 通过 / 合入 emerald、打回 destructive，其余用 muted 浓淡（不上新颜色）。
 */
const REVIEW_STATE_TONE: Record<WorkReviewState, string> = {
    not_requested: 'text-muted-foreground',
    pending: 'text-sky-500',
    approved: 'text-emerald-500',
    rejected: 'text-destructive',
    merged: 'text-emerald-500',
    abandoned: 'text-muted-foreground',
};

/** Work 行里带的评审态（works.list 投影字段；缺键 / 不认识的值按 not_requested） */
export function workReviewStateOf(work: Chat): WorkReviewState {
    const value = (work as unknown as Record<string, unknown>)['reviewState'];
    return typeof value === 'string' && value in REVIEW_STATE_LABEL ? (value as WorkReviewState) : 'not_requested';
}

function ReviewStateBadge({ state }: { state: WorkReviewState }): React.JSX.Element {
    return (
        <Badge
            variant="outline"
            data-work-review-state={state}
            title={`Work 评审态：${REVIEW_STATE_LABEL[state]}（${state}）`}
            className={`shrink-0 ${REVIEW_STATE_TONE[state]}`}
        >
            {REVIEW_STATE_LABEL[state]}
        </Badge>
    );
}

/**
 * Work 的执行者（1:1；Work #281）：状态 / fencing token / 心跳与过期时刻 / worker 会话 id。
 * 优先读 Work 行上的执行者列（新模型真源），缺了退回 `worksWorker.list` 的行（老服务端 / 未加载）。
 */
export type WorkExecutor = {
    sessionId: string;
    workerBotId?: string;
    fencingToken?: number;
    status?: string;
    heartbeatAt?: number;
    expiresAt?: number;
    startedAt?: number;
};

export function workExecutorOf(work: Chat, lease: WorkerLease | undefined): WorkExecutor | undefined {
    const row = work as unknown as Record<string, unknown>;
    const rowText = (key: string): string | undefined => {
        const value = row[key];
        return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const rowNumber = (key: string): number | undefined => {
        const value = row[key];
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    };
    const sessionId = rowText('workerSessionId') ?? lease?.sessionId;
    if (sessionId === undefined) return undefined;
    const status = rowText('workerStatus') ?? lease?.status;
    const fencingToken = rowNumber('fencingToken') ?? lease?.fencingToken;
    const heartbeatAt = rowNumber('workerHeartbeatAt') ?? lease?.heartbeatAt;
    const expiresAt = rowNumber('workerExpiresAt') ?? lease?.expiresAt;
    const startedAt = rowNumber('workerStartedAt') ?? lease?.startedAt;
    const workerBotId = rowText('workerBotId') ?? lease?.workerBotId;
    return {
        sessionId,
        ...(workerBotId === undefined ? {} : { workerBotId }),
        ...(status === undefined ? {} : { status }),
        ...(fencingToken === undefined ? {} : { fencingToken }),
        ...(heartbeatAt === undefined ? {} : { heartbeatAt }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(startedAt === undefined ? {} : { startedAt }),
    };
}

/** work_events 的 kind → 中文一句话（认不得的原样显 kind） */
const WORK_EVENT_LABEL: Record<string, string> = {
    worker_assigned: '派执行者',
    worker_released: '执行者释放',
    worker_expired: '执行者过期',
    worker_revoked: '执行者回收',
    'review-request': '请审',
    'review-approved': '复核通过',
    reject: '打回',
    'merge-authorized': '授权合入',
    merged: '已合入',
    blocked: '阻塞',
    settled: '已结算',
    failed: '失败',
    stopped: '已停止',
    reclaimed: '已回收',
};

function workEventKindLabel(kind: string): string {
    return WORK_EVENT_LABEL[kind] ?? kind;
}

/** 事件 data 的一行摘要（JSON；空对象 / null 不出） */
function workEventDataSummary(data: Record<string, unknown> | null): string | undefined {
    if (data === null) return undefined;
    if (Object.keys(data).length === 0) return undefined;
    return shortText(JSON.stringify(data), 64);
}

/**
 * 一个 Work 的 work_events（展开才拉：`works.events`，按 seq 正序）。
 * 每条显示时间 / kind / actor / attempt / data 摘要（当前态在 Work 行上，这里只是历史）。
 */
function WorkEventsSection({
    workId,
    tick,
    bots,
}: {
    workId: string;
    tick: number;
    bots: Record<string, { name?: string }>;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [events, setEvents] = React.useState<WorkEventRow[] | undefined>(undefined);
    React.useEffect(() => {
        if (!open) return;
        let alive = true;
        setLoading(true);
        setError(undefined);
        void diy.works
            .events(workId)
            .then((res) => {
                if (!alive) return;
                setEvents(res.events ?? []);
                setLoading(false);
            })
            .catch((cause: unknown) => {
                if (!alive) return;
                setError(cause instanceof Error ? cause.message : String(cause));
                setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [open, workId, tick]);
    return (
        <div className="flex flex-col gap-0.5 border-t border-border px-2 py-1" data-work-events={workId}>
            <button
                type="button"
                data-work-events-toggle={workId}
                aria-expanded={open}
                title="展开这个 Work 的事件（work_events：执行者节点 / 评审回执 / 工作流阶段）"
                className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-accent"
                onClick={() => setOpen((value) => !value)}
            >
                <span className="shrink-0 text-muted-foreground">{open ? '▾' : '▸'}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">
                    事件{events === undefined ? '' : ` (${events.length})`}
                </span>
            </button>
            {!open ? null : loading && events === undefined ? (
                <div className="px-1 text-muted-foreground">读取中…</div>
            ) : error !== undefined ? (
                <div className="break-words px-1 text-destructive">{error}</div>
            ) : (events ?? []).length === 0 ? (
                <div className="px-1 text-muted-foreground">（没有事件）</div>
            ) : (
                <ul className="flex flex-col gap-0.5" data-work-event-list={workId}>
                    {(events ?? []).map((event) => {
                        const at = formatAtAbsolute(event.at);
                        const atText = at === undefined || at === '' ? '—' : at;
                        const actorName = event.actor === null ? undefined : (bots[event.actor]?.name ?? event.actor);
                        const summary = workEventDataSummary(event.data);
                        return (
                            <li
                                key={event.seq}
                                data-work-event={event.seq}
                                data-work-event-kind={event.kind}
                                className="flex min-w-0 flex-col gap-0.5 rounded px-1 py-0.5"
                            >
                                <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="shrink-0 tabular-nums text-muted-foreground">{atText}</span>
                                    <span className="shrink-0 font-medium" title={workEventKindLabel(event.kind)}>
                                        {event.kind}
                                    </span>
                                    <span
                                        className="min-w-0 flex-1 truncate text-muted-foreground"
                                        title={actorName}
                                        data-work-event-actor
                                    >
                                        {actorName ?? '—'}
                                    </span>
                                    {event.attempt > 0 ? (
                                        <span
                                            className="shrink-0 tabular-nums text-muted-foreground"
                                            title={`第 ${String(event.attempt)} 次执行（fencing token）`}
                                        >
                                            #{event.attempt}
                                        </span>
                                    ) : null}
                                </div>
                                {summary === undefined ? null : (
                                    <div className="min-w-0 break-all text-muted-foreground">{summary}</div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}

const WORK_STEP_STATUS_LABEL: Record<string, string> = {
    open: '待做',
    waiting: '等回执',
    done: '完成',
    cancelled: '已取消',
};

const WORK_STEP_STATUS_TONE: Record<string, string> = {
    open: 'text-muted-foreground',
    waiting: 'text-amber-500',
    done: 'text-emerald-500',
    cancelled: 'text-muted-foreground line-through',
};

/** 步骤副标题（wait：等谁 + 已通知次数；do：verify）—— 空不显示 */
function workStepSubtitle(step: WorkStepRow): string | undefined {
    if (step.type === 'wait') {
        const data = step.data as { to?: unknown; retry?: { attempts?: number; max?: number } };
        const to = typeof data.to === 'string' ? data.to : '';
        const retry = data.retry;
        const parts: string[] = [];
        if (to !== '') parts.push(`等 ${to}`);
        if (retry !== undefined) parts.push(`已通知 ${String(retry.attempts ?? 0)}/${String(retry.max ?? 1)}`);
        return parts.length === 0 ? undefined : parts.join(' · ');
    }
    const verify = (step.data as { verify?: unknown }).verify;
    return typeof verify === 'string' && verify !== '' ? `verify: ${shortText(verify, 40)}` : undefined;
}

/**
 * 一个 Work 的动态步骤（`work_steps`；Work #283）：展开才拉 `works.steps.list`。
 * 只读展示：id / title / type / 状态 / rev + 副标题（等谁 / 已通知次数 / verify）。
 */
function WorkStepsSection({ workId, tick }: { workId: string; tick: number }): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [steps, setSteps] = React.useState<WorkStepRow[] | undefined>(undefined);
    React.useEffect(() => {
        if (!open) return;
        let alive = true;
        setLoading(true);
        setError(undefined);
        void diy.works.steps
            .list(workId)
            .then((res) => {
                if (!alive) return;
                setSteps(res.steps ?? []);
                setLoading(false);
            })
            .catch((cause: unknown) => {
                if (!alive) return;
                setError(cause instanceof Error ? cause.message : String(cause));
                setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [open, workId, tick]);
    const blocking = (steps ?? []).filter((step) => step.status === 'open' || step.status === 'waiting').length;
    return (
        <div className="flex flex-col gap-0.5 border-t border-border px-2 py-1" data-work-steps={workId}>
            <button
                type="button"
                data-work-steps-toggle={workId}
                aria-expanded={open}
                title="展开这个 Work 的动态步骤（work_steps：do / wait）"
                className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-accent"
                onClick={() => setOpen((value) => !value)}
            >
                <span className="shrink-0 text-muted-foreground">{open ? '▾' : '▸'}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">
                    步骤{steps === undefined ? '' : ` (${String(steps.length)})`}
                    {blocking > 0 ? ` · 未完成 ${String(blocking)} 挡归档` : ''}
                </span>
            </button>
            {!open ? null : loading && steps === undefined ? (
                <div className="px-1 text-muted-foreground">读取中…</div>
            ) : error !== undefined ? (
                <div className="break-words px-1 text-destructive">{error}</div>
            ) : (steps ?? []).length === 0 ? (
                <div className="px-1 text-muted-foreground">（没有步骤）</div>
            ) : (
                <ul className="flex flex-col gap-0.5" data-work-step-list={workId}>
                    {(steps ?? []).map((step) => {
                        const subtitle = workStepSubtitle(step);
                        const marker = step.status === 'done' ? '✓' : step.status === 'cancelled' ? '✕' : '○';
                        return (
                            <li
                                key={step.id}
                                data-work-step={step.id}
                                data-work-step-status={step.status}
                                title={`${step.id} · ${step.type} · rev ${String(step.rev)}${step.after.length > 0 ? ` · after ${step.after.join(',')}` : ''}`}
                                className="flex min-w-0 items-start gap-1.5 rounded px-1 py-0.5"
                            >
                                <span className={`shrink-0 ${WORK_STEP_STATUS_TONE[step.status] ?? ''}`}>{marker}</span>
                                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="min-w-0 break-words">
                                        <span className="text-muted-foreground">{step.id}</span>{' '}
                                        {step.title}
                                    </span>
                                    {subtitle === undefined ? null : (
                                        <span className="min-w-0 break-words text-muted-foreground">{subtitle}</span>
                                    )}
                                </span>
                                <span className="shrink-0 text-muted-foreground">
                                    {step.type} · {WORK_STEP_STATUS_LABEL[step.status] ?? step.status}
                                </span>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}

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
        .sort((a, b) => (b.fencingToken ?? 0) - (a.fencingToken ?? 0) || (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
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
    /** Work 级优先级投影（boards.priority = 该 Work 全部 WorkItems 的最大优先级）；未设不出键 */
    priority?: WorkItemPriority;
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
        void Promise.all([diy.workItems.boards(ids), diy.worksWorker.list({ activity: false })])
            .then(([boardsRes, leaseRes]) => {
                const boards = (boardsRes.boards ?? {}) as Record<
                    string,
                    { rows?: WorkItemRow[]; priority?: WorkItemPriority }
                >;
                const leasesByWork = new Map<string, WorkerLease[]>();
                for (const lease of (leaseRes.workers ?? []) as unknown as WorkerLease[]) {
                    const workId = lease.workId;
                    if (workId === undefined || workId === '') continue;
                    const list = leasesByWork.get(workId) ?? [];
                    list.push(lease);
                    leasesByWork.set(workId, list);
                }
                const entries = ids.map((id): [string, WorkSummary] => {
                    const rows = (boards[id]?.rows ?? []) as WorkItemRow[];
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    const priority = boards[id]?.priority;
                    return [
                        id,
                        {
                            total: rows.length,
                            finished,
                            items: rows,
                            leases: leasesByWork.get(id) ?? [],
                            ...(priority === undefined ? {} : { priority }),
                        },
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
    /** 展开的 work_events 列表跟着账本 / 执行者变化重拉（只在展开时拉） */
    const [eventsTick, setEventsTick] = React.useState(0);
    /**
     * 账本 / Work 变化就重拉：`works` 投影（state.works，决定卡片在不在进行中 / 待验收）
     * 不是流自己维护的 —— 以前只 reloadSummaries（boards + leases），验收 / 归档后 Work
     * 行还是旧状态，要等 30s 轮询或刷新页面才变。
     *
     * 服务端在 works.accept / reject / update / create / remove、自动验收与 flow-loop 归档时
     * 都向项目房广播 `ledger.changed`（另外本端动作完也立刻拉一次，不等广播往返）。
     */
    useLedgerChange(chat.id, () => {
        reloadSummaries();
        setEventsTick((n) => n + 1);
        void actions.refresh();
    });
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
    const [expandedOverride, setExpandedOverride] = React.useState<Record<string, boolean>>({});
    const [focusWorkId, setFocusWorkId] = React.useState<string | null>(null);
    const cardRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
    const dirBot = Object.values(bots).find((bot) => bot.homeChatId === chat.id);

    /** Work 级优先级：boards 投影优先（刚改完就新），没加载完退回 works.list 行上的投影 */
    const priorityOfWork = (work: Chat): WorkItemPriority | undefined =>
        summaries[work.id]?.priority ?? workPriorityOfRow(work);

    // 待验收 = **Work 级**（2026-12-28 u74）：有 WorkItem 且全部 done/closed 的 open Work（人验收后收口并归档）；
    // 优先级高的排前面（P0 → P3 → 未设；同级保持原序）
    const pendingWorks = mine
        .filter((work) => {
            if (work.status === 'closed') return false;
            const items = summaries[work.id]?.items ?? [];
            return items.length > 0 && items.every((row) => row.status === 'done' || row.status === 'closed');
        })
        .map((work) => ({ work, summary: summaries[work.id] ?? EMPTY_SUMMARY }))
        .sort((a, b) => workItemPriorityRank(priorityOfWork(a.work)) - workItemPriorityRank(priorityOfWork(b.work)));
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
            setEventsTick((n) => n + 1);
            // 本端写完立刻重拉 works 投影（已经验收 / 归档的 Work 不再等 30s 轮询或刷新页面）
            void actions.refresh();
            setBusyKey(null);
        } catch (cause: unknown) {
            setRowErrors((prev) => ({ ...prev, [key]: cause instanceof Error ? cause.message : String(cause) }));
            setBusyKey(null);
        }
    };

    const acceptWork = (key: string, workId: string): Promise<void> => act(key, () => diy.works.accept(workId));

    const rejectWork = (key: string, workId: string, reason?: string): Promise<void> =>
        act(key, () => diy.works.reject(workId, reason)).then(() => {
            setRejectKey(null);
            setRejectText('');
        });

    // 点 worker 条目 / 蜂窝格子 → 导航到 `/chat/<sessionId>`（worker 会话有独立地址，可分享 / 刷新 / 后退）
    const openWorkerByLease = React.useCallback((lease: WorkerLease): void => {
        if (lease.sessionId === undefined || lease.sessionId === '') return;
        void openLinkedChat(lease.sessionId);
    }, []);

    // 进行中 Work = open 且有 WorkItem（或还在读取）；closed / 无 WorkItem 的旧 Work 进「历史工作」（#262）；
    // 优先级高的排前面（P0 → P3 → 未设；同级保持原序）
    const activeWorks = mine
        .filter((work) => {
            if (work.status === 'closed') return false;
            const summary = summaries[work.id];
            return summary === undefined || summary.total > 0;
        })
        .sort((a, b) => workItemPriorityRank(priorityOfWork(a)) - workItemPriorityRank(priorityOfWork(b)));
    const legacyWorks = mine.filter((work) => {
        if (work.status === 'closed') return false;
        const summary = summaries[work.id];
        return summary !== undefined && summary.total === 0;
    });
    const historyWorks = React.useMemo(() => {
        const rows = [...mine.filter((work) => work.status === 'closed'), ...legacyWorks];
        return rows.sort((a, b) => (workActivityAtOf(b) ?? 0) - (workActivityAtOf(a) ?? 0));
    }, [mine, legacyWorks]);
    // 点「待我处理」里的待验收条目 → 展开并定位/高亮那张 Work 卡片（#267）
    const focusWork = React.useCallback((workId: string): void => {
        setExpandedOverride((prev) => ({ ...prev, [workId]: true }));
        setFocusWorkId(workId);
        window.setTimeout(() => {
            cardRefs.current[workId]?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        }, 0);
    }, []);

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
                const lease = currentLeaseOf(summary.leases);
                const canOpenWorker = lease !== undefined && lease.sessionId !== undefined && lease.sessionId !== '';
                const workPriority = priorityOfWork(work);
                return (
                    <div
                        key={`todo-${rowKey}`}
                        className={`flex flex-col gap-1 rounded-md border border-border px-2 py-1 ${
                            focusWorkId === work.id ? 'border-sky-400' : ''
                        }`}
                        data-todo-work={work.id}
                    >
                        <button
                            type="button"
                            data-todo-work-open={work.id}
                            title="展开并定位到这张 Work 卡片"
                            className="flex min-w-0 gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent"
                            onClick={() => focusWork(work.id)}
                        >
                            <span className="shrink-0 text-amber-500">◐</span>
                            {workPriority === undefined ? null : <PriorityBadge priority={workPriority} />}
                            <span className="min-w-0 break-words">
                                待验收：{chatTitle(work)} · #{typeof number === 'number' ? number : '?'} （
                                {summary.finished}/{summary.total} 条）
                            </span>
                        </button>
                        {rejectKey === rowKey ? (
                            rejectControls(rowKey, work.id)
                        ) : (
                            <div className="flex flex-wrap items-center gap-1.5 pl-3.5">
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
                                {canOpenWorker ? (
                                    <Button
                                        size="xs"
                                        variant="ghost"
                                        data-todo-worker={work.id}
                                        title={`打开这个 Work 的 worker 会话（${leaseStatusLabel(lease.status)}）`}
                                        onClick={() => openWorkerByLease({ ...lease, workId: work.id })}
                                    >
                                        去 worker
                                    </Button>
                                ) : null}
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
                const activityAt = workActivityAtOf(work);
                const activityText = formatWorkActivity(activityAt, Date.now());
                const cardKey = `card:${work.id}`;
                const cardBusy = busyKey === cardKey;
                const workPriority = priorityOfWork(work);
                const readyForAccept =
                    work.status !== 'closed' &&
                    summary.items.length > 0 &&
                    summary.items.every((row) => row.status === 'done' || row.status === 'closed');
                // 整 Work worker（u78：租约是 Work 级，挂在 Work 一级）；只列当前/最新一条（#262）
                const workLease = currentLeaseOf(summary.leases);
                // 执行者：优先 Work 行上的执行者列（Work #281 新模型），缺了退回租约行
                const workExecutor = workExecutorOf(work, workLease);
                const workReviewState = workReviewStateOf(work);
                // 默认展开：可验收 或 有 active 执行者；其余折叠（#267，点卡片头切换）
                const expanded =
                    expandedOverride[work.id] ??
                    (readyForAccept || workLease?.status === 'active' || workExecutor?.status === 'active');
                return (
                    <div
                        key={work.id}
                        ref={(node) => {
                            cardRefs.current[work.id] = node;
                        }}
                        className={`flex flex-col rounded-md border border-border ${
                            focusWorkId === work.id ? 'ring-1 ring-sky-400' : ''
                        }`}
                        data-work-card-wrap={work.id}
                        data-work-expanded={expanded ? 'true' : 'false'}
                    >
                        <button
                            type="button"
                            data-work-card={work.id}
                            aria-expanded={expanded}
                            title={expanded ? '收起 Work 卡片' : '展开 Work 卡片（WorkItem / worker / 验收）'}
                            className="flex w-full min-w-0 flex-col gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                            onClick={() => setExpandedOverride((prev) => ({ ...prev, [work.id]: !expanded }))}
                        >
                            <div className="flex min-w-0 items-start gap-1.5">
                                <span className="shrink-0 text-muted-foreground">{expanded ? '▾' : '▸'}</span>
                                <span className="shrink-0 text-muted-foreground">
                                    #{typeof number === 'number' ? number : '?'}
                                </span>
                                {workPriority === undefined ? null : (
                                    <PriorityBadge
                                        priority={workPriority}
                                        title={`Work 优先级 ${workPriority}（= WorkItems 的最大优先级投影）`}
                                    />
                                )}
                                <span className="min-w-0 flex-1 break-words">{chatTitle(work)}</span>
                                <ReviewStateBadge state={workReviewState} />
                                <span className="shrink-0 text-muted-foreground">
                                    {work.status === 'closed' ? 'closed' : 'open'}
                                </span>
                            </div>
                            {loaded === undefined ? (
                                <div className="pl-3.5 text-muted-foreground">读取中…</div>
                            ) : (
                                <>
                                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-3.5 text-muted-foreground">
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
                                    <div className="ml-3.5 h-1 overflow-hidden rounded bg-muted">
                                        <div className="h-1 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                                    </div>
                                </>
                            )}
                        </button>
                        {!expanded ? null : (
                            <>
                                {workExecutor === undefined
                                    ? null
                                    : (() => {
                                          const executor = workExecutor;
                                          const active = executor.status === 'active';
                                          const canOpen = executor.sessionId !== '';
                                          const activeRow = canOpen && executor.sessionId === activeWorkerSessionId;
                                          const statusLabel = leaseStatusLabel(executor.status);
                                          const heartbeatRaw = formatAtAbsolute(executor.heartbeatAt);
                                          const expiresRaw = formatAtAbsolute(executor.expiresAt);
                                          const heartbeatText =
                                              heartbeatRaw === undefined || heartbeatRaw === ''
                                                  ? undefined
                                                  : heartbeatRaw;
                                          const expiresText =
                                              expiresRaw === undefined || expiresRaw === '' ? undefined : expiresRaw;
                                          const body = (
                                              <>
                                                  <span
                                                      className={`shrink-0 ${active ? 'text-emerald-500' : 'text-muted-foreground'}`}
                                                  >
                                                      {active ? '●' : '○'}
                                                  </span>
                                                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-muted-foreground">
                                                      <span className="min-w-0 break-words">
                                                          执行者 · {statusLabel}
                                                          {executor.fencingToken === undefined ? null : (
                                                              <span className="tabular-nums">
                                                                  {' '}
                                                                  · fencing #{executor.fencingToken}
                                                              </span>
                                                          )}
                                                      </span>
                                                      {heartbeatText === undefined &&
                                                      expiresText === undefined ? null : (
                                                          <span className="min-w-0 break-words">
                                                              {heartbeatText === undefined ? null : (
                                                                  <span
                                                                      className="tabular-nums"
                                                                      data-work-executor-heartbeat={work.id}
                                                                      title="最近一次心跳"
                                                                  >
                                                                      心跳 {heartbeatText}
                                                                  </span>
                                                              )}
                                                              {heartbeatText !== undefined && expiresText !== undefined
                                                                  ? ' · '
                                                                  : null}
                                                              {expiresText === undefined ? null : (
                                                                  <span
                                                                      className="tabular-nums"
                                                                      data-work-executor-expires={work.id}
                                                                      title="执行者过期时刻（心跳续期）"
                                                                  >
                                                                      过期 {expiresText}
                                                                  </span>
                                                              )}
                                                          </span>
                                                      )}
                                                  </span>
                                              </>
                                          );
                                          const common = {
                                              'data-work-worker': work.id,
                                              'data-worker-entry': work.id,
                                              'data-work-executor': work.id,
                                              'data-work-executor-status': executor.status ?? '',
                                          } as const;
                                          return canOpen ? (
                                              <button
                                                  key={`executor-${work.id}`}
                                                  type="button"
                                                  {...common}
                                                  title={`打开这个 Work 的 worker 会话（${statusLabel}）`}
                                                  className={`flex min-w-0 items-start gap-1.5 border-t border-border px-2 py-1 text-left hover:bg-accent ${
                                                      activeRow ? 'bg-accent ring-1 ring-sky-400' : ''
                                                  }`}
                                                  onClick={() =>
                                                      void openWorkerByLease({ ...executor, workId: work.id })
                                                  }
                                              >
                                                  {body}
                                              </button>
                                          ) : (
                                              <div
                                                  key={`executor-${work.id}`}
                                                  {...common}
                                                  title={statusLabel}
                                                  className="flex min-w-0 items-start gap-1.5 border-t border-border px-2 py-1"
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
                                            <div className="flex flex-wrap items-center gap-1.5">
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
                                                    {row.priority === undefined ? null : (
                                                        <PriorityBadge priority={row.priority} />
                                                    )}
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
                                <WorkStepsSection workId={work.id} tick={eventsTick} />
                                <WorkEventsSection workId={work.id} tick={eventsTick} bots={bots} />
                            </>
                        )}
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
                                          (b.startedAt ?? 0) - (a.startedAt ?? 0),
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
                                                  key={lease.workId ?? lease.sessionId ?? ''}
                                                  type="button"
                                                  data-history-worker={lease.workId ?? ''}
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
                                                  key={lease.workId ?? lease.sessionId ?? ''}
                                                  data-history-worker={lease.workId ?? ''}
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
                <WorkItemDetailDialog target={detail} onClose={() => setDetail(null)} onChanged={reloadSummaries} />
            ) : null}
        </div>
    );
}
