// nav/projects.tsx —— 内建来源①：bot 列表（批 15 / 新 Work 模型 UI：bot 行下不再挂 Work 子项）。
//
// 设计：
//   · 侧栏只列 bot（项目 / dir bot 房）—— Work 是 bot 的内部工作，不再作为导航树节点；
//   · bot 行下一条「蜂窝」：**一格 = 一个未归档的 Work**（u78；u83 四态；u85 挂 worker 活动；
//     u86 加第三档「多行丰富」大头像式；#310 接共享 Work 状态；#347 u1 方向 A：事实 + 多标签）。
//     语义 = workState.ts 的 workTagsOf（独立标签并存，不互吞：待审不被待验收盖住）；
//     一格只画一个色点 = workVisualStateOf（视觉选色，取第一优先；hover 给全部标签）：
//       出错红 > 待答 ? > 在跑绿闪 > 待验收橙✓（WorkItem 全 done/closed，等你验收）
//       > 待审（review_state=pending）> 已开工/已搁置淡实心 > 未开工空框。
//
//     **在跑只认 activity.running**（不认租约 active）：刚派完 worker 时租约已 active 但 worker
//     还没开跑 —— 那时不能闪；阀值跟主 bot 的 running（useRunningOf）同一口径。
//     在跑的动效也是主 bot 状态图标那一份（statusMotion：呼吸 / 扩散 / 旋转，用户偏好共用）。
//     worker 活动来自服务端按 Work 投影的 `worksWorker.list().activity`（u85）——
//     worker 会话不进 chat.list，界面自己算不出 running / queued / pendingAsks / unread / broken。
//   · closed 的 Work 不占格子（历史在 bot 页 Works 里看）。铺不下就自动换行（不截断）。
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

import type { WorkReviewState } from '@diy-agent/chat-transport-rpc';

