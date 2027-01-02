// BotSideColumn.tsx —— 项目页左栏「工作」视图（批 15 / lab，u62 + u63；u74 改 Work 级验收；u78 租约/工作全按 Work 级）。
//
// 一屏看全这个 dir bot 的工作情况：
//   · 顶部：dir bot 头像入口（点了回到中间的 dir bot 管理者会话）；
//   · Works（#267 一体化：Work 是唯一主列表，worker 融进它的 Work 卡片，不再有独立的「Worker 会话」区块）：
//     卡片头 = 折角 + #号 + Work 标题（不截断）+ 状态 + 进度 + 活动时间；点卡片头展开/收起。
//     待验收（有 WorkItem 且全部 done/closed 的 open Work）= 工作卡的一种**状态**（2026-12-30
//     用户：单独的「待我处理」区块去掉）：这类卡排到 Works 最上面；「可验收归档」审批区块
//     用 amber（待处理）令牌高亮（data-work-approval），放在 **bot panel（worker 行）下方**、
//     Work 卡上方且**不随折叠隐藏**，卡片其它位置保持普通色（整卡描边会和选中态撞色）。
//     默认展开 = 可验收 或 有 active 租约，其余收起；收起只露摘要行，展开显示
//     worker 行（当前/最新租约，点开 worker 会话）+ 验收/打回 + WorkItem 列表（点条目看详情）；
//   · 历史工作（closed Work + 无 WorkItem 的旧 Work）统一收进折叠区，默认收起（u75 / #262）：
//     主视图只显示进行中 Work；worker 每个进行中 Work 最多一条（当前/最新租约，active 优先）；
//     历史工作的 worker 会话在展开后仍可点开（#262）。
// 2026-12-28 u80：取消「聚焦 Work」—— 点 Work 不再聚焦（无 works.focus）。
//
// 与 ChatBody 的联动走 `workView.ts` 的模块级小 store（左栏现在挂在项目页 viewset 里）。
import { Code2, FolderOpen, PauseCircle, PlayCircle } from 'lucide-react';
import * as React from 'react';

import { Badge, Button, Input } from '@diy-agent/ui-shadcn';
import { workItemPriorityRank, type WorkItemPriority } from '@diy-agent/protocol';
import type { WorkEventRow, WorkReviewState, WorkStepRow } from '@diy-agent/chat-transport-rpc';
import {
    MenuButton,
    PriorityBadge,
    actions,
    addressOf,
    botTagsOf,
    botVisualStateOf,
    chatTitle,
    diy,
    formatAtAbsolute,
    formatWorkActivity,
    navigate,
    openLinkedChat,
    useBots,
    useBrokenOf,
    useLedgerChange,
    useRunningOf,
    useSelectedChat,
    useWorks,
    WORK_REVIEW_STATE_LABEL,
    WORK_REVIEW_STATE_TONE,
    WORK_TAG_LABEL,
    WORK_TAG_TONE,
    workFactsOf,
    workIntentOf,
    workItemsAwaitingAccept,
    workReviewStateOf,
    workTagsOf,
    type Chat,
} from '@diy-agent/entity-chat';

import { BotCard, type BotCardState } from './BotCard';
import { clearBotFocus, clearWorkFocus, clearWorkPlaceholder, openWorkPlaceholder, useWorkView, type WorkerLease } from './workView';
import { openSource } from './SourceDialog';
import { WorkDirDialog } from './WorkDirDialog';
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

/** 历史工作默认加载条数 / 每次「加载更多」的步长（2026-12-30 用户：别把全部历史一次都渲染出来） */
const HISTORY_PAGE = 100;

const STATUS_TONE: Record<string, string> = {
    open: 'text-amber-500',
    done: 'text-emerald-500',
    closed: 'text-muted-foreground',
};

function ReviewStateBadge({ state }: { state: WorkReviewState }): React.JSX.Element {
    return (
        <Badge
            variant="outline"
            data-work-review-state={state}
            title={`Work 评审态：${WORK_REVIEW_STATE_LABEL[state]}（${state}）`}
            className={`shrink-0 ${WORK_REVIEW_STATE_TONE[state]}`}
        >
            {WORK_REVIEW_STATE_LABEL[state]}
        </Badge>
    );
}

/**
 * Work 的执行者（2026-12-30 执行者建模 v3）：executor = worker_bot_id ?? owner_bot_id（无「未分配」态），
 * 状态全部派生 —— 谁负责 = executor（含 owner 自做）、在不在跑 = 会话 activity（running/queued）、
 * 交付 = review_state / WorkItem done。不再依赖 worker_status / heartbeat / TTL。
 */
