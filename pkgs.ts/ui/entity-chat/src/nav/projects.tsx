// nav/projects.tsx —— 内建来源①：bot 列表（批 15 / 新 Work 模型 UI：bot 行下不再挂 Work 子项）。
//
// 设计：
//   · 侧栏只列 bot（项目 / dir bot 房）—— Work 是 bot 的内部工作，不再作为导航树节点；
//   · bot 行下一条「蜂窝」：**一格 = 一个未归档的 Work**（u78；u83 四态；u85 挂 worker 活动；
//     u86 加第三档「多行丰富」大头像式）。一格只说主状态，优先级：
//       出错红（broken）> 待答 ?（pendingAsks）> 在跑绿闪（activity.running，真的有轮在跑）
//       > 已开工淡（有执行者历史，当前没在跑）> 未开工空框（还没派过 worker）。
//
//     **在跑只认 activity.running**（不认租约 active）：刚派完 worker 时租约已 active 但 worker
//     还没开跑 —— 那时不能闪；阀值跟主 bot 的 running（useRunningOf）同一口径。
//     在跑的动效也是主 bot 状态图标那一份（statusMotion：呼吸 / 扩散 / 旋转，用户偏好共用）。
//     worker 活动来自服务端按 Work 投影的 `worksWorker.list().activity`（u85）——
//     worker 会话不进 chat.list，界面自己算不出 running / queued / pendingAsks / unread / broken。
//   · closed 的 Work 不占格子（历史区已有入口）。铺不下就自动换行（不截断）。
//   · 密度三档（`honeyDensity.ts`）：
//       one-line 单行        —— 小格挤在 bot 行里；
//       two-line 多行简单    —— bot 行 + 下一行小格；
//       rich 多行丰富        —— 大头像式：worker 首字母块（带 bot 颜色）+ 状态环/角标（可同时表达
//                               多个：在跑=绿环呼吸 / 待答=? 角标 / 出错=红边 / 排队=沙漏角标 /
//                               已开工停工=实心静态），hover 给全（work 标题 + worker 名 + 状态 +
//                               最后活动），点击开 worker 会话（沿用 diy:open-worker）。
//   · 租约变更走项目房广播 `worker.changed`（Work #281）：收到即重拉 worksWorker.list；5s 轮询留作兜底。
//
// 三块内建来源都长这样：导出一个 `NavSource`，注册在 `nav/index.ts`。

import { Hourglass, Plus } from 'lucide-react';
import * as React from 'react';