import { ChatRow } from '../components/ChatRow';
import { chatTitle, formatActivityAgo, formatAtAbsolute, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { actions, diy, useBots, useChats, useSelectedChat, useWorks } from '../store';
import {
    BOT_STATE_DASHED,
    BOT_STATE_DOT,
    botStateMotionClass,
    botStatePings,
    type BotState,
} from '../botState';
import {
    WORK_REVIEW_STATE_LABEL,
    workFactsOf,
    workReviewStateOf,
    workTagsOf,
    workVisualStateOf,
    type WorkTag,
} from '../workState';
import { ContextWindowArc, useSessionWindowRatio } from '../contextWindow';
import { useStatusMotion } from '../statusMotion';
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

/** 一格的主状态（u85 五态；= 共享的 bot 状态口径 `BotState`，见 botState.ts） */
export type BeeState = BotState;

/** 丰富格需要的最小 bot 信息（名字 / 颜色；`store` 的 bots 表结构兼容） */
export type BotLite = { name?: string; color?: string };

/** 一格（小格 / 丰富格共用一份投影；render 只按 density 选画法） */
export type WorkItemsSummary = {
    /** 这个 Work 的 WorkItem 总数 */
    total: number;
    /** 还没 done/closed 的条数（0 = 全部收口 → 待验收） */
    open: number;
};

export type CellView = {
    workId: string;
    workTitle: string;
    /** 语义标签（全部成立的独立标签；workState.ts workTagsOf） */
    tags: WorkTag[];
    /** 视觉选色（一格一个色点/动效；workVisualStateOf，不是语义主状态） */
    state: BeeState;
    /** 评审态（次要素；hover 里补齐） */
    reviewState: WorkReviewState;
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
        `一格 = 一个未归档 Work（共 ${count} 个）；色点只取第一优先，hover 给全部标签：` +
        '红=worker 出错｜?=worker 待答｜亮绿闪=worker 在跑（真的有轮在运行，可点开 worker 会话）｜' +
        '橙✓=待验收（WorkItem 全部完成，等你验收）｜蓝=待审（评审等复核）｜' +
        '淡实心=已开工或已搁置（当前没在跑）｜空框=未开工（没有执行者、WorkItem 和活动）｜已归档的不占格子'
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

/** 一格的状态事实输入（lease 只用于可点/worker 名，**不参与开工判定**；#347 u1） */
export interface CellStateInput {
    lease?: LeaseLite;
    status?: string;
    reviewState?: string;
    intent?: string;
    activity?: WorkerActivity;
    itemsTotal?: number;
    itemsOpen?: number;
    hasExecutor?: boolean;
    updatedAt?: number;
    lastActivityAt?: number;
}

/** 一格的全部语义标签（workState.ts 唯一口径；蜂窝/卡片共用） */
export function cellTagsOf(input: CellStateInput): WorkTag[] {
    const { activity } = input;
    return workTagsOf({
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.reviewState === undefined ? {} : { reviewState: input.reviewState }),
        ...(input.intent === undefined ? {} : { intent: input.intent }),
        ...(input.itemsTotal === undefined ? {} : { itemsTotal: input.itemsTotal }),
        ...(input.itemsOpen === undefined ? {} : { itemsOpen: input.itemsOpen }),
        ...(input.hasExecutor === undefined ? {} : { hasExecutor: input.hasExecutor }),
        ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
        ...(input.lastActivityAt === undefined ? {} : { lastActivityAt: input.lastActivityAt }),
        ...(activity === undefined
            ? {}
            : {
                  activity: {
                      ...(activity.broken === undefined ? {} : { broken: activity.broken }),
                      ...(activity.pendingAsks === undefined ? {} : { pendingAsks: activity.pendingAsks }),
                      ...(activity.running === undefined ? {} : { running: activity.running }),
                  },
              }),
    });
}

/**
 * 一格的**视觉选色**（#347 u1：取第一优先，不是语义主状态；语义看 `cellTagsOf`）：
 *   出错红 > 待答 ? > 在跑绿闪 > 待验收 > 待审 > 已开工/已搁置（淡实心）> 未开工（空框）。
 * 在跑不认「租约 active」；开工看 workState.workStartedOf（有执行者 ∨ 有 WorkItem ∨ 有活动）。
 */
export function cellStateOf(input: CellStateInput): BeeState {
    const tags = cellTagsOf(input);
    if (tags.includes('archived')) return 'unstarted';
    return workVisualStateOf(tags);
}

/** 单个标签的人话（蜂窝 label / 卡片共用；未开工按新定义说清缺什么） */
function tagTextOf(tag: WorkTag, input: { activity?: WorkerActivity; clickable: boolean }): string {
    switch (tag) {
        case 'archived':
            return '已归档';
        case 'error':
            return 'worker 出错（上一轮要处理）';
        case 'asking':
            return `worker 待答（${input.activity?.pendingAsks ?? 1} 个提问等你回答）`;
        case 'running':
            return input.clickable
                ? 'worker 在跑（点开 worker 会话）'
                : 'worker 在跑（没有 session，不可点）';
        case 'awaiting':
            return '待验收（WorkItem 已全部完成，等你验收）';
        case 'reviewing':
            return '待审（评审等复核）';
        case 'parked':
            return '已搁置（watch 不扫）';
        case 'started':
            return '已开工，当前没在跑';
        case 'unstarted':
            return '未开工（没有执行者、WorkItem 和活动）';
    }
}

function cellLabelOf(input: {
    workTitle: string;
    tags: WorkTag[];
    activity?: WorkerActivity;
    clickable: boolean;
}): string {
    const parts = input.tags.map((tag) =>
        tagTextOf(tag, {
            ...(input.activity === undefined ? {} : { activity: input.activity }),
            clickable: input.clickable,
        }),
    );
    return `${input.workTitle} · ${parts.join(' · ')}`;
}

/** 丰富格 hover 的状态文案（全部标签 + 排队 / 未读这类次要角标，小格放不下就在 hover 给全） */
function cellStateTextOf(cell: CellView): string {
    const act = cell.activity;
    const parts = cell.tags.map((tag) =>
        tagTextOf(tag, {
            ...(act === undefined ? {} : { activity: act }),
            clickable: cell.clickable,
        }),
    );
    if ((act?.queued ?? 0) > 0) parts.push(`排队 ${act?.queued}`);
    if ((act?.unread ?? 0) > 0) parts.push(`未读 ${act?.unread}`);
    if (cell.reviewState !== 'not_requested' && cell.reviewState !== 'pending') {
        parts.push(`评审态：${WORK_REVIEW_STATE_LABEL[cell.reviewState]}`);
    }
    return parts.join(' · ');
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
    items: Record<string, WorkItemsSummary> = {},
): CellView[] {
    const openWorks = works.filter((work) => work.projectId === projectId && work.status !== 'closed');
    const latestByWork = latestLeaseByWork(leases);
    const cells: CellView[] = [];
    for (const work of openWorks) {
        const workTitle = chatTitle(work);
        const lease = latestByWork.get(work.id);
        const act = activity[work.id];
        const reviewState = workReviewStateOf(work);
        const item = items[work.id];
        const facts = workFactsOf(work);
        const tags = cellTagsOf({
            ...(lease === undefined ? {} : { lease }),
            ...(act === undefined ? {} : { activity: act }),
            ...(facts.status === undefined ? {} : { status: facts.status }),
            reviewState,
            ...(facts.intent === undefined ? {} : { intent: facts.intent }),
            ...(facts.hasExecutor === undefined ? {} : { hasExecutor: facts.hasExecutor }),
            ...(facts.updatedAt === undefined ? {} : { updatedAt: facts.updatedAt }),
            ...(facts.lastActivityAt === undefined ? {} : { lastActivityAt: facts.lastActivityAt }),
            ...(item === undefined ? {} : { itemsTotal: item.total, itemsOpen: item.open }),
        });
        const state = tags.includes('archived') ? 'unstarted' : workVisualStateOf(tags);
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
            tags,
            state,
            reviewState,
            ...(lease === undefined ? {} : { lease }),
            ...(act === undefined ? {} : { activity: act }),
            clickable,
            label: cellLabelOf({ workTitle, tags, ...(act === undefined ? {} : { activity: act }), clickable }),
            workerName,
            ...(bot?.color === undefined || bot.color === '' ? {} : { workerColor: bot.color }),
            ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
        });
    }
    return cells;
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

