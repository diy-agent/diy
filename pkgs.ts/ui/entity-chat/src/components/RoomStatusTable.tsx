// RoomStatusTable —— 「所有房间」的四类状态总表（三级 page 的替身，2026-11-29 重写）。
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
// 粒度：行是房间（能点进 `/room/...`），计数是该房间在这一类上的条数/席位数。

import { MailCheck, Play, X } from 'lucide-react';
import * as React from 'react';

import { Button, Checkbox, Sheet, SheetContent, SheetTitle } from '@diy-agent/ui-shadcn';

import { roomTitle } from '../model';
import {
    actions,
    cancelAsk,
    markRead,
    useBrokenOf,
    usePendingAskOf,
    useRooms,
    useRunningOf,
    useUnreadByRoom,
    useUnreadOf,
} from '../store';
import { retryRows, useBotRows } from '../bots';

type Filter = 'all' | 'asking' | 'attention' | 'running' | 'unread';

const KINDS: ReadonlyArray<{ key: Exclude<Filter, 'all'>; sym: string; label: string; on: string }> = [
    { key: 'asking', sym: '?', label: '等你回答', on: 'text-sky-400' },
    { key: 'attention', sym: '!', label: '上一轮出错', on: 'text-rose-400' },
    { key: 'running', sym: '▶', label: '在跑', on: 'text-emerald-400' },
    { key: 'unread', sym: '●', label: '有未读', on: 'text-blue-400' },
];

const FILTERS: ReadonlyArray<{ id: Filter; label: string; sym?: string }> = [
    { id: 'all', label: '全部' },
    { id: 'asking', label: '等你回答', sym: '?' },
    { id: 'attention', label: '上一轮出错', sym: '!' },
    { id: 'running', label: '在跑', sym: '▶' },
    { id: 'unread', label: '有未读', sym: '●' },
];

/** 一个房间在这一类上的「有几件事」——四列与标题栏同构 */
function RoomRow({
    roomId,
    checked,
    onCheck,
}: {
    roomId: string;
    checked: boolean;
    onCheck: (on: boolean) => void;
}) {
    const asking = usePendingAskOf(roomId);
    const broken = useBrokenOf(roomId);
    const running = useRunningOf(roomId);
    const unread = useUnreadOf(roomId);
    const room = useRooms().find((item) => item.id === roomId);
    if (room === undefined) return null;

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
                onClick={() => actions.select(roomId)}
                className="min-w-0 flex-1 truncate text-left text-xs hover:underline"
                title={`去 ${roomTitle(room)}`}
            >
                {roomTitle(room)}
            </button>
            {cell(asking, 'text-sky-400')}
            {cell(broken, 'text-rose-400')}
            {cell(running, 'text-emerald-400')}
            {cell(unread, 'text-blue-400')}
        </div>
    );
}