import { ChatRow } from '../components/ChatRow';
import { chatTitle, formatActivityAgo, formatAtAbsolute, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { actions, diy, useBots, useChats, useWorks } from '../store';
import { useStatusMotion, type StatusMotion } from '../statusMotion';
import { useHoneyDensity } from './honeyDensity';

export type LeaseLite = {
    workId?: string;
    workerBotId?: string;
    sessionId?: string;
    status?: string;
    fencingToken?: number;
    startedAt?: number;
};

/** 服务端按 Work 投影的 worker 会话活动（u85；`worksWorker.list().activity[workId]`） */
export type WorkerActivity = {
    running?: boolean;
    queued?: number;
    pendingAsks?: number;
    unread?: number;
    broken?: boolean;
};

/** 一格的主状态（u85 五态；优先级见 `cellStateOf`） */
export type BeeState = 'error' | 'asking' | 'running' | 'paused' | 'unstarted';

/** 丰富格需要的最小 bot 信息（名字 / 颜色；`store` 的 bots 表结构兼容） */
export type BotLite = { name?: string; color?: string };

/** 一格（小格 / 丰富格共用一份投影；render 只按 density 选画法） */
export type CellView = {
    workId: string;
    workTitle: string;
    state: BeeState;
    /** 该 Work 最新一张租约（active 或历史）；未开工 = 无 */
    lease?: LeaseLite;
    /** 服务端按 Work 投影的 worker 活动（缺省 = 老服务端 / 没数据） */
    activity?: WorkerActivity;
    /** 有 worker 会话（lease.sessionId）即可点开（沿用 diy:open-worker） */
    clickable: boolean;
    /** 小格 label / aria-label / tooltip 的那一句话 */
    label: string;
    workerName: string;
    workerColor?: string;
    lastActivityAt?: number;
};

/** 蜂窝含义（title/aria-label 用一份，别两处各写） */
function honeyHint(count: number): string {
    return (
        `一格 = 一个未归档 Work（共 ${count} 个）：` +
        '红=worker 出错｜?=worker 待答｜亮绿闪=worker 在跑（真的有轮在运行，可点开 worker 会话）｜' +
        '淡实心=已开工、当前没在跑｜空框=未开工（还没派过 worker）｜已归档的不占格子'
    );
}

/** 每个 Work 只认最新一张租约（fencing token 每 Work 单调 +1；同 token 退 createdAt） */
function latestLeaseByWork(leases: readonly LeaseLite[]): Map<string, LeaseLite> {
    const latest = new Map<string, LeaseLite>();
    for (const lease of leases) {
        const workId = lease.workId;
        if (workId === undefined || workId === '') continue;
        const prev = latest.get(workId);
        if (prev === undefined) {
            latest.set(workId, lease);
            continue;
        }
        const token = lease.fencingToken ?? 0;
        const prevToken = prev.fencingToken ?? 0;
        const createdAt = lease.startedAt ?? 0;
        const prevAt = prev.startedAt ?? 0;
        if (token > prevToken || (token === prevToken && createdAt >= prevAt)) latest.set(workId, lease);
    }
    return latest;
}

/**
 * 一格的主状态（u85）：**一格只说一件事**，按优先级取第一个成立的：
 *   出错红（broken）> 待答 ?（pendingAsks）> 在跑绿闪（activity.running）
 *   > 已开工淡（有执行者历史）> 未开工空框（还没有执行者）。
 *
 * 在跑不认「租约 active」：刚派完 worker 时租约已经 active，但 worker 可能还没开跑 ——
 * 那时闪就是误报（用户 2026-12-30 报的「分配完 worker 后没运行也闪」）。与主 bot 的
 * running（真实有轮在跑）同一个口径。
 */
export function cellStateOf(input: { lease?: LeaseLite; activity?: WorkerActivity }): BeeState {
    const { lease, activity } = input;
    if (activity?.broken === true) return 'error';
    if ((activity?.pendingAsks ?? 0) > 0) return 'asking';
    if (activity?.running === true) return 'running';
    if (lease !== undefined) return 'paused';
    return 'unstarted';
}

function cellLabelOf(input: {
    workTitle: string;
    state: BeeState;
    activity?: WorkerActivity;
    clickable: boolean;
}): string {
    const { workTitle, state, activity, clickable } = input;
    const openHint = clickable ? '（点开 worker 会话）' : '';
    if (state === 'error') return `${workTitle} · worker 出错（上一轮要处理）${openHint}`;
    if (state === 'asking') {
        return `${workTitle} · worker 待答（${activity?.pendingAsks ?? 1} 个提问等你回答）${openHint}`;
    }
    if (state === 'running') {
        return clickable
            ? `${workTitle} · worker 在跑（点开 worker 会话）`
            : `${workTitle} · worker 在跑（没有 session，不可点）`;
    }
    if (state === 'paused') return `${workTitle}（已开工，当前没在跑）`;
    return `${workTitle}（未开工，还没有执行者）`;
}

/** 丰富格 hover 的状态文案（含排队 / 未读这类次要角标，小格放不下就在 hover 给全） */
function cellStateTextOf(cell: CellView): string {
    const act = cell.activity;
    const base =
        cell.state === 'error'
            ? '出错（上一轮要处理）'
            : cell.state === 'asking'
              ? `待答（${act?.pendingAsks ?? 1} 个提问等你回答）`
              : cell.state === 'running'
                ? 'worker 在跑'
                : cell.state === 'paused'
                  ? '已开工，当前没在跑'
                  : '未开工';
    const extras: string[] = [];
    // 次要事实（被主状态盖住的待答 / 排队 / 未读）不丢：hover 里补齐（用户 2026-12-29：丰富格「hover 给全」）
    if ((act?.pendingAsks ?? 0) > 0 && cell.state !== 'asking') extras.push(`待答 ${act?.pendingAsks}`);
    if ((act?.queued ?? 0) > 0) extras.push(`排队 ${act?.queued}`);
    if ((act?.unread ?? 0) > 0) extras.push(`未读 ${act?.unread}`);
    return extras.length === 0 ? base : `${base} · ${extras.join(' · ')}`;
}

/** 丰富格的 hover 文案：work 标题 + worker 名 + 状态 + 最后活动时间（u86） */
export function richLabelOf(cell: CellView, now: number): string {
    const at = cell.lastActivityAt;
    const activity =
        at === undefined
            ? '还没有活动'
            : `${formatActivityAgo(at, now) ?? '—'}（${formatAtAbsolute(at) ?? '—'}）`;
    return `${cell.workTitle} · worker ${cell.workerName} · ${cellStateTextOf(cell)} · 最后活动 ${activity}`;
}

/**
 * 蜂窝一格 = 一个未归档 Work（u78 / u83 / u85）：
 * 主状态取 `cellStateOf`；worker 活动读服务端按 Work 投影的 `activity`（缺省 = 没有，退回租约四态）。
 */
export function cellsOf(
    projectId: string,
    works: Chat[],
    leases: LeaseLite[],
    activity: Record<string, WorkerActivity> = {},
    bots: Record<string, BotLite> = {},
): CellView[] {
    const openWorks = works.filter((work) => work.projectId === projectId && work.status !== 'closed');
    const latestByWork = latestLeaseByWork(leases);
    const cells: CellView[] = [];
    for (const work of openWorks) {
        const workTitle = chatTitle(work);
        const lease = latestByWork.get(work.id);
        const act = activity[work.id];
        const state = cellStateOf({
            ...(lease === undefined ? {} : { lease }),
            ...(act === undefined ? {} : { activity: act }),
        });
        const clickable = lease?.sessionId !== undefined && lease.sessionId !== '';
        const bot = lease?.workerBotId === undefined ? undefined : bots[lease.workerBotId];
        const botName = (bot?.name ?? '').trim();
        // worker bot 的名字由身份表现算（`#<Work 编号>`，见 bot-identities.ts）；
        // 没有租约 / 老数据叫 'bot' 时退回 'worker'，hover 里别出现两个「bot」。
        const workerName = botName === '' || botName === 'bot' ? 'worker' : botName;
        const rawAt = (work as unknown as Record<string, unknown>)['lastActivityAt'];
        const lastActivityAt = typeof rawAt === 'number' && Number.isFinite(rawAt) ? rawAt : undefined;
        cells.push({
            workId: work.id,
            workTitle,
            state,
            ...(lease === undefined ? {} : { lease }),
            ...(act === undefined ? {} : { activity: act }),
            clickable,
            label: cellLabelOf({ workTitle, state, activity: act, clickable }),
            workerName,
            ...(bot?.color === undefined || bot.color === '' ? {} : { workerColor: bot.color }),
            ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
        });
    }
    return cells;
}

const CELL_CLASS: Record<BeeState, string> = {
    error: 'bg-destructive',
    asking: 'bg-sky-500',
    running: 'bg-emerald-500',
    paused: 'bg-emerald-500/30',
    unstarted: 'border border-muted-foreground/50',
};

/**
 * 在跑格子的动效（与导航主 bot 的状态图标同构）：读同一份 statusMotion 偏好。
 *   breathe → animate-pulse + wb-status-glow；spin → wb-status-spin；ping → 额外画一层扩散环。
 */
function runningMotionClass(motion: StatusMotion): string {
    if (motion === 'spin') return 'wb-status-spin';
    if (motion === 'breathe') return 'animate-pulse wb-status-glow';
    return '';
}

function RunningPing({ round }: { round?: boolean }): React.JSX.Element {
    return (
        <span
            aria-hidden
            className={`pointer-events-none absolute inset-0 animate-ping bg-emerald-500/40 ${
                round === true ? 'rounded-full' : 'rounded-xs'
            }`}
        />
    );
}

/** 待答角标 `?`（小格与丰富格共用形状；颜色沿用 design.md 状态色里的 sky） */
function AskDot({ small = false }: { small?: boolean }): React.JSX.Element {
    return (
        <span
            aria-hidden
            className={`pointer-events-none absolute flex items-center justify-center rounded-full bg-sidebar font-semibold leading-none text-sky-500 ${
                small ? '-right-1.5 -top-1.5 size-3 text-xs' : '-right-1 -top-1 size-4 text-xs ring-1 ring-sky-500/40'
            }`}
        >
            ?
        </span>
    );
}

/** 排队角标（沙漏，琥珀）：丰富格可同时表达多个状态时用 */
function QueuedBadge(): React.JSX.Element {
    return (
        <span
            aria-hidden
            className="pointer-events-none absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-sidebar text-amber-500 ring-1 ring-amber-500/40"
        >
            <Hourglass className="size-3" strokeWidth={2.2} />
        </span>
    );
}

/** 触发器：点格子开 worker 会话（沿用全页面的 diy:open-worker 入口） */
function openWorkerOf(cell: CellView): void {
    if (!cell.clickable || cell.lease === undefined) return;
    window.dispatchEvent(new CustomEvent('diy:open-worker', { detail: cell.lease }));
}

/** 小格蜂窝（单行 / 多行简单）：一格一个主状态 */
function Honeycomb({ cells, inline }: { cells: CellView[]; inline?: boolean }) {
    const motion = useStatusMotion();
    if (cells.length === 0) return null;
    const size = inline ? 'size-1.5' : 'size-2';
    const hint = honeyHint(cells.length);
    return (
        <div
            className={`flex shrink-0 flex-wrap items-center gap-1 ${inline ? '' : 'ml-8 mt-1'}`}
            data-honeycomb={inline ? 'inline' : 'below'}
            data-honey-count={cells.length}
            title={hint}
            aria-label={hint}
        >
            {cells.map((cell) => {
                // 在跑动效与主 bot 同构（同一份 statusMotion 偏好）；其他状态无动效
                const motionClass = cell.state === 'running' ? runningMotionClass(motion) : '';
                // 可点（有 worker 会话）vs 不可点：环 + hover 环 + cursor-pointer 只给可点的
                const tone = cell.clickable
                    ? `${CELL_CLASS[cell.state]} ${motionClass} cursor-pointer ring-1 ring-foreground/25 hover:ring-2 hover:ring-foreground/50`
                    : `${CELL_CLASS[cell.state]} ${motionClass} cursor-default`;
                return (
                    <button
                        key={cell.workId}
                        type="button"
                        title={cell.label}
                        aria-label={cell.label}
                        aria-disabled={cell.clickable ? undefined : true}
                        tabIndex={cell.clickable ? 0 : -1}
                        data-honey-cell={cell.state}
                        data-honey-work={cell.workId}
                        data-honey-clickable={cell.clickable ? 'true' : 'false'}
                        className={`relative ${size} rounded-xs ${tone}`}
                        onClick={(event) => {
                            event.stopPropagation();
                            openWorkerOf(cell);
                        }}
                    >
                        {cell.state === 'running' && motion === 'ping' ? <RunningPing /> : null}
                        {cell.state === 'asking' ? <AskDot small /> : null}
                    </button>
                );
            })}
        </div>
    );
}

const RICH_RING: Record<BeeState, string> = {
    error: 'ring-2 ring-destructive',
    asking: 'ring-2 ring-sky-500',
    running: 'ring-2 ring-emerald-500',
    // 已开工停工 = 实心静态（底色见 richStyleOf 的 38% 混合；无 bot 颜色时退成淡底）
    paused: '',
    unstarted: 'border border-dashed border-muted-foreground/50 text-muted-foreground',
};

/** 首字母块取 Work 标题首字（worker 名现在统一 'worker'，取它分不出是哪件事） */
function initialOf(cell: CellView): string {
    const source = cell.workTitle.trim() || cell.workerName.trim();
    const chars = Array.from(source);
    return chars.length === 0 ? '?' : chars[0]!.toUpperCase();
}

/** 头像块的 bot 颜色：字色 = bot.color，底色 = 同色 22%（已开工停工 38% = 更实的静态填充） */
function richStyleOf(cell: CellView): React.CSSProperties | undefined {
    if (cell.state === 'unstarted' || cell.workerColor === undefined) return undefined;
    const mix = cell.state === 'paused' ? 38 : 22;
    return {
        color: cell.workerColor,
        background: `color-mix(in oklab, ${cell.workerColor} ${mix}%, transparent)`,
    };
}

/** 多行丰富（u86）：大头像式——状态用 环 + 角标 同时表达多个 */
function RichHoneycomb({ cells }: { cells: CellView[] }) {
    const motion = useStatusMotion();
    if (cells.length === 0) return null;
    const hint = honeyHint(cells.length);
    const now = Date.now();
    return (
        <div
            className="ml-8 mt-1.5 flex shrink-0 flex-wrap items-center gap-2"
            data-honeycomb="rich"
            data-honey-density="rich"
            data-honey-count={cells.length}
            title={hint}
            aria-label={hint}
        >
            {cells.map((cell) => {
                const label = richLabelOf(cell, now);
                // 在跑动效与主 bot 同构（同一份 statusMotion 偏好）
                const motionClass = cell.state === 'running' ? runningMotionClass(motion) : '';
                const tone = `${RICH_RING[cell.state]} ${motionClass}`;
                const fallbackFill =
                    cell.workerColor === undefined && cell.state !== 'unstarted'
                        ? 'bg-foreground/10 text-foreground'
                        : '';
                const interactive = cell.clickable ? 'cursor-pointer hover:brightness-110' : 'cursor-default';
                return (
                    <button
                        key={cell.workId}
                        type="button"
                        title={label}
                        aria-label={label}
                        aria-disabled={cell.clickable ? undefined : true}
                        tabIndex={cell.clickable ? 0 : -1}
                        data-honey-cell={cell.state}
                        data-honey-work={cell.workId}
                        data-honey-clickable={cell.clickable ? 'true' : 'false'}
                        data-honey-rich="true"
                        className={`relative flex size-7 items-center justify-center rounded-full text-xs font-medium ${tone} ${fallbackFill} ${interactive}`}
                        style={richStyleOf(cell)}
                        onClick={(event) => {
                            event.stopPropagation();
                            openWorkerOf(cell);
                        }}
                    >
                        {cell.state === 'running' && motion === 'ping' ? <RunningPing round /> : null}
                        <span aria-hidden>{initialOf(cell)}</span>
                        {(cell.activity?.pendingAsks ?? 0) > 0 ? <AskDot /> : null}
                        {(cell.activity?.queued ?? 0) > 0 ? <QueuedBadge /> : null}
                    </button>
                );
            })}
        </div>
    );
}

function ProjectsBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了一条消息（`lastActivity` 变了）时这个引用不变，
    // 块本身不重渲 —— 那一行的「最后活动」由行自己订阅。
    const chats = useChats();
    const works = useWorks();
    const bots = useBots();
    const { open, host } = context;
    // 拉 worker 租约 + 按 Work 投影的 worker 活动（u85）：收到项目房广播 `lease.changed` /
    // 重连 `ready` 时即时重拉；5s 轮询降为兜底（传输层没有 watch 的宿主 / 丢事件时靠它）
    const [leases, setLeases] = React.useState<LeaseLite[]>([]);
    const [activity, setActivity] = React.useState<Record<string, WorkerActivity>>({});
    /**
     * 全局活动流（实例级）报的「正在跑的会话 id」集合：worker 会话开跑 / 停那一瞬间就更新
     * 蜂窝的在跑态（不等 5s 轮询 / worker.changed）。null = 活动流还没来过帧（用 activity 列表的值）。
     */
    const [runningSessions, setRunningSessions] = React.useState<ReadonlySet<string> | null>(null);
    const aliveRef = React.useRef(true);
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
    // 蜂窝只画未归档 Work（`cellsOf` 滤掉 closed）——活动也只算这些：
    // 以前不带过滤拉全量，200 多个历史 Work 每个都要查一轮上一轮结局（#263）。
    const openWorkKey = React.useMemo(
        () =>
            works
                .filter((work) => work.status !== 'closed')
                .map((work) => work.id)
                .join(','),
        [works],
    );
    const load = React.useCallback((): void => {
        const api = (
            diy as unknown as {
                worksWorker?: {
                    list: (i?: Record<string, unknown>) => Promise<{
                        workers: LeaseLite[];
                        activity?: Record<string, WorkerActivity>;
                    }>;
                };
            }
        ).worksWorker;
        if (api === undefined) return;
        const workIds = openWorkKey === '' ? [] : openWorkKey.split(',');
        void api
            .list(workIds.length === 0 ? { activity: false } : { workIds })
            .then((res) => {
                if (!aliveRef.current) return;
                setLeases(res.workers ?? []);
                setActivity(res.activity ?? {});
            })
            .catch(() => {
                /* 拉不到就空：下一轮轮询 / 广播再试 */
            });
    }, [openWorkKey]);
    React.useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);
    React.useEffect(() => {
        load();
        const timer = setInterval(load, 5000);
        return () => clearInterval(timer);
    }, [load]);
    const allProjects = chats.filter((chat) => chat.type === 'project');
    const projects = allProjects;
    const projectIdsKey = projects.map((project) => project.id).join('\n');
    React.useEffect(() => {
        if (projectIdsKey === '') return;
        const offs: Array<() => void> = [];
        for (const projectId of projectIdsKey.split('\n')) {
            const off = diy.watch?.(projectId, (event) => {
                if (event.kind === 'worker.changed' || event.kind === 'ready') load();
                // Work 行增删改 / 验收 / 归档：重拉 Works 投影（蜂窝只画未归档 Work）
                if (event.kind === 'ledger.changed') void actions.refresh();
            });
            if (typeof off === 'function') offs.push(off);
        }
        return () => {
            for (const off of offs) off();
        };
    }, [projectIdsKey, load]);

    // 在跑以全局活动流为准（真的有一轮在跑）：按租约的 sessionId 映射回 Work；
    // 活动流尚未报到时用 worksWorker.list 的 activity（5s 轮询兼底）。
    const liveActivity = React.useMemo(() => {
        if (runningSessions === null) return activity;
        const merged: Record<string, WorkerActivity> = { ...activity };
        for (const lease of leases) {
            const workId = lease.workId;
            const sessionId = lease.sessionId;
            if (workId === undefined || workId === '' || sessionId === undefined || sessionId === '') continue;
            merged[workId] = { ...merged[workId], running: runningSessions.has(sessionId) };
        }
        return merged;
    }, [activity, leases, runningSessions]);

    return (
        <>
            {open && allProjects.length === 0 && (
                <p className="mx-2 rounded-lg border border-dashed px-2 py-2 text-[11px] leading-relaxed text-muted-foreground">
                    还没有项目。点上面的 <Plus className="inline size-3" /> 从本机目录建一个。
                </p>
            )}

            {projects.map((project) => (
                <ProjectRow
                    key={project.id}
                    project={project}
                    works={works}
                    leases={leases}
                    activity={liveActivity}
                    bots={bots}
                    compact={!open}
                    onCreateWork={host.onCreateWork}
                    onRequestDelete={host.onRequestDelete}
                />
            ))}
        </>
    );
}