/** 待验收角标 ✓（橙，与审批区块同一个 amber 令牌）：小格 / 丰富格共用 */
function AwaitingBadge({ small = false }: { small?: boolean }): React.JSX.Element {
    return (
        <span
            aria-hidden
            data-honey-awaiting-badge
            className={`pointer-events-none absolute flex items-center justify-center rounded-full bg-sidebar font-semibold leading-none text-amber-500 ring-1 ring-amber-500/40 ${
                small ? '-right-1.5 -top-1.5 size-3 text-xs' : '-right-1 -top-1 size-4 text-xs'
            }`}
        >
            ✓
        </span>
    );
}

/** 待审角标「审」（sky，与待答同一套「等你处理」色）：丰富格用 */
function ReviewingBadge(): React.JSX.Element {
    return (
        <span
            aria-hidden
            data-honey-reviewing-badge
            className="pointer-events-none absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-sidebar text-xs font-semibold leading-none text-sky-500 ring-1 ring-sky-500/40"
        >
            审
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

/** 导航栏点 bot / subbot：先请求工作视图滚到对应卡片并聚焦（2026-12-31 Work #311） */
function requestBotFocus(kind: 'project' | 'worker', id: string): void {
    window.dispatchEvent(new CustomEvent('diy:focus-bot', { detail: { kind, id } }));
}

/** 触发器：点格子开 worker 会话（沿用全页面的 diy:open-worker 入口） */
function openWorkerOf(cell: CellView): void {
    if (!cell.clickable || cell.lease === undefined) return;
    if (typeof cell.lease.sessionId === 'string' && cell.lease.sessionId !== '') {
        requestBotFocus('worker', cell.lease.sessionId);
    }
    window.dispatchEvent(new CustomEvent('diy:open-worker', { detail: cell.lease }));
}

/** 小格蜂窝（单行 / 多行简单）：一格一个主状态 */
function Honeycomb({
    cells,
    inline,
    selectedSessionId,
}: {
    cells: CellView[];
    inline?: boolean;
    /** 当前选中的是哪个 worker 会话：对应那一格标出选中态（2026-12-30 用户） */
    selectedSessionId?: string;
}) {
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
                const motionClass = botStateMotionClass(cell.state, motion);
                // 可点（有 worker 会话）vs 不可点：环 + hover 环 + cursor-pointer 只给可点的
                // 选中的那一格（当前正看它的 worker 会话）加一圈 sky 描边 —— 与工作视图的选中态同一套颜色
                const selected =
                    selectedSessionId !== undefined && cell.lease?.sessionId === selectedSessionId;
                const tone = cell.clickable
                    ? `${BOT_STATE_DOT[cell.state]} ${motionClass} cursor-pointer ring-1 ring-foreground/25 hover:ring-2 hover:ring-foreground/50 ${
                          selected ? 'outline outline-2 outline-offset-1 outline-primary' : ''
                      }`
                    : `${BOT_STATE_DOT[cell.state]} ${motionClass} cursor-default`;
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
                        data-honey-selected={selected ? 'true' : undefined}
                        className={`relative ${size} rounded-xs ${tone}`}
                        onClick={(event) => {
                            event.stopPropagation();
                            openWorkerOf(cell);
                        }}
                    >
                        {botStatePings(cell.state, motion) ? <RunningPing /> : null}
                        {cell.state === 'asking' ? <AskDot small /> : null}
                        {cell.state === 'awaiting' ? <AwaitingBadge small /> : null}
                    </button>
                );
            })}
        </div>
    );
}