export type WorkExecutor = {
    /** 执行者 bot = worker_bot_id ?? owner_bot_id */
    botId: string;
    /** worker = 派了 worker；owner = owner 自做（没有 worker 会话） */
    kind: 'worker' | 'owner';
    /** 执行者会话（只有 worker 有） */
    sessionId?: string;
    workerBotId?: string;
    fencingToken?: number;
    reviewState: WorkReviewState;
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
    const workerBotId =
        rowText('workerBotId') ?? (typeof lease?.workerBotId === 'string' && lease.workerBotId !== '' ? lease.workerBotId : undefined);
    const ownerBotId = rowText('ownerBotId');
    const kindText = rowText('executorKind');
    const botId = rowText('executorBotId') ?? workerBotId ?? ownerBotId ?? lease?.botId;
    // 执行者会话：worker_session_id 列已删（2026-12-31）—— session 由 bot 反查，随 works.worker.list 的执行者行（lease）下来
    const sessionId =
        typeof lease?.sessionId === 'string' && lease.sessionId !== '' ? lease.sessionId : undefined;
    if (botId === undefined && sessionId === undefined) return undefined;
    const kind: WorkExecutor['kind'] =
        kindText === 'worker' || (kindText === undefined && workerBotId !== undefined) ? 'worker' : 'owner';
    const fencingToken = rowNumber('fencingToken') ?? lease?.fencingToken;
    return {
        botId: botId ?? '',
        kind,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(workerBotId === undefined ? {} : { workerBotId }),
        ...(fencingToken === undefined ? {} : { fencingToken }),
        reviewState: workReviewStateOf(work),
    };
}

/** 派生会话活动标签（会话 running/queued / 待答 / 异常；无会话 = owner 自做 / 空闲） */
export function executorActivityOf(
    activity: { running?: boolean; queued?: number; pendingAsks?: number; broken?: boolean } | undefined,
    reviewState: WorkReviewState,
): string {
    if (activity?.broken === true) return '异常';
    if ((activity?.pendingAsks ?? 0) > 0) return '待答';
    if (activity?.running === true) return 'running';
    if ((activity?.queued ?? 0) > 0) return 'queued';
    return reviewState === 'pending' ? '待审' : '空闲';
}

/** work_events 的 kind → 中文一句话（认不得的原样显 kind） */
const WORK_EVENT_LABEL: Record<string, string> = {
    executor_changed: '换执行者',
    // 旧 kind 读侧别名兼容（不迁移；新事件只写 executor_changed）
    worker_assigned: '换执行者（旧 worker_assigned）',
    worker_released: '换执行者（旧 worker_released）',
    worker_expired: '换执行者（旧 worker_expired）',
    worker_revoked: '换执行者（旧 worker_revoked）',
    'review-request': '请审',
    'review-approved': '复核通过',
    reject: '打回',
    'merge-authorized': '授权合入',
    merged: '已合入',
    blocked: '阻塞',
    settled: '已结案',
    failed: '失败',
    stopped: '已停止',
    reclaimed: '已回收',
};

function workEventKindLabel(kind: string): string {
    return WORK_EVENT_LABEL[kind] ?? kind;
}

