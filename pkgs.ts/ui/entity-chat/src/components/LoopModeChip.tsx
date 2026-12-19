// LoopModeChip —— 输入框底栏的「对话模式」：普通对话 / Loop（自主循环能力）。
//
// 2026-12-19 用户提议的实验：loop 不再是一道 `/loop:` 指令，而是房间的**状态** ——
// 可以在状态上切换 / 退出；循环完成 / 受阻 / 被停止时服务端自动退回普通（bot 自动退出）。
// 状态真源在服务端（`chat.history.loop` 快照 + `loop.mode` 事件），这里只画状态、发切换意图。
// skill / 自定义规范 等工作方式选项已按用户的实验要求清掉，只留普通与 Loop。

import { Check, ChevronDown, Repeat } from 'lucide-react';

import type { LoopMode, LoopState } from '@diy-agent/chat-core';
import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@diy-agent/ui-shadcn';

/** chip 上的名字：普通对话 / Loop 模式 / Loop·第 N 轮 */
export function loopModeLabel(loop: LoopState): string {
    if (loop.mode !== 'loop') return '普通对话';
    return loop.active ? `Loop · 第 ${loop.round ?? 1} 轮` : 'Loop 模式';
}

export function LoopModeChip({
    value,
    onChange,
}: {
    value: LoopState;
    onChange: (mode: LoopMode) => void;
}) {
    const label = loopModeLabel(value);
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        aria-label={`对话模式：${label}`}
                        className="shrink-0 text-muted-foreground"
                    />
                }
            >
                <Repeat className="size-3 shrink-0" />
                <span className="max-w-40 truncate">{label}</span>
                <ChevronDown className="size-3 shrink-0" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-72">
                <DropdownMenuItem onClick={() => onChange('normal')}>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-xs text-foreground">普通对话</span>
                        <span className="text-xs text-muted-foreground">
                            {value.active ? '切回普通 = 退出当前循环（停掉这一轮）' : '照常对话，不跑循环'}
                        </span>
                    </span>
                    {value.mode === 'normal' && <Check className="size-3 shrink-0 text-foreground" />}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onChange('loop')}>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-xs text-foreground">Loop 模式</span>
                        <span className="text-xs text-muted-foreground">
                            自主循环：由 bot 自己决定做什么（聊天 / 写代码 / 作曲…），结束自动退回普通
                        </span>
                    </span>
                    {value.mode === 'loop' && <Check className="size-3 shrink-0 text-foreground" />}
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
