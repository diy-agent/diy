// NoticeInbox.tsx —— 状态箱（Work #347 u2：watch 收件箱 → 统一 notice 记录）：标题栏角标 + 面板。
//
// 一条 notice = 一个「需要看见的事」（channel=watch/cost/system/sim…）：
//   · 状态式（conditionKey 非空）：条件消失 → 系统轴 resolved（自动）；一次性事件（conditionKey=null）不参与 resolved。
//   · 人轴：已读/确认（confirmed）或忽略（ignored + reason）只打标，不删行；历史一直可找回。
// 视图：待处理（未 resolved 且未 ack）/ 已确认 / 已解决；可按 channel 分组/过滤。
// 角标只数「待处理且 level != silent」的通知（静默 = 只记录，不进角标）。

import * as React from 'react';
import { CheckCircle2, Inbox, RotateCcw } from 'lucide-react';

import { Button, Input, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn'; // unit-boundary-ok: apps/diy 是顶层 app（无跨群消费者），与同目录面板同约定
import { actions, addressOf, diy, navigate, openLinkedChat } from '@diy-agent/entity-chat';
import { requestWorkFocus } from './workView'; // unit-boundary-ok: 同上（app 层 UI 直接消费 entity-chat 公共入口）
import type {
    NoticeIgnoreReason,
    NoticeRow,
    NoticeView,
} from '@diy-agent/chat-transport-rpc'; // unit-boundary-ok: 同上（RPC 客户端行类型）

const POLL_MS = 10_000;
const PAGE_SIZE = 20;
const LEVEL_FILTERS: ReadonlyArray<{ value: 'all' | NoticeRow['level']; label: string }> = [
    { value: 'all', label: '全部' },
    { value: 'silent', label: '静默' },
    { value: 'inbox', label: '站内' },
    { value: 'os', label: 'OS' },
];

const VIEW_TABS: ReadonlyArray<{ id: NoticeView; label: string }> = [
    { id: 'pending', label: '待处理' },
    { id: 'acked', label: '已确认' },
    { id: 'resolved', label: '已解决' },
];

const CHANNEL_LABEL: Record<string, string> = {
    watch: '观测',
    cost: '花费监控',
    sim: '模拟',
    system: '系统',
};

const CHANNEL_ORDER = ['watch', 'cost', 'sim', 'system'];

const LEVEL_LABEL: Record<NoticeRow['level'], string> = {
    silent: '静默',
    inbox: '站内',
    os: 'OS',
};

const IGNORE_REASONS: ReadonlyArray<{ value: NoticeIgnoreReason; label: string }> = [
    { value: 'false-positive', label: '误报' },
    { value: 'known', label: '已知' },
    { value: 'deferred', label: '暂缓' },
    { value: 'not-mine', label: '不是我的' },
];

const REASON_LABEL: Record<string, string> = {
    'false-positive': '误报',
    known: '已知',
    deferred: '暂缓',
    'not-mine': '不是我的',
};

function channelLabelOf(channel: string): string {
    return CHANNEL_LABEL[channel] ?? channel;
}

function minutesText(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '0 分钟';
    const minutes = Math.round(ms / 60_000);
    if (minutes >= 60 * 24) return `${String(Math.round(minutes / (60 * 24)))} 天`;
    if (minutes >= 60) return `${String(Math.round(minutes / 60))} 小时`;
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
}

/** 轮次结局码 → 人话（与服务端 `outcomeText` 同一套说法；不把机器码甩给用户） */
const TURN_OUTCOME_TEXT: Readonly<Record<string, string>> = {
    done: '正常结束',
    truncated: '被输出上限截断',
    'max-steps': '撞到步数上限（没干完，需人干预）',
    filtered: '被内容策略拦截',
    'tool-mismatch': '工具结果没回来',
    failed: '运行失败',
    stalled: '失联（看门狗判超时中止）',
    interrupted: '中断（上一轮没跑完）',
};

/** watch 面一条 notice 的「一句 evidence」（沿用 watch 收件箱的 kind 规则） */
function watchEvidenceText(notice: NoticeRow, now: number): string {
    const ev = notice.evidence ?? {};
    if (notice.kind === 'ask_pending') {
        const asks = Array.isArray(ev['asks']) ? (ev['asks'] as Array<Record<string, unknown>>) : [];
        const first = asks[0];
        const question =
            typeof first?.['question'] === 'string' && first['question'] !== '' ? first['question'] : '一条提问还没回答';
        const ageMs = typeof first?.['ageMs'] === 'number' ? first['ageMs'] : now - notice.firstSeenAt;
        const more = asks.length > 1 ? `（共 ${String(asks.length)} 条提问）` : '';
        return `已等 ${minutesText(ageMs)} 没人回答：${question}${more}`;
    }
    if (notice.kind === 'ready') {
        const parts: string[] = [];
        const state = typeof ev['state'] === 'string' ? ev['state'] : '';
        if (state === 'work-complete') {
            parts.push('流程走完、WorkItem 全 closed');
        } else {
            const doneCount = typeof ev['doneCount'] === 'number' ? ev['doneCount'] : 0;
            parts.push(`${String(doneCount)} 条 WorkItem 已标 done 待人验收`);
        }
        const eligibility = ev['eligibility'] as { eligible?: boolean; blockers?: unknown } | undefined;
        if (eligibility?.eligible === true) {
            parts.push('auto 挡可收（flow-loop 已暂停：无人自动收，需人点或等恢复）');
        } else if (Array.isArray(eligibility?.blockers) && eligibility.blockers.length > 0) {
            parts.push(eligibility.blockers.map(String).join('；'));
        }
        const pendingAsks = typeof ev['pendingAsks'] === 'number' ? ev['pendingAsks'] : 0;
        if (pendingAsks > 0) parts.push(`另有 ${String(pendingAsks)} 个提问等人回答`);
        return parts.join(' · ');
    }
    // stalled
    const parts: string[] = [];
    const idleMs = typeof ev['idleMs'] === 'number' ? ev['idleMs'] : undefined;
    if (idleMs !== undefined) parts.push(`停滞 ${minutesText(idleMs)}`);
    const blockedBy = ev['blockedBy'] as { reason?: unknown } | undefined;
    if (typeof blockedBy?.reason === 'string' && blockedBy.reason !== '') parts.push(blockedBy.reason);
    const lastTurn = ev['lastTurn'] as { outcome?: unknown } | undefined;
    if (typeof lastTurn?.outcome === 'string') {
        const label = TURN_OUTCOME_TEXT[lastTurn.outcome] ?? lastTurn.outcome;
        parts.push(`上一轮 ${label}`);
    }
    const failures = typeof ev['consecutiveFailures'] === 'number' ? ev['consecutiveFailures'] : undefined;
    if (failures !== undefined) parts.push(`连续失败 ${String(failures)} 轮`);
    const sources = Array.isArray(ev['sources']) ? (ev['sources'] as unknown[]).map(String) : [];
    if (parts.length === 0 && sources.length > 0) parts.push(`来源：${sources.join(' / ')}`);
    return parts.join(' · ') || '条件仍成立';
}

/** 非 watch 的 notice：正文 + 数值 evidence 摘要 */
function noticeSummaryText(notice: NoticeRow): string {
    const ev = notice.evidence ?? {};
    const numeric = Object.entries(ev)
        .filter(
            ([key, value]) =>
                key !== 'expiresAt' &&
                key !== 'stateful' &&
                (typeof value === 'number' || typeof value === 'string'),
        )
        .map(([key, value]) => `${key}=${String(value)}`);
    const parts = [notice.body !== '' ? notice.body : ''].filter((x) => x !== '');
    if (numeric.length > 0) parts.push(numeric.join(' · '));
    return parts.join(' · ') || '（无正文）';
}

function summaryOf(notice: NoticeRow, now: number): string {
    if (notice.channel === 'watch') return watchEvidenceText(notice, now);
    return noticeSummaryText(notice);
}

function stateTextOf(notice: NoticeRow): string {
    if (notice.resolvedAt !== null) return '已解决（条件消失 / 到期）';
    if (notice.ackKind === 'ignored') {
        return `已忽略（${REASON_LABEL[notice.ackReason ?? ''] ?? notice.ackReason ?? '—'}）`;
    }
    if (notice.ackKind === 'confirmed') return '已确认（已读）';
    return '待处理';
}

function jumpToNotice(notice: NoticeRow): void {
    // cost 异常：跳到该房间的花费分析页（Work #347 u5；evidence.costPath 同口径）
    if (notice.channel === 'cost' && notice.subjectKind === 'chat' && notice.subjectId !== '') {
        navigate(addressOf('cost', `chat:${notice.subjectId}`));
        return;
    }
    // 有 workId：跳到项目页并滚动高亮那张 Work 卡片（#347 u4）
    if (notice.workId !== null && notice.workId !== '') {
        requestWorkFocus(notice.workId);
        if (notice.projectId !== null && notice.projectId !== '') {
            navigate(addressOf('project', notice.projectId.replace(/^proj:/, '')));
        }
        return;
    }
    if (notice.projectId !== null && notice.projectId !== '') {
        navigate(addressOf('project', notice.projectId.replace(/^proj:/, '')));
        return;
    }
    const chatId = notice.sessionId ?? (notice.subjectKind === 'chat' ? notice.subjectId : null);
    if (chatId !== null && chatId !== '') {
        void openLinkedChat(chatId);
    }
}

export function NoticeInboxButton(): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [view, setView] = React.useState<NoticeView>('pending');
    const [channel, setChannel] = React.useState('all');
    const [level, setLevel] = React.useState<'all' | NoticeRow['level']>('all');
    const [qInput, setQInput] = React.useState('');
    const [q, setQ] = React.useState('');
    const [limit, setLimit] = React.useState(PAGE_SIZE);
    const [channels, setChannels] = React.useState<string[]>([]);
    const [badge, setBadge] = React.useState(0);
    const [notices, setNotices] = React.useState<NoticeRow[]>([]);
    const [total, setTotal] = React.useState(0);
    const [counts, setCounts] = React.useState({
        pending: 0,
        pendingVisible: 0,
        acked: 0,
        resolved: 0,
        byChannel: {} as Record<string, { pending: number; acked: number; resolved: number }>,
    });
    const [tick, setTick] = React.useState(0);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [ignoreFor, setIgnoreFor] = React.useState<string | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const reload = React.useCallback(() => setTick((n) => n + 1), []);

    // 搜索框输入防抖（250ms 后才发 RPC）
    React.useEffect(() => {
        const timer = window.setTimeout(() => setQ(qInput.trim()), 250);
        return () => window.clearTimeout(timer);
    }, [qInput]);
    // 换视图 / channel / level / 搜索词 → 分页从头开始
    React.useEffect(() => {
        setLimit(PAGE_SIZE);
    }, [view, channel, level, q]);

    React.useEffect(() => {
        let alive = true;
        const load = (): void => {
            const api = diy.notices;
            if (api?.list === undefined) return;
            void api
                .list({
                    view,
                    ...(channel === 'all' ? {} : { channel }),
                    ...(level === 'all' ? {} : { level }),
                    ...(q === '' ? {} : { q }),
                    limit,
                })
                .then((res) => {
                    if (!alive) return;
                    setNotices(res.notices ?? []);
                    setTotal(res.total ?? (res.notices ?? []).length);
                    if (res.counts !== undefined) setCounts(res.counts);
                    if (res.channels !== undefined) setChannels(res.channels);
                    if (typeof res.badge === 'number') setBadge(res.badge);
                })
                .catch(() => {
                    /* 状态箱拉不到不打扰主流程（lab 原型） */
                });
        };
        load();
        const timer = window.setInterval(load, POLL_MS);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, [view, channel, level, q, limit, tick, open]);

    const runAction = async (key: string, action: () => Promise<unknown>): Promise<void> => {
        setBusy(key);
        setError(null);
        try {
            await action();
            reload();
            void actions.refresh();
            setBusy(null);
        } catch (cause: unknown) {
            setError(cause instanceof Error ? cause.message : String(cause));
            setBusy(null);
        }
    };

    const now = Date.now();
    const channelKeys = [
        ...CHANNEL_ORDER.filter((c) => channels.includes(c)),
        ...channels.filter((c) => !CHANNEL_ORDER.includes(c)),
    ];
    const grouped = new Map<string, NoticeRow[]>();
    for (const notice of notices) {
        const list = grouped.get(notice.channel) ?? [];
        list.push(notice);
        grouped.set(notice.channel, list);
    }
    const groupKeys = [...grouped.keys()].sort((a, b) => {
        const ai = CHANNEL_ORDER.indexOf(a);
        const bi = CHANNEL_ORDER.indexOf(b);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    const renderRow = (notice: NoticeRow): React.JSX.Element => {
        const rowBusy = busy === notice.id;
        const pickingIgnore = ignoreFor === notice.id;
        const isPending = notice.resolvedAt === null && notice.ackAt === null;
        const jumpable =
            (notice.projectId !== null && notice.projectId !== '') ||
            notice.sessionId !== null ||
            (notice.subjectKind === 'chat' && notice.subjectId !== '');
        const stateful = notice.conditionKey !== null;
        return (
            <div
                key={notice.id}
                className="flex flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5"
                data-notice-item={notice.id}
                data-notice-channel={notice.channel}
                data-notice-kind={notice.kind}
                data-notice-item-level={notice.level}
                data-notice-state={notice.resolvedAt !== null ? 'resolved' : notice.ackAt !== null ? 'acked' : 'pending'}
            >
                <div className="flex min-w-0 items-center gap-1.5">
                    {jumpable ? (
                        <button
                            type="button"
                            className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
                            title="点开跳到它所属的项目页（或会话）"
                            onClick={() => jumpToNotice(notice)}
                        >
                            {notice.title || notice.id}
                        </button>
                    ) : (
                        <span className="min-w-0 flex-1 truncate text-xs font-medium" title={notice.title}>
                            {notice.title || notice.id}
                        </span>
                    )}
                    <span className="shrink-0 text-xs text-muted-foreground">
                        最近 {minutesText(now - notice.lastSeenAt)}前
                    </span>
                </div>
                <div className="text-xs text-muted-foreground" data-notice-summary>
                    {summaryOf(notice, now)}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
                    <span
                        className="shrink-0 rounded-full border border-border px-1.5 text-muted-foreground"
                        title={`通知级别（level）：${LEVEL_LABEL[notice.level]}`}
                        data-notice-level-label={notice.level}
                    >
                        级别：{LEVEL_LABEL[notice.level]}
                    </span>
                    <span className="shrink-0 text-muted-foreground">{stateful ? '状态式' : '一次性'}</span>
                    <span className="shrink-0 text-muted-foreground">{stateTextOf(notice)}</span>
                    {notice.count > 1 ? (
                        <span className="shrink-0 text-muted-foreground">×{notice.count}</span>
                    ) : null}
                </div>
                {isPending ? (
                    pickingIgnore ? (
                        <div className="flex flex-wrap items-center gap-1">
                            <span className="text-xs text-muted-foreground">忽略原因：</span>
                            {IGNORE_REASONS.map((reason) => (
                                <Button
                                    key={reason.value}
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    disabled={rowBusy}
                                    onClick={() =>
                                        void runAction(notice.id, () =>
                                            diy.notices.ack(notice.id, 'ignored', reason.value),
                                        ).then(() => setIgnoreFor(null))
                                    }
                                >
                                    {reason.label}
                                </Button>
                            ))}
                            <Button type="button" size="xs" variant="ghost" onClick={() => setIgnoreFor(null)}>
                                取消
                            </Button>
                        </div>
                    ) : (
                        <div className="flex flex-wrap items-center gap-1">
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={rowBusy}
                                data-notice-confirm={notice.id}
                                onClick={() => void runAction(notice.id, () => diy.notices.ack(notice.id, 'confirmed'))}
                            >
                                <CheckCircle2 className="size-3" aria-hidden />
                                已读
                            </Button>
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={rowBusy}
                                data-notice-ignore={notice.id}
                                onClick={() => setIgnoreFor(notice.id)}
                            >
                                忽略
                            </Button>
                        </div>
                    )
                ) : notice.ackAt !== null ? (
                    <div className="flex items-center gap-1">
                        <span className="text-xs text-muted-foreground">人轴标：{stateTextOf(notice)}</span>
                        <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={rowBusy}
                            className="ml-auto"
                            data-notice-unack={notice.id}
                            onClick={() => void runAction(notice.id, () => diy.notices.unack(notice.id))}
                        >
                            <RotateCcw className="size-3" aria-hidden />
                            恢复（取消标记）
                        </Button>
                    </div>
                ) : null}
            </div>
        );
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-2xs"
                        className={`relative ${badge > 0 ? 'text-amber-500' : 'text-muted-foreground'}`}
                        title={`状态箱：${String(badge)} 条待处理（静默通知只记录，不计入角标）`}
                        aria-label={`状态箱：${String(badge)} 条待处理`}
                        data-notice-inbox-button
                    />
                }
            >
                <span className="relative inline-flex shrink-0 items-center justify-center">
                    <Inbox aria-hidden className="size-3.5 shrink-0" />
                    {badge > 0 ? (
                        <span
                            className="absolute -right-2 -top-1.5 min-w-3 rounded-full bg-amber-500/20 px-1 text-center text-xs leading-4 text-amber-500 tabular-nums"
                            data-notice-inbox-badge
                        >
                            {badge}
                        </span>
                    ) : null}
                </span>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="end" aria-label="状态箱" className="w-96 p-2">
                <div className="px-1 py-0.5 text-xs font-medium">状态箱</div>
                <div className="mt-1 flex items-center gap-1 px-1">
                    <Input
                        value={qInput}
                        onChange={(event) => setQInput(event.target.value)}
                        placeholder="搜索标题 / 正文 / kind / channel…"
                        className="h-7 min-w-0 flex-1 text-xs"
                        data-notice-search
                    />
                    {qInput === '' ? null : (
                        <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => {
                                setQInput('');
                                setQ('');
                            }}
                        >
                            清除
                        </Button>
                    )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 px-1" data-notice-views>
                    {VIEW_TABS.map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            data-notice-view={tab.id}
                            onClick={() => {
                                setView(tab.id);
                                setIgnoreFor(null);
                            }}
                            className={`rounded-full px-2 py-0.5 text-xs ${
                                view === tab.id
                                    ? 'bg-primary text-primary-foreground'
                                    : 'bg-muted text-muted-foreground hover:bg-muted/70'
                            }`}
                        >
                            {tab.label}
                            {tab.id === 'pending' && counts.pending > 0 ? ` ${String(counts.pending)}` : ''}
                            {tab.id === 'acked' && counts.acked > 0 ? ` ${String(counts.acked)}` : ''}
                            {tab.id === 'resolved' && counts.resolved > 0 ? ` ${String(counts.resolved)}` : ''}
                        </button>
                    ))}
                    <span className="ml-auto flex flex-wrap items-center gap-1">
                        <button
                            type="button"
                            data-notice-channel="all"
                            onClick={() => setChannel('all')}
                            className={`rounded-full px-2 py-0.5 text-xs ${
                                channel === 'all'
                                    ? 'bg-primary/20 text-foreground ring-1 ring-primary/40'
                                    : 'text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            全部
                        </button>
                        {channelKeys.map((key) => (
                            <button
                                key={key}
                                type="button"
                                data-notice-channel={key}
                                onClick={() => setChannel(key)}
                                className={`rounded-full px-2 py-0.5 text-xs ${
                                    channel === key
                                        ? 'bg-primary/20 text-foreground ring-1 ring-primary/40'
                                        : 'text-muted-foreground hover:bg-muted'
                                }`}
                            >
                                {channelLabelOf(key)}
                            </button>
                        ))}
                    </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 px-1" data-notice-levels>
                    <span className="text-xs text-muted-foreground">level：</span>
                    {LEVEL_FILTERS.map((entry) => (
                        <button
                            key={entry.value}
                            type="button"
                            data-notice-level={entry.value}
                            onClick={() => setLevel(entry.value)}
                            className={`rounded-full px-2 py-0.5 text-xs ${
                                level === entry.value
                                    ? 'bg-primary/20 text-foreground ring-1 ring-primary/40'
                                    : 'text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            {entry.label}
                        </button>
                    ))}
                </div>
                <div className="mt-1 flex max-h-96 flex-col gap-2 overflow-y-auto" data-notice-inbox-list>
                    {notices.length === 0 ? (
                        <div className="px-1 py-3 text-center text-xs text-muted-foreground">
                            {view === 'pending'
                                ? '没有待处理的通知'
                                : view === 'acked'
                                  ? '没有已确认的通知（已读 / 忽略都留在历史里）'
                                  : '没有已解决的通知（条件消失 / 到期后留在这里）'}
                        </div>
                    ) : (
                        groupKeys.map((key) => {
                            const rows = grouped.get(key) ?? [];
                            return (
                                <div key={key} className="flex flex-col gap-1" data-notice-group={key}>
                                    <div className="px-1 text-xs font-medium text-muted-foreground">
                                        {channelLabelOf(key)}（{rows.length}）
                                    </div>
                                    {rows.map((notice) => renderRow(notice))}
                                </div>
                            );
                        })
                    )}
                </div>
                {notices.length < total ? (
                    <div className="mt-1 flex items-center justify-center px-1">
                        <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            data-notice-more
                            onClick={() => setLimit((n) => n + PAGE_SIZE)}
                        >
                            加载更多（已显示 {notices.length} / {total}）
                        </Button>
                    </div>
                ) : null}
                {error === null ? null : <div className="mt-1 px-1 text-xs text-destructive">{error}</div>}
                <div className="mt-1 flex items-center justify-between border-t border-border px-1 pt-1">
                    <span className="text-xs text-muted-foreground">
                        已确认 / 已解决都保留历史（点已读不会丢）；角标只数非静默的待处理
                    </span>
                    <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                            setIgnoreFor(null);
                            reload();
                        }}
                    >
                        刷新
                    </Button>
                </div>
            </PopoverContent>
        </Popover>
    );
}
