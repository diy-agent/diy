// ChatStatusTable —— 「所有房间」的四类状态总表（三级 page 的替身，2026-11-29 重写）。
//
// 为什么重写（用户原话）：
//   「总表和现有标题栏状态图标不同构」——原来那张表按席位列（每个房间里每个 bot 一行），
//   筛选档是「要看的 / 全部 / 在跑 / 等你回答 / 出错 / 空闲」，和标题栏的四颗对不上；
//   「去掉要看的」——那是个自定义聚合档，四颗里没有它；
//   「增加未读」——四颗有 ●，表里却没有；
//   「对齐二级面板和三级 page 的可操作按钮」——三类各需要自己的批量动作：
//     · 等你回答 → 取消 ask（含全部取消）
//     · 上一轮出错 → 继续（含继续全部）
//     · 有未读   → 设为已读（含全部已读）
//
// 所以这张表 = **一行一个房间**，列就是标题栏那四颗（? ! ▶ ●），筛选档也同名。
// 粒度：行是房间（能点进 `/chat/...`），计数是该房间在这一类上的条数/席位数。

import { MailCheck, Play } from 'lucide-react';
import * as React from 'react';

import { Button, Checkbox } from '@diy-agent/ui-shadcn';

import { chatTitle } from '../model';
import {
    actions,
    cancelAsk,
    markRead,
    useBrokenOf,
    usePendingAskOf,
    useChatStatusCounts,
    useChats,
    useRunningOf,
    useUnreadByChat,
    useUnreadOf,
} from '../store';
import { STATUS_KINDS } from './ChatStatusChips';
import { retryRows, useBotRows } from '../bots';

type Filter = 'all' | 'asking' | 'attention' | 'running' | 'unread';


/** 一个房间在这一类上的「有几件事」——四列与标题栏同构 */
function ChatRow({ chatId, checked, onCheck }: { chatId: string; checked: boolean; onCheck: (on: boolean) => void }) {
    const asking = usePendingAskOf(chatId);
    const broken = useBrokenOf(chatId);
    const running = useRunningOf(chatId);
    const unread = useUnreadOf(chatId);
    const chat = useChats().find((item) => item.id === chatId);
    if (chat === undefined) return null;

    const cell = (n: number, cls: string): React.ReactNode => (
        <span className={`w-8 shrink-0 text-center text-xs tabular-nums ${n > 0 ? cls : 'text-muted-foreground/40'}`}>
            {n > 0 ? n : '—'}
        </span>
    );

    return (
        <div className="flex items-center gap-2 px-3 py-1.5 hover:bg-accent">
            <Checkbox checked={checked} onCheckedChange={(next) => onCheck(next === true)} />
            <button
                type="button"
                onClick={() => actions.select(chatId)}
                className="min-w-0 flex-1 truncate text-left text-xs hover:underline"
                title={`去 ${chatTitle(chat)}`}
            >
                {chatTitle(chat)}
            </button>
            {cell(asking, 'text-sky-400')}
            {cell(broken, 'text-destructive')}
            {cell(running, 'text-emerald-400')}
            {cell(unread, 'text-blue-400')}
        </div>
    );
}