/**
 * 头像块取 Work 标题**前两个字**（只取一个字看不出是哪件事 —— 2026-12-30 用户；
 * worker 名统一 'worker'，取它分不出是哪件事）。
 */
function initialOf(cell: CellView): string {
    const source = cell.workTitle.trim() || cell.workerName.trim();
    const chars = Array.from(source).slice(0, 2);
    return chars.length === 0 ? '?' : chars.join('').toUpperCase();
}

/** 选中态 = 与标题栏按钮（workbench-shell `wb-tb-btn.on`）同一套主色效果（2026-12-30 用户：
 *  按钮选择全 app 统一，别自己换一套颜色）：主色 20% 底 + 主色 45% 描边 + 底部 2px 主色条。 */
const HONEY_SELECTED =
    'border-primary/45 bg-primary/20 after:absolute after:inset-x-1 after:bottom-px after:h-0.5 after:rounded after:bg-primary';

/** 丰富格的一个头像块（独立组件：要按 worker 会话查上下文 window 环） */
function RichCell({ cell, selectedSessionId }: { cell: CellView; selectedSessionId?: string }) {
    const motion = useStatusMotion();
    const window = useSessionWindowRatio(cell.lease?.sessionId ?? '');
    const label = richLabelOf(cell, Date.now());
    const motionClass = botStateMotionClass(cell.state, motion);
    const pings = botStatePings(cell.state, motion);
    const selected = selectedSessionId !== undefined && cell.lease?.sessionId === selectedSessionId;
    const tone = selected
        ? 'text-primary'
        : cell.state === 'error'
          ? 'text-destructive'
          : cell.state === 'asking' || cell.state === 'reviewing'
            ? 'text-sky-500'
            : cell.state === 'awaiting'
              ? 'text-amber-500'
              : cell.state === 'unstarted'
                ? 'text-muted-foreground'
                : 'text-foreground';
    const interactive = cell.clickable ? 'cursor-pointer hover:brightness-110' : 'cursor-default';
    const box = 36;
    return (
        <span className="relative inline-flex items-center justify-center" style={{ width: box, height: box }}>
            {/* 头像外面那圈**实心状态圈去掉**，改画上下文 window 半圆环（所有 bot 头像同一份）—— 2026-12-30 用户 */}
            <ContextWindowArc ratio={window.ratio} box={box} />
            <button
                type="button"
                title={label}
                aria-label={label}
                aria-disabled={cell.clickable ? undefined : true}
                tabIndex={cell.clickable ? 0 : -1}
                data-honey-cell={cell.state}
                data-honey-work={cell.workId}
                data-honey-clickable={cell.clickable ? 'true' : 'false'}
                data-honey-rich="true"
                data-honey-selected={selected ? 'true' : undefined}
                className={`relative flex size-7 items-center justify-center rounded-full border text-xs font-medium leading-none tracking-tighter ${motionClass} ${tone} ${interactive} ${
                    cell.state === 'unstarted' ? BOT_STATE_DASHED : selected ? '' : 'border-transparent'
                } ${selected ? HONEY_SELECTED : ''}`}
                onClick={(event) => {
                    event.stopPropagation();
                    openWorkerOf(cell);
                }}
            >
                {pings ? <RunningPing round /> : null}
                <span aria-hidden>{initialOf(cell)}</span>
                {(cell.activity?.pendingAsks ?? 0) > 0 ? <AskDot /> : null}
                {(cell.activity?.queued ?? 0) > 0 ? <QueuedBadge /> : null}
                {cell.state === 'awaiting' ? <AwaitingBadge /> : null}
                {cell.state === 'reviewing' ? <ReviewingBadge /> : null}
            </button>
        </span>
    );
}

