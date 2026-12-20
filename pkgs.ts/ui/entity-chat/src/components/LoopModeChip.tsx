// LoopModeChip —— 输入框底栏的「对话模式」：普通对话 / Loop（按所选工作模式跑自主循环）。
//
// 2026-12-19 用户提议的实验：loop 不再是一道 `/loop:` 指令，而是房间的**状态** ——
// 可以在状态上切换 / 退出；循环完成 / 受阻 / 被停止时服务端自动退回普通（bot 自动退出）。
// 状态真源在服务端（`chat.history.loop` 快照 + `loop.mode` 事件），这里只画状态、发切换意图。
//
// 2026-12-19 u34：Loop 模式不再是单一选项 —— 可配多个「工作模式」（内置 open / dev-review +
// 设置页里自定义的文本模式），菜单列出全部；选中哪个就把它的 policyId 一起发给服务端。

import { Check, ChevronDown, Repeat } from 'lucide-react';

import type { LoopMode, LoopState, LoopModeView } from '@diy-agent/chat-core';
import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@diy-agent/ui-shadcn';

/** 没有清单时的缺省模式（老服务端 / 测试）：只有内置的 Loop 模式（open） */
const FALLBACK_MODES: readonly LoopModeView[] = [{ id: 'open', name: 'Loop 模式', text: '', builtin: true }];

/** 名字兜底：清单里没有（比如老快照的 policyId）时按 id 认 */
function fallbackNameOf(policyId: string | undefined): string {
    if (policyId === 'dev-review') return '开发复审（dev-review）';
    return 'Loop 模式';
}

function modeNameOf(loop: LoopState, modes: readonly LoopModeView[] | undefined): string {
    const found = modes?.find((mode) => mode.id === loop.policyId);
    if (found !== undefined) return found.name;
    return fallbackNameOf(loop.policyId);
}

/** chip 上的名字：普通对话 / 模式名 / 模式名 · 第 N 轮 */
export function loopModeLabel(loop: LoopState, modes?: readonly LoopModeView[]): string {
    if (loop.mode !== 'loop') return '普通对话';
    const name = modeNameOf(loop, modes);
    return loop.active ? `${name} · 第 ${loop.round ?? 1} 轮` : name;
}

export function LoopModeChip({
    value,
    modes,
    running,
    onChange,
    onOpen,
}: {
    value: LoopState;
    /** Loop 工作模式清单（来自服务端 loopModes.list）；不给 = 只有缺省的 Loop 模式 */
    modes?: readonly LoopModeView[];
    /**
     * 本房间有轮在跑（服务端 running）。
     *   · 普通对话在跑 → 整个 chip 禁用：setLoopMode 只 armed（对下一条消息生效），
     *     运行中点选会让人以为已经切换了；等这一轮结束（空闲）再选。
     *   · 循环在跑 → 仍可点「普通对话」退出当前循环；换模式禁用（本循环已带自己的策略）。
     */
    running?: boolean;
    onChange: (mode: LoopMode, policyId?: string) => void;
    /** 菜单打开时回调（宿主可顺手重拉模式清单 —— 设置页刚改完要能立刻看见） */
    onOpen?: () => void;
}) {
    const options = modes === undefined || modes.length === 0 ? FALLBACK_MODES : modes;
    const label = loopModeLabel(value, modes);
    const selected = value.policyId ?? 'open';
    const locked = running === true;
    // 普通对话下的运行中：没有任何可选项（早已普通 / armed 也只能等下一条消息）→ 整个禁用
    const triggerDisabled = locked && value.active !== true;
    const lockHint = 'bot 运转中：等这一轮结束再切换对话模式';
    return (
        <DropdownMenu
            {...(onOpen === undefined
                ? {}
                : {
                      onOpenChange: (open: boolean) => {
                          if (open) onOpen();
                      },
                  })}
        >
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        aria-label={`对话模式：${label}`}
                        disabled={triggerDisabled}
                        {...(triggerDisabled ? { title: lockHint } : {})}
                        className="shrink-0 text-muted-foreground"
                    />
                }
            >
                <Repeat className="size-3 shrink-0" />
                <span className="max-w-40 truncate">{label}</span>
                <ChevronDown className="size-3 shrink-0" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-80">
                {locked && value.active === true && (
                    <div className="px-2 py-1.5 text-xs text-muted-foreground">
                        循环在跑：可「普通对话」退出；换模式等这一轮结束
                    </div>
                )}
                <DropdownMenuItem disabled={locked && value.active !== true} onClick={() => onChange('normal')}>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-xs text-foreground">普通对话</span>
                        <span className="text-xs text-muted-foreground">
                            {value.active ? '切回普通 = 退出当前循环（停掉这一轮）' : '照常对话，不跑循环'}
                        </span>
                    </span>
                    {value.mode === 'normal' && <Check className="size-3 shrink-0 text-foreground" />}
                </DropdownMenuItem>
                {options.map((mode) => {
                    const active = value.mode === 'loop' && selected === mode.id;
                    const desc =
                        mode.desc ??
                        (mode.id === 'open'
                            ? '自主循环：由 bot 自己决定做什么（聊天 / 写代码 / 作曲…），结束自动退回普通'
                            : (mode.text.trim().split('\n')[0] ?? '').slice(0, 80) || '自定义 Loop 工作模式');
                    return (
                        <DropdownMenuItem
                            key={mode.id}
                            disabled={locked}
                            onClick={() => onChange('loop', mode.id)}
                        >
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="truncate text-xs text-foreground">{mode.name}</span>
                                <span className="line-clamp-2 text-xs text-muted-foreground">{desc}</span>
                            </span>
                            {active && <Check className="size-3 shrink-0 text-foreground" />}
                        </DropdownMenuItem>
                    );
                })}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