export function ChatStatusBoard() {
    const chats = useChats();
    const unread = useUnreadByChat();
    const { rows, loaded, reload } = useBotRows(true);
    const counts = useChatStatusCounts();
    const [filter, setFilter] = React.useState<Filter>('all');
    const [checked, setChecked] = React.useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState<string | null>(null);

    // 每个房间在这一类上有没有东西（筛选与批量都用它，判据与四颗同源）
    const hits = React.useCallback(
        (chatId: string): boolean => {
            if (filter === 'all') return true;
            // 前三类看席位（BotRow），未读是**房间级**（不在 BotRow 里）
            switch (filter) {
                case 'asking':
                    return rows.some((row) => row.chatId === chatId && row.state === 'asking');
                case 'attention':
                    return rows.some((row) => row.chatId === chatId && row.state === 'needs-attention');
                case 'running':
                    return rows.some((row) => row.chatId === chatId && row.state === 'running');
                case 'unread':
                    return (unread[chatId] ?? 0) > 0;
            }
        },
        [filter, rows, unread],
    );

    const shown = chats.filter((chat) => hits(chat.id));
    const selected = shown.filter((chat) => checked.has(chat.id));

    const toggle = (chatId: string, on: boolean) => {
        setChecked((previous) => {
            const next = new Set(previous);
            if (on) next.add(chatId);
            else next.delete(chatId);
            return next;
        });
    };

    const checkAll = (on: boolean) => setChecked(on ? new Set(shown.map((chat) => chat.id)) : new Set());

    /** 三类批量动作：按当前筛选档决定做哪一件（用户要求「对齐二级和三级」） */
    const runBatch = async (targets: readonly string[]) => {
        setBusy(true);
        setNote(null);
        // 不用 try/finally：React Compiler 降不了带 finalizer 的 try（`build prod` 会报
        // `Handle TryStatement with a finalizer`，整个组件退优化）
        await (async () => {
            if (filter === 'attention') {
                const pairs = rows
                    .filter((row) => targets.includes(row.chatId) && row.state === 'needs-attention')
                    .map((row) => ({ botId: row.botId }));
                const back = await retryRows(pairs);
                setNote(`已发「继续」给 ${String(back.started.length)} 个 bot`);
            } else if (filter === 'asking') {
                const asks = rows.filter(
                    (row) => targets.includes(row.chatId) && row.state === 'asking' && row.askId !== undefined,
                );
                for (const row of asks) await cancelAsk(row.chatId, row.askId!);
                setNote(`已取消 ${asks.length} 个提问`);
            } else if (filter === 'unread') {
                for (const chatId of targets) await markRead(chatId);
                setNote(`已把 ${targets.length} 个房间设为已读`);
            }
            setChecked(new Set());
            reload();
        })().then(
            () => undefined,
            (error: unknown) => setNote(error instanceof Error ? error.message : String(error)),
        );
        setBusy(false);
    };

    const batchLabel =
        filter === 'attention' ? '继续' : filter === 'asking' ? '取消 ask' : filter === 'unread' ? '设为已读' : null;
    const allLabel =
        filter === 'attention'
            ? '继续所有'
            : filter === 'asking'
              ? '取消所有 ask'
              : filter === 'unread'
                ? '全部已读'
                : null;

    // 页内容（不是 Sheet）：这一版占满所在区域，头 / 表头 / 表体 / 底栏四段竖排。
    // 之所以能这么写，是因为它现在挂在一个真 page 里（`/status/all`，见 workbench/status.ts）——
    // 关闭按钮由 page 自己不需要，离开这一页就是导航走。
    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
                <span className="text-sm font-medium">所有房间</span>
                <span className="text-xs text-muted-foreground">{loaded ? `${shown.length} 个房间` : '正在读…'}</span>
                <div className="ml-2 flex flex-wrap items-center gap-1" data-status-filters>
                    <Button
                        variant={filter === 'all' ? 'secondary' : 'ghost'}
                        size="xs"
                        onClick={() => {
                            setFilter('all');
                            setChecked(new Set());
                            setNote(null);
                        }}
                    >
                        全部
                    </Button>
                    {STATUS_KINDS.map((kind) => {
                        const Icon = kind.icon;
                        const count = counts[kind.key];
                        return (
                            <Button
                                key={kind.key}
                                variant={filter === kind.key ? 'secondary' : 'ghost'}
                                size="xs"
                                onClick={() => {
                                    setFilter(kind.key);
                                    setChecked(new Set());
                                    setNote(null);
                                }}
                            >
                                <Icon
                                    className={`size-3.5 ${count > 0 ? kind.tone : 'text-muted-foreground/60'}`}
                                    aria-hidden
                                />
                                {kind.label}
                                <span className="tabular-nums text-muted-foreground">{count} 个房间</span>
                            </Button>
                        );
                    })}
                </div>
                {/* u79：批量动作从底栏挪到上面（列表很长时底栏太远） */}
                <div className="ml-auto flex items-center gap-2">
                    {note === null ? null : <span className="text-xs text-muted-foreground">{note}</span>}
                    {allLabel === null ? null : (
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || shown.length === 0}
                            onClick={() => void runBatch(shown.map((r) => r.id))}
                        >
                            {allLabel}
                        </Button>
                    )}
                    {batchLabel === null ? null : (
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || selected.length === 0}
                            onClick={() => void runBatch(selected.map((r) => r.id))}
                        >
                            {filter === 'attention' ? <Play /> : <MailCheck />}
                            {batchLabel}选中（{selected.length}）
                        </Button>
                    )}
                </div>
            </div>

            <div className="flex shrink-0 items-center gap-2 border-b px-4 py-1 text-xs text-muted-foreground">
                <Checkbox
                    checked={shown.length > 0 && selected.length === shown.length}
                    onCheckedChange={(next) => checkAll(next === true)}
                    aria-label="全选"
                />
                {STATUS_KINDS.map((kind) => {
                    const Icon = kind.icon;
                    return (
                        <span key={kind.key} className="flex w-8 justify-center" title={kind.label}>
                            <Icon className="size-3.5" aria-label={kind.label} />
                        </span>
                    );
                })}
                <span className="ml-auto">{selected.length === 0 ? '' : `已选 ${selected.length}`}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
                {!loaded ? (
                    <p className="px-4 py-6 text-xs text-muted-foreground">正在读…</p>
                ) : shown.length === 0 ? (
                    <p className="px-4 py-6 text-xs text-muted-foreground">
                        {filter === 'all' ? '还没有房间' : '这一类现在没有房间'}
                    </p>
                ) : (
                    shown.map((chat) => (
                        <ChatRow
                            key={chat.id}
                            chatId={chat.id}
                            checked={checked.has(chat.id)}
                            onCheck={(on) => toggle(chat.id, on)}
                        />
                    ))
                )}
            </div>

        </div>
    );
}