export function RoomStatusTable({ onClose }: { onClose: () => void }) {
    const rooms = useRooms();
    const unread = useUnreadByRoom();
    const { rows, loaded, reload } = useBotRows(true);
    const [filter, setFilter] = React.useState<Filter>('all');
    const [checked, setChecked] = React.useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState<string | null>(null);

    // 每个房间在这一类上有没有东西（筛选与批量都用它，判据与四颗同源）
    const hits = React.useCallback(
        (roomId: string): boolean => {
            if (filter === 'all') return true;
            // 前三类看席位（BotRow），未读是**房间级**（不在 BotRow 里）
            switch (filter) {
                case 'asking':
                    return rows.some((row) => row.roomId === roomId && row.state === 'asking');
                case 'attention':
                    return rows.some((row) => row.roomId === roomId && row.state === 'needs-attention');
                case 'running':
                    return rows.some((row) => row.roomId === roomId && row.state === 'running');
                case 'unread':
                    return (unread[roomId] ?? 0) > 0;
            }
        },
        [filter, rows, unread],
    );

    const shown = rooms.filter((room) => hits(room.id));
    const selected = shown.filter((room) => checked.has(room.id));

    const toggle = (roomId: string, on: boolean) => {
        setChecked((previous) => {
            const next = new Set(previous);
            if (on) next.add(roomId);
            else next.delete(roomId);
            return next;
        });
    };

    const checkAll = (on: boolean) => setChecked(on ? new Set(shown.map((room) => room.id)) : new Set());

    /** 三类批量动作：按当前筛选档决定做哪一件（用户要求「对齐二级和三级」） */
    const runBatch = async (targets: readonly string[]) => {
        setBusy(true);
        setNote(null);
        try {
            if (filter === 'attention') {
                const pairs = rows
                    .filter((row) => targets.includes(row.roomId) && row.state === 'needs-attention')
                    .map((row) => ({ roomId: row.roomId, botId: row.botId }));
                const back = await retryRows(pairs);
                setNote(`已发「继续」给 ${back.started.reduce((sum, item) => sum + item.botIds.length, 0)} 个席位`);
            } else if (filter === 'asking') {
                const asks = rows.filter((row) => targets.includes(row.roomId) && row.state === 'asking' && row.askId !== undefined);
                for (const row of asks) await cancelAsk(row.roomId, row.askId!);
                setNote(`已取消 ${asks.length} 个提问`);
            } else if (filter === 'unread') {
                for (const roomId of targets) await markRead(roomId);
                setNote(`已把 ${targets.length} 个房间设为已读`);
            }
            setChecked(new Set());
            reload();
        } catch (error: unknown) {
            setNote(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    const batchLabel =
        filter === 'attention' ? '继续' : filter === 'asking' ? '取消 ask' : filter === 'unread' ? '设为已读' : null;
    const allLabel =
        filter === 'attention' ? '继续所有' : filter === 'asking' ? '取消所有 ask' : filter === 'unread' ? '全部已读' : null;

    return (
        <Sheet open onOpenChange={(next) => !next && onClose()}>
            <SheetContent side="top" showCloseButton={false} className="h-auto max-h-[72vh] gap-0 overflow-hidden p-0">
                <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
                    <SheetTitle className="text-sm font-medium">所有房间</SheetTitle>
                    <span className="text-xs text-muted-foreground">
                        {loaded ? `${shown.length} 个房间` : '正在读…'}
                    </span>
                    <div className="ml-2 flex items-center gap-1">
                        {FILTERS.map((item) => (
                            <Button
                                key={item.id}
                                variant={filter === item.id ? 'secondary' : 'ghost'}
                                size="xs"
                                onClick={() => {
                                    setFilter(item.id);
                                    setChecked(new Set());
                                    setNote(null);
                                }}
                            >
                                {item.sym === undefined ? null : <span className={item.id === filter ? '' : 'opacity-70'}>{item.sym}</span>}
                                {item.label}
                            </Button>
                        ))}
                    </div>
                    <Button variant="ghost" size="icon-xs" onClick={onClose} title="关闭" className="ml-auto">
                        <X className="size-3.5" />
                    </Button>
                </div>

                <div className="flex shrink-0 items-center gap-2 border-b px-4 py-1 text-xs text-muted-foreground">
                    <Checkbox
                        checked={shown.length > 0 && selected.length === shown.length}
                        onCheckedChange={(next) => checkAll(next === true)}
                        aria-label="全选"
                    />
                    <span className="w-8 text-center">?</span>
                    <span className="w-8 text-center">!</span>
                    <span className="w-8 text-center">▶</span>
                    <span className="w-8 text-center">●</span>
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
                        shown.map((room) => (
                            <RoomRow
                                key={room.id}
                                roomId={room.id}
                                checked={checked.has(room.id)}
                                onCheck={(on) => toggle(room.id, on)}
                            />
                        ))
                    )}
                </div>

                <div className="flex shrink-0 items-center gap-2 border-t px-4 py-2">
                    {note === null ? (
                        <span className="text-xs text-muted-foreground">
                            {allLabel === null ? '在"等你回答 / 上一轮出错 / 有未读"这几档下有批量动作' : ''}
                        </span>
                    ) : (
                        <span className="text-xs text-muted-foreground">{note}</span>
                    )}
                    <div className="ml-auto flex items-center gap-2">
                        {allLabel === null ? null : (
                            <Button variant="ghost" size="sm" disabled={busy || shown.length === 0} onClick={() => void runBatch(shown.map((r) => r.id))}>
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
            </SheetContent>
        </Sheet>
    );
}
