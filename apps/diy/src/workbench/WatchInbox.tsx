// WatchInbox.tsx —— watch 收件箱（Work #347 u1 · lab 原型）：标题栏角标 + 面板。
//
// 状态式、不是消息流：一条 = 一个当前仍成立的问题（stalled / ask_pending / ready 三种 kind）；
// 条件消失自动 resolved；角标 = 当前 open 的条数；可忽略（带原因）/ 已处理 / 恢复。
// 面板按 kind 分组：等你答 / 待验收 / 停滞在办。点标题跳到它所属的项目页（或会话）。

import * as React from 'react';
import { CheckCircle2, Inbox, RotateCcw } from 'lucide-react';

import { Badge, Button, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn'; // unit-boundary-ok: apps/diy 是顶层 app（无跨群消费者），与同目录 BotSideColumn 同约定
import { actions, addressOf, diy, navigate, openLinkedChat } from '@diy-agent/entity-chat'; // unit-boundary-ok: 同上（app 层 UI 直接消费 entity-chat 公共入口）
import type { WatchIgnoreReason, WatchIncidentRow } from '@diy-agent/chat-transport-rpc'; // unit-boundary-ok: 同上（RPC 客户端行类型）

const POLL_MS = 10_000;

const KIND_ORDER: readonly WatchIncidentRow['kind'][] = ['ask_pending', 'ready', 'stalled'];

const KIND_META: Record<WatchIncidentRow['kind'], { label: string; tone: string }> = {
    ask_pending: { label: '等你答', tone: 'text-sky-500' },
    ready: { label: '待验收', tone: 'text-amber-500' },
    stalled: { label: '停滞在办', tone: 'text-muted-foreground' },
};

const IGNORE_REASONS: ReadonlyArray<{ value: WatchIgnoreReason; label: string }> = [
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

function minutesText(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '0 分钟';
    const minutes = Math.round(ms / 60_000);
    if (minutes >= 60 * 24) return `${String(Math.round(minutes / (60 * 24)))} 天`;
    if (minutes >= 60) return `${String(Math.round(minutes / 60))} 小时`;
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
}

/** 一条 incident 的「一句 evidence」 */
function evidenceText(incident: WatchIncidentRow, now: number): string {
    const ev = incident.evidence ?? {};
    if (incident.kind === 'ask_pending') {
        const asks = Array.isArray(ev['asks']) ? (ev['asks'] as Array<Record<string, unknown>>) : [];
        const first = asks[0];
        const question = typeof first?.['question'] === 'string' && first['question'] !== '' ? first['question'] : '一条提问还没回答';
        const ageMs = typeof first?.['ageMs'] === 'number' ? first['ageMs'] : now - incident.firstSeenAt;
        const more = asks.length > 1 ? `（共 ${String(asks.length)} 条提问）` : '';
        return `已等 ${minutesText(ageMs)} 没人回答：${question}${more}`;
    }
    if (incident.kind === 'ready') {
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
    if (typeof lastTurn?.outcome === 'string') parts.push(`上一轮 ${lastTurn.outcome}`);
    const failures = typeof ev['consecutiveFailures'] === 'number' ? ev['consecutiveFailures'] : undefined;
    if (failures !== undefined) parts.push(`连续失败 ${String(failures)} 轮`);
    const sources = Array.isArray(ev['sources']) ? (ev['sources'] as unknown[]).map(String) : [];
    if (parts.length === 0 && sources.length > 0) parts.push(`来源：${sources.join(' / ')}`);
    return parts.join(' · ') || '条件仍成立';
}

function jumpToIncident(incident: WatchIncidentRow): void {
    if (incident.projectId !== null && incident.projectId !== '') {
        navigate(addressOf('project', incident.projectId.replace(/^proj:/, '')));
        return;
    }
    const chatId = incident.sessionId ?? (incident.subjectKind === 'chat' ? incident.subjectId : null);
    if (chatId !== null && chatId !== '') {
        void openLinkedChat(chatId);
    }
}

export function WatchInboxButton(): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [incidents, setIncidents] = React.useState<WatchIncidentRow[]>([]);
    const [openCount, setOpenCount] = React.useState(0);
    const [tick, setTick] = React.useState(0);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [ignoreFor, setIgnoreFor] = React.useState<string | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const reload = React.useCallback(() => setTick((n) => n + 1), []);

    React.useEffect(() => {
        let alive = true;
        const load = (): void => {
            const watch = diy.watchInbox;
            if (watch?.inbox === undefined) return;
            void watch
                .inbox({ status: open ? 'all' : 'open' })
                .then((res) => {
                    if (!alive) return;
                    setIncidents(res.incidents ?? []);
                    setOpenCount(res.openCount ?? 0);
                })
                .catch(() => {
                    /* 收件箱拉不到不打扰主流程（lab 原型） */
                });
        };
        load();
        const timer = window.setInterval(load, POLL_MS);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, [open, tick]);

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
    const openList = incidents.filter((item) => item.status === 'open');
    const closedList = incidents.filter((item) => item.status !== 'open');

    const renderRow = (incident: WatchIncidentRow, isOpen: boolean): React.JSX.Element => {
        const rowBusy = busy === incident.fingerprint;
        const pickingIgnore = ignoreFor === incident.fingerprint;
        return (
            <div
                key={incident.fingerprint}
                className="flex flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5"
                data-watch-incident={incident.fingerprint}
                data-watch-kind={incident.kind}
                data-watch-status={incident.status}
            >
                <div className="flex min-w-0 items-center gap-1.5">
                    <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
                        title="点开跳到它所属的项目页（或会话）"
                        onClick={() => jumpToIncident(incident)}
                    >
                        {incident.title || incident.subjectId}
                    </button>
                    <span className="shrink-0 text-xs text-muted-foreground">
                        最近 {minutesText(now - incident.lastSeenAt)}前
                    </span>
                </div>
                <div className="text-xs text-muted-foreground" data-watch-evidence>
                    {evidenceText(incident, now)}
                </div>
                {incident.kind === 'stalled' && incident.workId !== null ? (
                    <div className="text-xs text-muted-foreground">
                        在办 Work（可到 Work 卡片右上「搁置」）· 已持续 {minutesText(now - incident.firstSeenAt)}
                    </div>
                ) : null}
                {isOpen ? (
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
                                        void runAction(incident.fingerprint, () =>
                                            diy.watchInbox.ignore(incident.fingerprint, reason.value),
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
                                onClick={() => setIgnoreFor(incident.fingerprint)}
                            >
                                忽略
                            </Button>
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={rowBusy}
                                onClick={() =>
                                    void runAction(incident.fingerprint, () => diy.watchInbox.resolve(incident.fingerprint))
                                }
                            >
                                <CheckCircle2 className="size-3" aria-hidden />
                                已处理
                            </Button>
                        </div>
                    )
                ) : (
                    <div className="flex items-center gap-1">
                        <span className="text-xs text-muted-foreground">
                            {incident.status === 'ignored'
                                ? `已忽略（${REASON_LABEL[incident.ignoreReason ?? ''] ?? incident.ignoreReason ?? '—'}）`
                                : incident.ignoreReason === 'handled'
                                  ? '已处理（人标）'
                                  : incident.status === 'resolved' && incident.resolvedAt !== null
                                    ? '条件消失（自动 resolved）'
                                    : '已处理'}
                        </span>
                        <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={rowBusy}
                            className="ml-auto"
                            onClick={() =>
                                void runAction(incident.fingerprint, () => diy.watchInbox.restore(incident.fingerprint))
                            }
                        >
                            <RotateCcw className="size-3" aria-hidden />
                            恢复
                        </Button>
                    </div>
                )}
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
                        className={`relative ${openCount > 0 ? 'text-amber-500' : 'text-muted-foreground'}`}
                        title={`watch 收件箱：${String(openCount)} 条当前仍成立的问题`}
                        aria-label={`watch 收件箱：${String(openCount)} 条`}
                        data-watch-inbox-button
                    />
                }
            >
                <span className="relative inline-flex shrink-0 items-center justify-center">
                    <Inbox aria-hidden className="size-3.5 shrink-0" />
                    {openCount > 0 ? (
                        <span
                            className="absolute -right-2 -top-1.5 min-w-3 rounded-full bg-amber-500/20 px-1 text-center text-xs leading-4 text-amber-500 tabular-nums"
                            data-watch-inbox-badge
                        >
                            {openCount}
                        </span>
                    ) : null}
                </span>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="end" aria-label="watch 收件箱" className="w-96 p-2">
                <div className="flex items-center gap-2 px-1 py-0.5">
                    <span className="text-xs font-medium">watch 收件箱</span>
                    <Badge variant="outline" className="ml-auto">
                        当前 open {openCount}
                    </Badge>
                    <span className="text-xs text-muted-foreground">状态式 · 条件消失自动消失</span>
                </div>
                <div className="mt-1 flex max-h-96 flex-col gap-2 overflow-y-auto" data-watch-inbox-list>
                    {openList.length === 0 ? (
                        <div className="px-1 py-3 text-center text-xs text-muted-foreground">
                            没有当前仍成立的问题
                        </div>
                    ) : (
                        KIND_ORDER.map((kind) => {
                            const rows = openList.filter((item) => item.kind === kind);
                            if (rows.length === 0) return null;
                            const meta = KIND_META[kind];
                            return (
                                <div key={kind} className="flex flex-col gap-1" data-watch-group={kind}>
                                    <div className={`px-1 text-xs font-medium ${meta.tone}`}>
                                        {meta.label}（{rows.length}）
                                    </div>
                                    {rows.map((item) => renderRow(item, true))}
                                </div>
                            );
                        })
                    )}
                    {closedList.length > 0 ? (
                        <div className="mt-1 flex flex-col gap-1 border-t border-border pt-2" data-watch-closed>
                            <div className="px-1 text-xs text-muted-foreground">
                                已忽略 / 已处理（{closedList.length}）
                            </div>
                            {closedList.map((item) => renderRow(item, false))}
                        </div>
                    ) : null}
                </div>
                {error === null ? null : <div className="mt-1 px-1 text-xs text-destructive">{error}</div>}
                <div className="mt-1 flex items-center justify-between border-t border-border px-1 pt-1">
                    <span className="text-xs text-muted-foreground">
                        通知只对「等你答」首次发一次；其它只进这里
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