/**
 * 一个 bot 行（+ 它的一条蜂窝状态）。
 *
 * 不再渲染 Work 子行（批 15）：Work 从 bot 页（右栏 Work 面板 / 上浮流）进入。
 */
const ProjectRow = React.memo(function ProjectRow({
    project,
    works,
    leases,
    activity,
    bots,
    compact,
    onCreateWork,
    onRequestDelete,
}: {
    project: Chat;
    /** 批 15：只用来算蜂窝状态，不再当导航子行渲染 */
    works: Chat[];
    leases: LeaseLite[];
    activity: Record<string, WorkerActivity>;
    bots: Record<string, BotLite>;
    compact: boolean;
    onCreateWork: (projectId: string) => void;
    onRequestDelete: (chat: Chat) => void;
}) {
    const { id } = project;
    const cells = React.useMemo(() => cellsOf(id, works, leases, activity, bots), [id, works, leases, activity, bots]);
    const density = useHoneyDensity();
    const create = React.useCallback(() => onCreateWork(id), [onCreateWork, id]);
    const oneLine = density === 'one-line';
    return (
        <div className={compact ? 'mb-1' : 'mb-2'}>
            <ChatRow
                chat={project}
                compact={compact}
                onCreateWork={create}
                onRequestDelete={onRequestDelete}
                trailing={oneLine && !compact ? <Honeycomb cells={cells} inline /> : undefined}
            />
            {compact || oneLine ? null : density === 'rich' ? (
                <RichHoneycomb cells={cells} />
            ) : (
                <Honeycomb cells={cells} />
            )}
        </div>
    );
});

export const projectsSource: NavSource = {
    id: 'core:projects',
    render: (context) => <ProjectsBlock context={context} />,
};

/** 项目 id → 名字：历史任务是跨项目的（不挂在任何项目下），行上得自己写清楚属于哪个项目 */
export function projectNamesOf(chats: Chat[]): Map<string, string> {
    return new Map(chats.filter((chat) => chat.type === 'project').map((project) => [project.id, chatTitle(project)]));
}
