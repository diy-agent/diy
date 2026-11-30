// ActiveGlyphs.tsx —— 标题栏右端的两颗**活动**图标：Bot N / 作业 M。
//
// 用户 2026-11-24 裁：**两颗并列，不合并**。它们是两种不同的活动（一轮对话 vs 一个后台进程），
// 合并成一个数之后「为什么亮」说不清，点进去也不知道该看哪儿。
//
// 为什么放在这里而不是壳（apps/diy2）：它读的是 entity-chat 的 store（全实例活动流），
// 壳不该认识「Bot」这个概念 —— 壳只负责把贡献摆进标题栏（见 workbench/window.tsx）。
//
// 标题栏里要一眼可认：不用 hover 才知道这是什么，也不用看空图标猜它是不是坏了。
// 所以两颗都带固定文字与数字（包括 0）；有活动时亮绿并呼吸，无活动时灰显。
// Bot 入口弹出运行中房间列表；后台任务入口打开全局面板。

import { AlertTriangle, MessageSquare, SquareTerminal } from 'lucide-react';
import * as React from 'react';

import { Button, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn';

import { roomTitle } from '../model';
import { roomTitle as roomTitleOf } from '../model';
import {
    actions,
    roomsOfStatus,
    useActiveJobs,
    useRoomStatusCounts,
    useRunningOf,
    useRunningSessionRooms,
} from '../store';

/** 图标、类别与总数都常显；视觉状态只表达是否正在活动 */
function Glyph({ icon, label, count, title }: { icon: React.ReactNode; label: string; count: number; title: string }) {
    const live = count > 0;
    return (
        <span
            className={`inline-flex items-center gap-1 whitespace-nowrap ${live ? 'text-emerald-400' : 'text-muted-foreground/70'}`}
            title={title}
        >
            <span className={live ? 'animate-pulse' : ''}>{icon}</span>
            <span className="text-xs leading-none">{label}</span>
            <span className="text-xs tabular-nums leading-none">{count}</span>
        </span>
    );
}

function RunningRoomRow({
    room,
    onSelect,
}: {
    room: ReturnType<typeof useRunningSessionRooms>[number];
    onSelect: () => void;
}) {
    const count = useRunningOf(room.id);
    if (count === 0) return null;
    return (
        <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onSelect}
            className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-xs"
        >
            <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />
            <span className="min-w-0 flex-1 truncate">{roomTitle(room)}</span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{count} 个成员在跑</span>
        </Button>
    );
}

/**
 * 「Bot」入口：点击弹出正在运行的房间列表。
 *
 * 数字与列表**同源**（`useRunningSessionRooms`）——各算一份就会出现「Bot 1、点开是空的」。
 */
export function ActiveSessionsGlyph() {
    const runningRooms = useRunningSessionRooms();
    const count = runningRooms.length;
    // 弹层的开合、外点关闭、Esc、碰撞翻转都交给官方 Popover
    const [open, setOpen] = React.useState(false);
    const close = React.useCallback(() => setOpen(false), []);
    const title = count === 0 ? '没有 Bot 在跑' : `${count} 个 Bot 在跑，点击查看列表`;
    return (
        <Popover open={open} onOpenChange={setOpen}>
            {/* 这颗 chip 与壳里那颗「后台任务」逐像素对齐（22px）：Button 的尺寸阶梯从
                h-6(24) 起，所以用 h-[20px] 覆盖回来 —— 换来的是统一的 focus ring 与 disabled 态 */}
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className={[
                            'h-[20px] gap-1 whitespace-nowrap px-1.5 leading-none',
                            count > 0 ? 'text-emerald-400' : 'text-muted-foreground/70',
                        ].join(' ')}
                        title={title}
                        aria-label={`Bot ${count}，查看正在运行的 Bot`}
                    />
                }
            >
                <span className={count > 0 ? 'animate-pulse' : ''}>
                    <MessageSquare className="size-3.5" />
                </span>
                <span className="text-xs leading-none">Bot</span>
                <span className="text-xs tabular-nums leading-none">{count}</span>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="start" aria-label="正在运行的 Bot" className="w-72 p-1">
                <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">正在运行的 Bot · {count}</div>
                {runningRooms.map((room) => (
                    <RunningRoomRow
                        key={room.id}
                        room={room}
                        onSelect={() => {
                            actions.select(room.id);
                            close();
                        }}
                    />
                ))}
                {count === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">当前没有运行中的 Bot</p>}
            </PopoverContent>
        </Popover>
    );
}

/**
 * 「出错」那颗：**上一轮失败的房间数**（与侧栏同一个判据 `broken`）。
 *
 * 用户 2026-11-30：「不管是啥原因出错了，就应该是出错的状态……需要在导航和全局会话指示器上看到错误」。
 * 只在 >0 时出现 —— 没错就完全不长出来，不占位置也不制造焦虑。
 * 点开列出这些房间，点一下就跳过去（和「Bot」那颗一样，数字与列表同源）。
 */
export function ActiveErrorsGlyph() {
    const { attention } = useRoomStatusCounts();
    const [open, setOpen] = React.useState(false);
    const close = React.useCallback(() => setOpen(false), []);
    if (attention === 0) return null;
    const rooms = roomsOfStatus('attention');
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-[20px] gap-1 whitespace-nowrap px-1.5 leading-none text-destructive"
                        title={`${attention} 个房间上一轮出错，点击查看`}
                        aria-label={`出错 ${attention}，查看出错的房间`}
                    />
                }
            >
                <AlertTriangle className="size-3.5" />
                <span className="text-xs leading-none">出错</span>
                <span className="text-xs tabular-nums leading-none">{attention}</span>
            </PopoverTrigger>
            <PopoverContent side="bottom" align="start" aria-label="出错的房间" className="w-72 p-1">
                <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">上一轮出错 · {attention}</div>
                {rooms.map((room) => (
                    <Button
                        key={room.id}
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                            actions.select(room.id);
                            close();
                        }}
                        className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-xs"
                    >
                        <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
                        <span className="min-w-0 flex-1 truncate">{roomTitleOf(room)}</span>
                    </Button>
                ))}
            </PopoverContent>
        </Popover>
    );
}

/** 「作业」那颗：实例账本里有几条后台 run 还活着 */
export function ActiveJobsGlyph() {
    const count = useActiveJobs();
    return (
        <Glyph
            icon={<SquareTerminal className="size-3.5" />}
            label="后台任务"
            count={count}
            title={count === 0 ? '没有后台任务在跑' : `${count} 个后台任务在跑（本实例全部，点击看全部）`}
        />
    );
}