/** 多行丰富（u86）：大头像式——头像（前两个字）+ 上下文 window 半圆环 + 角标 */
function RichHoneycomb({ cells, selectedSessionId }: { cells: CellView[]; selectedSessionId?: string }) {
    if (cells.length === 0) return null;
    const hint = honeyHint(cells.length);
    return (
        <div
            className="ml-8 mt-1.5 flex shrink-0 flex-wrap items-center gap-2"
            data-honeycomb="rich"
            data-honey-density="rich"
            data-honey-count={cells.length}
            title={hint}
            aria-label={hint}
        >
            {cells.map((cell) => (
                <RichCell
                    key={cell.workId}
                    cell={cell}
                    {...(selectedSessionId === undefined ? {} : { selectedSessionId })}
                />
            ))}
        </div>
    );
}

function ProjectsBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了一条消息（`lastActivity` 变了）时这个引用不变，
    // 块本身不重渲 —— 那一行的「最后活动」由行自己订阅。
    const chats = useChats();
    const works = useWorks();
    const bots = useBots();
    // 导航栏选中的 subbot（当前打开的是某个 worker 会话）→ 蜂窝上那一格标出选中（2026-12-30 用户）
    const selectedChat = useSelectedChat();
    const selectedWorkerSessionId = selectedChat?.type === 'worker' ? selectedChat.id : undefined;
    const { open, host } = context;
    // 拉 worker 租约 + 按 Work 投影的 worker 活动（u85）：收到项目房广播 `lease.changed` /
    // 重连 `ready` 时即时重拉；5s 轮询降为兜底（传输层没有 watch 的宿主 / 丢事件时靠它）
    const [leases, setLeases] = React.useState<LeaseLite[]>([]);
    const [activity, setActivity] = React.useState<Record<string, WorkerActivity>>({});
    /** 每个 open Work 的 WorkItem 汇总（待验收判据 = 有条目且全部 done/closed） */
    const [items, setItems] = React.useState<Record<string, WorkItemsSummary>>({});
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
    /** 只重拉 WorkItem 汇总（ledger.changed 时用；不重拉执行者/活动） */
    const loadItems = React.useCallback((): void => {
        const workIds = openWorkKey === '' ? [] : openWorkKey.split(',');
        const boardsApi = (
            diy as unknown as {
                workItems?: {
                    boards: (ids: string[]) => Promise<{
                        boards?: Record<string, { rows?: Array<{ status?: string }> }>;
                    }>;
                };
            }
        ).workItems;
        if (workIds.length === 0 || boardsApi?.boards === undefined) {
            setItems({});
            return;
        }
        void boardsApi
            .boards(workIds)
            .then((boardsRes) => {
                if (!aliveRef.current) return;
                const boards = boardsRes.boards ?? {};
                const nextItems: Record<string, WorkItemsSummary> = {};
                for (const id of workIds) {
                    const rows = boards[id]?.rows ?? [];
                    nextItems[id] = {
                        total: rows.length,
                        open: rows.filter((row) => row.status !== 'done' && row.status !== 'closed').length,
                    };
                }
                setItems(nextItems);
            })
            .catch(() => {
                /* 拉不到就空：下一轮轮询 / 广播再试 */
            });
    }, [openWorkKey]);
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
        loadItems();
    }, [openWorkKey, loadItems]);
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
                // Work 行增删改 / 验收 / 归档：重拉 Works 投影（蜂窝只画未归档 Work）；
                // WorkItem 变更也走 ledger.changed → 重拉 items（待验收状态跟着变）
                if (event.kind === 'ledger.changed') {
                    void actions.refresh();
                    loadItems();
                }
            });
            if (typeof off === 'function') offs.push(off);
        }
        return () => {
            for (const off of offs) off();
        };
    }, [projectIdsKey, load, loadItems]);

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
                    items={items}
                    compact={!open}
                    {...(selectedWorkerSessionId === undefined ? {} : { selectedWorkerSessionId })}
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
    items,
    compact,
    onCreateWork,
    onRequestDelete,
    selectedWorkerSessionId,
}: {
    project: Chat;
    /** 批 15：只用来算蜂窝状态，不再当导航子行渲染 */
    works: Chat[];
    leases: LeaseLite[];
    activity: Record<string, WorkerActivity>;
    bots: Record<string, BotLite>;
    items: Record<string, WorkItemsSummary>;
    compact: boolean;
    onCreateWork: (projectId: string) => void;
    onRequestDelete: (chat: Chat) => void;
    /** 当前选中的 worker 会话 id（导航里那一格标选中） */
    selectedWorkerSessionId?: string;
}) {
    const { id } = project;
    const cells = React.useMemo(
        () => cellsOf(id, works, leases, activity, bots, items),
        [id, works, leases, activity, bots, items],
    );
    const density = useHoneyDensity();
    const create = React.useCallback(() => onCreateWork(id), [onCreateWork, id]);
    // 点 bot（项目行）= 打开项目页并聚焦工作视图里的 dir bot 卡片（2026-12-31 Work #311）
    const openBotRow = React.useCallback(() => requestBotFocus('project', id), [id]);
    const oneLine = density === 'one-line';
    return (
        <div className={compact ? 'mb-1' : 'mb-2'}>
            <ChatRow
                chat={project}
                compact={compact}
                onCreateWork={create}
                onRequestDelete={onRequestDelete}
                onOpen={openBotRow}
                trailing={
                    oneLine && !compact ? (
                        <Honeycomb cells={cells} inline {...(selectedWorkerSessionId === undefined ? {} : { selectedSessionId: selectedWorkerSessionId })} />
                    ) : undefined
                }
            />
            {compact || oneLine ? null : density === 'rich' ? (
                <RichHoneycomb cells={cells} {...(selectedWorkerSessionId === undefined ? {} : { selectedSessionId: selectedWorkerSessionId })} />
            ) : (
                <Honeycomb cells={cells} {...(selectedWorkerSessionId === undefined ? {} : { selectedSessionId: selectedWorkerSessionId })} />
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