/** 事件 data 的一行摘要（JSON；空对象 / null 不出） */
function workEventDataSummary(
    data: Record<string, unknown> | null,
    kind?: string,
): string | undefined {
    if (data === null) return undefined;
    if (kind === 'executor_changed' || kind === 'worker_assigned') {
        const from = data['from'] ?? data['workerBotId'];
        const to = data['to'] ?? data['sessionId'];
        if (from !== undefined || to !== undefined) {
            const reason = typeof data['reason'] === 'string' && data['reason'] !== '' ? `（${data['reason']}）` : '';
            return shortText(`${String(from ?? '—')} → ${String(to ?? '—')}${reason}`, 64);
        }
    }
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
                        const summary = workEventDataSummary(event.data, event.kind);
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

/**
 * 一个 Work 的当前执行者行：按 fencingToken 最新（同 token 按原序）。
 * 每个进行中 Work 只列这一条（执行者 1:1）。
 */
export function currentLeaseOf(leases: WorkerLease[]): WorkerLease | undefined {
    if (leases.length === 0) return undefined;
    return leases.slice().sort((a, b) => (b.fencingToken ?? 0) - (a.fencingToken ?? 0))[0];
}

/** 服务端按 Work 投影的 worker 会话活动（`works.worker.list().activity[workId]`） */
type WorkerActivityLite = {
    running?: boolean;
    queued?: number;
    pendingAsks?: number;
    unread?: number;
    broken?: boolean;
};

type WorkSummary = {
    total: number;
    finished: number;
    items: WorkItemRow[];
    leases: WorkerLease[];
    /** Work 级优先级投影（boards.priority = 该 Work 全部 WorkItems 的最大优先级）；未设不出键 */
    priority?: WorkItemPriority;
    /** worker 会话活动（在跑 / 出错 / 待答）：bot 卡片的状态图标读它 */
    activity?: WorkerActivityLite;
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
    /**
     * activity 只向未归档（open）的 Work 要（#309）：历史卡片（closed / 无 WorkItem 旧 Work）
     * 不需要 worker 活动；以前把项目全部 155 个 Work（147 个带 worker，多为 closed）都拿去要
     * activity → 一次轮询扇出上百个 turnLookup，把 store-worker 队列堵成秒级。
     */
    const openKey = works
        .filter((work) => work.status !== 'closed')
        .map((work) => work.id)
        .join(',');
    const [map, setMap] = React.useState<Record<string, WorkSummary>>({});
    const [tick, setTick] = React.useState(0);
    const reload = React.useCallback(() => setTick((n) => n + 1), []);
    React.useEffect(() => {
        let alive = true;
        const ids = key === '' ? [] : key.split(',');
        const openIds = openKey === '' ? [] : openKey.split(',');
        if (ids.length === 0) {
            setMap({});
            return;
        }
        // 执行者行要全部 Work（历史卡片也能点开 worker 会话）；activity 另问、只问 open Work
        const activityCall =
            openIds.length === 0
                ? Promise.resolve({
                      workers: [] as Array<Record<string, unknown>>,
                      activity: {} as Record<string, unknown>,
                  })
                : diy.worksWorker.list({ workIds: openIds, activity: true });
        void Promise.all([
            diy.workItems.boards(ids),
            diy.worksWorker.list({ workIds: ids, activity: false }),
            activityCall,
        ])
            .then(([boardsRes, leaseRes, activityRes]) => {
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
                const activityByWork = (activityRes.activity ?? {}) as Record<string, WorkerActivityLite>;
                const entries = ids.map((id): [string, WorkSummary] => {
                    const rows = (boards[id]?.rows ?? []) as WorkItemRow[];
                    const finished = rows.filter((row) => row.status === 'done' || row.status === 'closed').length;
                    const priority = boards[id]?.priority;
                    const activity = activityByWork[id];
                    return [
                        id,
                        {
                            total: rows.length,
                            finished,
                            items: rows,
                            leases: leasesByWork.get(id) ?? [],
                            ...(priority === undefined ? {} : { priority }),
                            ...(activity === undefined ? {} : { activity }),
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
    }, [key, openKey, tick]);
    return { map, reload };
}

/**
 * 取一张 Work 卡的**整体原始数据**（YAML 源码视图用）：work_works 行 + work_items +
 * work_steps + work_events（库里原样，不经过 UI 投影）。
 */
async function loadWorkSourceOf(workId: string): Promise<Record<string, unknown>> {
    const [storage, steps, events] = await Promise.all([
        diy.workItems.storage(workId) as Promise<{ work?: unknown; workItems?: unknown }>,
        (diy.works.steps?.list(workId) ?? Promise.resolve({ steps: [] })).catch(() => ({ steps: [] })),
        diy.works.events(workId).catch(() => ({ events: [] })),
    ]);
    return {
        work: storage.work ?? null,
        workItems: storage.workItems ?? [],
        steps: (steps as { steps?: unknown }).steps ?? [],
        events: (events as { events?: unknown }).events ?? [],
    };
}

/** 项目页左栏「工作」视图：dir bot 头像入口 + Works 卡片（待验收 = 卡片状态，排最上面高亮） */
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
    const selectedChat = useSelectedChat();
    const activeWorkerSessionId = selectedChat?.type === 'worker' ? selectedChat.id : null;
    /** 没派 worker 的 Work：点它的占位 bot 卡 = 选中这个 Work（有 worker 会话选中时以 worker 为准） */
    const [selectedPlaceholderWorkId, setSelectedPlaceholderWorkId] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (activeWorkerSessionId !== null) {
            setSelectedPlaceholderWorkId(null);
            clearWorkPlaceholder();
        }
    }, [activeWorkerSessionId]);
    // 以 bot 为单位只选中一个：看的若是 worker 会话（activeWorkerSessionId），占位选中让位
    const placeholderSelected = activeWorkerSessionId === null ? selectedPlaceholderWorkId : null;
    // 导航栏点 bot / subbot：打开工作视图后，滚到对应卡片并聚焦（2026-12-31 Work #311）
    const columnRef = React.useRef<HTMLDivElement>(null);
    const botFocus = useWorkView().botFocus;
    React.useEffect(() => {
        if (botFocus === null) return;
        const isProject = botFocus.kind === 'project';
        if (isProject && botFocus.id !== chat.id) return;
        const focusSeq = botFocus.seq;
        const focusId = botFocus.id;
        if (isProject) setSelectedPlaceholderWorkId(null);
        let tries = 0;
        let timer: number | undefined;
        const attempt = (): void => {
            const root = columnRef.current;
            if (root !== null) {
                if (isProject) {
                    const dirCard = root.querySelector<HTMLElement>('[data-dir-bot-entry="true"]');
                    if (dirCard !== null && selectedChat?.type === 'project' && selectedChat.id === chat.id) {
                        dirCard.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'smooth' });
                        dirCard.focus?.({ preventScroll: true });
                        clearBotFocus(focusSeq);
                        return;
                    }
                } else if (selectedChat?.type === 'worker' && selectedChat.id === focusId) {
                    const work = works.find(
                        (item) =>
                            item.projectId === chat.id &&
                            workExecutorOf(
                                item,
                                currentLeaseOf(summaries[item.id]?.leases ?? []),
                            )?.sessionId === focusId,
                    );
                    if (work !== undefined) {
                        const escape =
                            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                                ? CSS.escape
                                : (value: string) => value;
                        const wrap = root.querySelector<HTMLElement>(
                            `[data-work-card-wrap="${escape(work.id)}"]`,
                        );
                        const botCard = root.querySelector<HTMLElement>(
                            `[data-work-worker="${escape(work.id)}"]`,
                        );
                        if (wrap !== null && botCard !== null) {
                            wrap.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'smooth' });
                            botCard.focus?.({ preventScroll: true });
                            clearBotFocus(focusSeq);
                            return;
                        }
                    }
                }
            }
            tries += 1;
            if (tries < 80) timer = window.setTimeout(attempt, 50);
            else clearBotFocus(focusSeq);
        };
        timer = window.setTimeout(attempt, 0);
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
        };
    }, [botFocus, chat.id, works, summaries, selectedChat]);
    const [expandedOverride, setExpandedOverride] = React.useState<Record<string, boolean>>({});
    /** 状态箱点标题后高亮那张 Work 卡片（Work #347 u4；2.5s 后自动淡出） */
    const [focusWorkId, setFocusWorkId] = React.useState<string | null>(null);
    // 状态箱点条目标题：滚到对应 Work 卡片并高亮（先 requestWorkFocus 再导航；本列挂载后找到卡片就清请求）
    const workFocus = useWorkView().workFocus;
    React.useEffect(() => {
        if (workFocus === null) return;
        const focusSeq = workFocus.seq;
        const workId = workFocus.workId;
        let tries = 0;
        let timer: number | undefined;
        const escape =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape
                : (value: string) => value;
        const attempt = (): void => {
            const root = columnRef.current;
            if (root !== null) {
                const wrap = root.querySelector<HTMLElement>(`[data-work-card-wrap="${escape(workId)}"]`);
                if (wrap !== null) {
                    setExpandedOverride((prev) => ({ ...prev, [workId]: true }));
                    setFocusWorkId(workId);
                    wrap.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'smooth' });
                    clearWorkFocus(focusSeq);
                    window.setTimeout(() => {
                        setFocusWorkId((current) => (current === workId ? null : current));
                    }, 2500);
                    return;
                }
            }
            tries += 1;
            if (tries < 80) timer = window.setTimeout(attempt, 50);
            else clearWorkFocus(focusSeq);
        };
        timer = window.setTimeout(attempt, 0);
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
        };
    }, [workFocus, chat.id, works, summaries]);
    /**
     * 全局活动流（实例级）报的「正在跑的会话 id」集合：worker 会话开跑 / 停那一瞬间就更新。
     * works.worker.list 的 activity 只在重拉时刷新，而 turn 起停不发 ledger / worker 事件 →
     * 用它会停在旧值（活动早停了、头像还在闪 —— 2026-12-30 用户报）。
     */
    const [runningSessions, setRunningSessions] = React.useState<ReadonlySet<string> | null>(null);
    React.useEffect(() => {
        const subscribe = (
            diy as unknown as {
                subscribeActivity?: (
                    listener: (frame: { chats: Array<{ id: string; botIds: string[] }> }) => void,
                ) => () => void;
            }
        ).subscribeActivity;
        if (typeof subscribe !== 'function') return;
        return subscribe.call(diy, (frame) => {
            const next = new Set<string>();
            for (const row of frame.chats) {
                if (row.botIds.length > 0) next.add(row.id);
            }
            setRunningSessions(next);
        });
    }, []);
    const [busyKey, setBusyKey] = React.useState<string | null>(null);
    const [rowErrors, setRowErrors] = React.useState<Record<string, string>>({});
    const [rejectKey, setRejectKey] = React.useState<string | null>(null);
    const [rejectText, setRejectText] = React.useState('');
    const [detail, setDetail] = React.useState<WorkItemDetailRef | null>(null);
    // 工作目录（Work #352 u8）：Work 卡 ⋮ 菜单的「工作目录」入口 → 弹窗看路径 / 条目 / brief.md
    const [workDirTarget, setWorkDirTarget] = React.useState<{ workId: string; workTitle: string } | null>(null);
    const [historyOpen, setHistoryOpen] = React.useState(false);
    /** 历史工作一次加载多少条（默认 100；「加载更多」每次再加 HISTORY_PAGE） */
    const [historyLimit, setHistoryLimit] = React.useState(HISTORY_PAGE);
    const dirBot = Object.values(bots).find((bot) => bot.homeChatId === chat.id);
    const dirBotRunning = useRunningOf(chat.id) > 0;
    const dirBotBroken = useBrokenOf(chat.id) > 0;

    /** Work 级优先级：boards 投影优先（刚改完就新），没加载完退回 works.list 行上的投影 */
    const priorityOfWork = (work: Chat): WorkItemPriority | undefined =>
        summaries[work.id]?.priority ?? workPriorityOfRow(work);

    // 待验收 = **Work 级**（2026-12-28 u74）：有 WorkItem 且全部 done/closed 的 open Work（人验收后收口并归档）。
    // 2026-12-30 用户：这不再是独立的「待我处理」卡片 —— 只是工作卡的状态（排最上面 + amber 底色高亮）。
    const pendingWorks = mine
        .filter((work) => {
            if (work.status === 'closed') return false;
            return workItemsAwaitingAccept(summaries[work.id]?.items ?? []);
        })
        .map((work) => ({ work, summary: summaries[work.id] ?? EMPTY_SUMMARY }))
        .sort((a, b) => workItemPriorityRank(priorityOfWork(a.work)) - workItemPriorityRank(priorityOfWork(b.work)));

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
        if (typeof lease.sessionId !== 'string' || lease.sessionId === '') return;
        void openLinkedChat(lease.sessionId);
    }, []);

    // 进行中 Work = open 且有 WorkItem（或还在读取）；closed / 无 WorkItem 的旧 Work 进「历史工作」（#262）；
    // 优先级高的排前面（P0 → P3 → 未设；同级保持原序）
    const pendingIds = new Set(pendingWorks.map(({ work }) => work.id));
    const activeWorks = mine
        .filter((work) => {
            if (work.status === 'closed') return false;
            const summary = summaries[work.id];
            return summary === undefined || summary.total > 0;
        })
        .sort((a, b) => {
            // 待验收的工作卡排最上面（只是状态导致的位置变化），同级再按优先级
            const aReady = pendingIds.has(a.id) ? 0 : 1;
            const bReady = pendingIds.has(b.id) ? 0 : 1;
            if (aReady !== bReady) return aReady - bReady;
            return workItemPriorityRank(priorityOfWork(a)) - workItemPriorityRank(priorityOfWork(b));
        });
    const legacyWorks = mine.filter((work) => {
        if (work.status === 'closed') return false;
        const summary = summaries[work.id];
        return summary !== undefined && summary.total === 0;
    });
    const historyWorks = React.useMemo(() => {
        const rows = [...mine.filter((work) => work.status === 'closed'), ...legacyWorks];
        return rows.sort((a, b) => (workActivityAtOf(b) ?? 0) - (workActivityAtOf(a) ?? 0));
    }, [mine, legacyWorks]);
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

    const renderWorkCard = (work: Chat, opts: { history?: boolean; legacy?: boolean } = {}): React.JSX.Element => {
        const loaded = summaries[work.id];
        const summary = loaded ?? EMPTY_SUMMARY;
        const pct = summary.total === 0 ? 0 : Math.round((summary.finished / summary.total) * 100);
        const number = (work as unknown as { number?: number }).number;
        const activityAt = workActivityAtOf(work);
        const activityText = formatWorkActivity(activityAt, Date.now());
        const cardKey = `card:${work.id}`;
        const cardBusy = busyKey === cardKey;
        const workPriority = priorityOfWork(work);
        const parked = workIntentOf(work) === 'parked';
        const readyForAccept = work.status !== 'closed' && workItemsAwaitingAccept(summary.items);
        // 整 Work worker（u78：租约是 Work 级，挂在 Work 一级）；只列当前/最新一条（#262）
        const workLease = currentLeaseOf(summary.leases);
        // 执行者（v3 派生读模型）：executor = worker_bot_id ?? owner_bot_id（含 owner 自做态）
        const workExecutor = workExecutorOf(work, workLease);
        const workReviewState = workReviewStateOf(work);
        const workActivity = summary.activity;
        // 事实 + 多标签（#347 u1 方向 A：独立标签并存，不再用单一主状态枚举吞维度）：
        // workFactsOf = 生命周期 / 评审态 / 意图 / 有执行者 / 活动时间；加 WorkItem 与 activity 事实。
        const workTags = workTagsOf({
            ...workFactsOf(work),
            reviewState: workReviewState,
            ...(loaded === undefined
                ? {}
                : { itemsTotal: summary.total, itemsOpen: summary.total - summary.finished }),
            ...(workActivity === undefined ? {} : { activity: workActivity }),
        });
        const hasWorkerSession = workExecutor?.kind === 'worker' && workExecutor.sessionId !== undefined;
        const executorBot =
            workExecutor === undefined
                ? undefined
                : (workExecutor.workerBotId === undefined ? undefined : bots[workExecutor.workerBotId]) ??
                  bots[workExecutor.botId];
        const workerName =
            executorBot?.name ??
            (workExecutor?.kind === 'owner'
                ? `owner${typeof number === 'number' ? ` #${number}` : ''}`
                : typeof number === 'number'
                  ? `#${number}`
                  : 'worker');
        // 派生状态：会话 activity（running/queued）+ review_state（不再看 worker_status/heartbeat/TTL）
        const workerRunning =
            !hasWorkerSession || workExecutor?.sessionId === undefined
                ? false
                : runningSessions !== null
                  ? runningSessions.has(workExecutor.sessionId)
                  : workActivity?.running === true;
        const executorStateKey =
            workActivity?.broken === true
                ? 'broken'
                : workerRunning
                  ? 'running'
                  : (workActivity?.queued ?? 0) > 0
                    ? 'queued'
                    : 'idle';
        const workerState: BotCardState =
            workExecutor === undefined || !hasWorkerSession
                ? 'unstarted'
                : botVisualStateOf(
                      botTagsOf({
                          ...(workActivity?.broken === true ? { broken: true } : {}),
                          ...((workActivity?.pendingAsks ?? 0) > 0 ? { pendingAsks: workActivity?.pendingAsks } : {}),
                          ...(workerRunning ? { running: true } : {}),
                          started: true,
                      }),
                  );
        // 默认展开：可验收 或 执行者在办（会话 running/queued 或 review_state=pending）；其余折叠（#267）
        const executorInProgress =
            hasWorkerSession &&
            (workerRunning || (workActivity?.queued ?? 0) > 0 || workReviewState === 'pending');
        const expanded = expandedOverride[work.id] ?? (readyForAccept || executorInProgress);
        // 选中的是这 Work 的 worker 会话 → worker 卡片与 Work 卡片一起选中（work 与 worker 一体）；
        // owner 自做 / 没派 worker 的 Work：点它的占位 bot 卡也算选中（只有它一个被选中）
        const selected = hasWorkerSession
            ? workExecutor?.sessionId === activeWorkerSessionId
            : placeholderSelected === work.id;
        /**
         * 点一下卡（bot 卡 / Work 标题块共用，2027-01-01 #312 u2）：
         *   1. 展开 / 折叠 WorkItem 列表（及步骤 / 事件）；
         *   2. 打开聊天窗口：有 worker 会话 → 导航到 `/chat/<sessionId>`；
         *      没配置 worker（无会话）→ 不导航，改为打开禁用的占位聊天窗（告诉用户发生了什么）。
         */
        const onCardClick = (): void => {
            setExpandedOverride((prev) => ({ ...prev, [work.id]: !expanded }));
            if (hasWorkerSession && workExecutor?.sessionId !== undefined) {
                clearWorkPlaceholder();
                void openWorkerByLease({
                    workId: work.id,
                    sessionId: workExecutor.sessionId,
                    workerBotId: workExecutor.workerBotId,
                    botId: workExecutor.botId,
                    fencingToken: workExecutor.fencingToken,
                    kind: workExecutor.kind,
                });
                return;
            }
            setSelectedPlaceholderWorkId(work.id);
            openWorkPlaceholder({
                workId: work.id,
                projectId: chat.id,
                workTitle: chatTitle(work),
                ...(typeof number === 'number' ? { number } : {}),
                reason:
                    workExecutor === undefined
                        ? '这个 Work 还没有执行者（还没派 worker，也没有 owner 自做）。'
                        : workExecutor.kind === 'owner'
                          ? '这个 Work 由 owner 自做，没有 worker 会话。'
                          : '这个 Work 还没有 worker 会话（执行者已登记，会话还没建）。',
            });
            // 只能选中一个 bot：正在看别的 bot（worker）会话时，先回项目房让出选中
            if (activeWorkerSessionId !== null) {
                navigate(addressOf('project', chat.id.replace(/^proj:/, '')));
            }
        };
        return (
            <div
                key={work.id}
                className={`flex flex-col ${
                    focusWorkId === work.id
                        ? 'rounded-md ring-2 ring-amber-400 ring-offset-2 ring-offset-background'
                        : ''
                }`}
                data-work-card-wrap={work.id}
                data-work-expanded={expanded ? 'true' : 'false'}
                data-work-selected={selected ? 'true' : 'false'}
                data-work-focused={focusWorkId === work.id ? 'true' : undefined}
            >
                <div
                    className={`flex flex-col rounded-md border border-border bg-card ${
                        selected ? 'border-sky-400 ring-1 ring-sky-400' : ''
                    }`}
                    data-work-card-box={work.id}
                    data-work-ready={readyForAccept ? 'true' : undefined}
                >
                    {/* bot 卡片 + work 卡片是**一个整体**（同一外框；选中的是整个框）—— 2026-12-30 用户。
                        没派 worker 的 Work 也画 bot 卡片（占位 / 未开工）。 */}
                    <div
                        className={`border-b border-border ${
                            workExecutor === undefined && !selected ? 'opacity-70' : ''
                        }`}
                        data-work-worker-row={work.id}
                    >
                        <BotCard
                            kind="worker"
                            embedded
                            placeholder={!hasWorkerSession}
                            chatId={hasWorkerSession ? (workExecutor?.sessionId ?? '') : ''}
                            name={workerName}
                            author={{
                                id: workExecutor?.botId ?? workExecutor?.workerBotId ?? '',
                                name: workerName,
                                color: executorBot?.color ?? '',
                                role: 'bot',
                            }}
                            state={workerState}
                            title={
                                workExecutor === undefined
                                    ? '还没有执行者 —— 点一下展开/折叠 WorkItem 列表，并打开占位聊天窗（禁用）'
                                    : hasWorkerSession
                                      ? `打开这个 Work 的 worker 会话并展开/折叠（执行者 ${workerName} · ${executorActivityOf(workActivity, workReviewState)} · ${WORK_REVIEW_STATE_LABEL[workReviewState]}）`
                                      : `执行者：${workerName}（owner 自做 · ${WORK_REVIEW_STATE_LABEL[workReviewState]}）—— 点一下展开/折叠，并打开占位聊天窗（禁用）`
                            }
                            dataAttrs={{
                                'data-work-worker': work.id,
                                'data-work-executor': work.id,
                                'data-worker-entry': work.id,
                                ...(workExecutor === undefined ? {} : { 'data-executor-kind': workExecutor.kind }),
                                ...(workExecutor === undefined
                                    ? {}
                                    : { 'data-executor-activity': executorStateKey }),
                                'data-review-state': workReviewState,
                                ...(!hasWorkerSession ? { 'data-worker-placeholder': 'true' } : {}),
                            }}
                            // #312 u2：bot 卡与 Work 标题块点击合一（同一动作：展开/折叠 + 打开聊天窗口）
                            onClick={onCardClick}
                        />
                    </div>
                    {readyForAccept ? (
                        // 审批状态区块：高亮（amber = 待处理）+ **在 bot panel 下方、不随折叠隐藏**
                        // （2026-12-30 用户）；卡片其它位置保持普通色
                        <div
                            className="flex flex-col gap-1 border-t border-amber-500/40 bg-amber-500/10 px-2 py-1"
                            data-work-approval={work.id}
                        >
                            {rejectKey === cardKey ? (
                                rejectControls(cardKey, work.id)
                            ) : (
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="min-w-0 flex-1 text-amber-600">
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
                    <div className="relative">
                    <button
                        type="button"
                        data-work-card={work.id}
                        aria-expanded={expanded}
                        title={
                            expanded
                                ? '收起 Work 卡片（并打开聊天窗口）'
                                : '展开 Work 卡片（WorkItem / worker / 验收）并打开聊天窗口'
                        }
                        className="flex w-full min-w-0 flex-col gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                        onClick={onCardClick}
                    >
                        {/* #312 u1：第一行 = 折叠箭头 + #编号 + 优先级 + 标签区（事实 + 多标签）；标题单独下一行 */}
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5 pr-6">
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
                            {opts.legacy === true ? (
                                <span className="shrink-0 rounded-full border border-border px-1.5">历史任务</span>
                            ) : null}
                            <span
                                className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1"
                                data-work-tags={workTags.join(',')}
                                data-work-tags-id={work.id}
                            >
                                {workTags.map((tag) => (
                                    <span
                                        key={tag}
                                        className={`shrink-0 rounded-full border border-border px-1.5 ${WORK_TAG_TONE[tag]}`}
                                        data-work-tag={tag}
                                        data-work-tag-label={WORK_TAG_LABEL[tag]}
                                        {...(tag === 'parked' ? { 'data-work-parked': work.id } : {})}
                                        title={
                                            tag === 'parked'
                                                ? '已搁置：watch 不会巡检这个 Work（可在右上菜单恢复）'
                                                : `Work 标签：${WORK_TAG_LABEL[tag]}（事实标签；各自独立并存）`
                                        }
                                    >
                                        {WORK_TAG_LABEL[tag]}
                                    </span>
                                ))}
                            </span>
                            {workReviewState === 'pending' ? null : <ReviewStateBadge state={workReviewState} />}
                        </div>
                        <div className="min-w-0 break-words pl-3.5" data-work-title>
                            {chatTitle(work)}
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
                    {/* 右上角更多菜单（2026-12-30 用户）：显示源码 = 这张卡整体的 YAML 原始数据 */}
                    <span className="absolute right-1 top-1" data-work-more={work.id}>
                        <MenuButton
                            size="icon-2xs"
                            title="Work 更多操作"
                            items={[
                                ...(work.status === 'closed'
                                    ? []
                                    : [
                                          {
                                              key: 'intent',
                                              label: parked ? '恢复（取消搁置）' : '搁置（watch 不扫）',
                                              icon: parked ? (
                                                  <PlayCircle className="size-3.5" />
                                              ) : (
                                                  <PauseCircle className="size-3.5" />
                                              ),
                                              onClick: () =>
                                                  void act(cardKey, () =>
                                                      diy.works.update({
                                                          id: work.id,
                                                          intent: parked ? 'active' : 'parked',
                                                      }),
                                                  ),
                                          },
                                      ]),
                                {
                                    key: 'workdir',
                                    label: '工作目录',
                                    icon: <FolderOpen className="size-3.5" />,
                                    onClick: () =>
                                        setWorkDirTarget({ workId: work.id, workTitle: chatTitle(work) }),
                                },
                                {
                                    key: 'source',
                                    label: '显示源码',
                                    icon: <Code2 className="size-3.5" />,
                                    onClick: () =>
                                        openSource({
                                            title: `Work 源码 · #${typeof number === 'number' ? number : '?'} ${chatTitle(work)}`,
                                            load: () => loadWorkSourceOf(work.id),
                                        }),
                                },
                            ]}
                        />
                    </span>
                    </div>
                {!expanded ? null : (
                    <>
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
            </div>
        );
    };

    return (
        <div
            ref={columnRef}
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-y-auto p-3 text-xs"
            data-bot-side-column
        >
            <BotCard
                kind="dir"
                chatId={chat.id}
                name={chatTitle(chat)}
                author={{
                    id: dirBot?.id ?? '',
                    name: dirBot?.name ?? 'bot',
                    color: dirBot?.color ?? '',
                    role: 'bot',
                }}
                running={dirBotRunning}
                broken={dirBotBroken}
                active={selectedChat?.id === chat.id && placeholderSelected === null}
                title="回到 dir bot 管理者会话"
                dataAttrs={{ 'data-dir-bot-entry': 'true' }}
                onClick={() => {
                    setSelectedPlaceholderWorkId(null);
                    clearWorkPlaceholder();
                    if (activeWorkerSessionId !== null) {
                        navigate(addressOf('project', chat.id.replace(/^proj:/, '')));
                    }
                }}
            />

            <div className="mt-2 font-medium">Works ({activeWorks.length})</div>
            {activeWorks.length === 0 ? <div className="text-muted-foreground">（没有进行中的 Work）</div> : null}
            {activeWorks.map((work) => renderWorkCard(work))}

            {historyWorks.length > 0 ? (
                <div className="mt-2" data-history-works>
                    <button
                        type="button"
                        data-history-toggle
                        title="历史工作（closed Work + 无 WorkItem 的旧 Work）—— 点开/收起（不进上下文；默认先加载 100 条）"
                        className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent"
                        onClick={() => setHistoryOpen((open) => !open)}
                    >
                        <span className="shrink-0">{historyOpen ? '▾' : '▸'}</span>
                        <span className="min-w-0 flex-1">历史工作 ({historyWorks.length})</span>
                    </button>
                    {historyOpen ? (
                        <>
                            {historyWorks.slice(0, historyLimit).map((work) => {
                                const summary = summaries[work.id];
                                const isLegacy = work.status !== 'closed' && summary?.total === 0;
                                return (
                                    <div key={work.id} className="mt-1" data-history-work={work.id}>
                                        {renderWorkCard(work, { history: true, legacy: isLegacy })}
                                    </div>
                                );
                            })}
                            {historyWorks.length > historyLimit ? (
                                <button
                                    type="button"
                                    data-history-more
                                    title="再加载 100 条历史工作"
                                    className="mt-1 flex w-full min-w-0 items-center justify-center rounded border border-dashed border-border px-2 py-1 text-muted-foreground hover:bg-accent"
                                    onClick={() => setHistoryLimit((n) => n + HISTORY_PAGE)}
                                >
                                    加载更多（已显示 {Math.min(historyLimit, historyWorks.length)} / {historyWorks.length}）
                                </button>
                            ) : null}
                        </>
                    ) : null}
                </div>
            ) : null}

            {detail !== null ? (
                <WorkItemDetailDialog target={detail} onClose={() => setDetail(null)} onChanged={reloadSummaries} />
            ) : null}
            {workDirTarget !== null ? (
                <WorkDirDialog
                    workId={workDirTarget.workId}
                    workTitle={workDirTarget.workTitle}
                    onClose={() => setWorkDirTarget(null)}
                />
            ) : null}
        </div>
    );
}
