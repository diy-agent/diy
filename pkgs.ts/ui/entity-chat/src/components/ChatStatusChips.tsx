// ChatStatusChips —— 标题栏那颗「实例状态」图标（lab 试探版，2026-12-22 用户提的方向）。
//
// 旧形态（2026-12-17 用户裁）：四颗「图标 + 数字」并排（? 等你 / ! 出错 / ▶ 在跑 / ✉ 未读），
// 0 也显示。问题：24px 标题栏里四个 40×20 按钮全是裸数字，含义要 hover 才知道。
//
// 新形态（本次试探）：一颗图标，按状态着色 + 两个角标：
//   · 颜色  = 上一轮出错 → 红（destructive）；否则有在跑 → 绿（emerald，带「在跑」动效）；
//             都没有 → 常态灰（无运行）
//   · 问号  = 有提问等你答（右上角附加的小 ?）
//   · 蓝点  = 有未读（右下角小圆点）
//   · 数字  = 不在标题栏上常驻；点开弹层看四类各几个房间（弹层里可进「所有房间」页）
//
// 「在跑」动效（breathe / ping / spin）的偏好已挪进 Theme 面板（u9），
// 与左侧导航状态图标共用 `../statusMotion` 里的那一份（u8）。
//
// 颜色优先级：出错 > 在跑 > 常态（要你处理的事压过「正在干活」；与 design.md §状态 × 三处同源）。

import { Activity, CircleAlert, CircleHelp, Mail, Play } from 'lucide-react';
import * as React from 'react';

import { Button, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn';

import { StatusMotionMark, useStatusMotion } from '../statusMotion';
import { useChatStatusCounts, type ChatStatusKind } from '../store';

interface Kind {
    key: ChatStatusKind;
    icon: typeof CircleAlert;
    label: string;
    /** 这一类在弹层里的色 */
    tone: string;
}

const KINDS: readonly Kind[] = [
    { key: 'asking', icon: CircleHelp, label: '等你回答', tone: 'text-sky-500' },
    { key: 'attention', icon: CircleAlert, label: '上一轮出错', tone: 'text-destructive' },
    { key: 'running', icon: Play, label: '在跑', tone: 'text-emerald-500' },
    { key: 'unread', icon: Mail, label: '有未读', tone: 'text-sky-500' },
];

export function ChatStatusChips({ onOpenAll }: { onOpenAll?: () => void } = {}) {
    const counts = useChatStatusCounts();
    const { asking, attention, running, unread } = counts;
    const [open, setOpen] = React.useState(false);
    const motion = useStatusMotion();

    const tone = attention > 0 ? 'error' : running > 0 ? 'running' : 'idle';
    const toneClass =
        tone === 'error' ? 'text-destructive' : tone === 'running' ? 'text-emerald-500' : 'text-muted-foreground/60';

    const summary = `等你回答 ${String(asking)} · 上一轮出错 ${String(attention)} · 在跑 ${String(running)} · 有未读 ${String(unread)} 个房间`;
    const stateText =
        tone === 'error'
            ? '有上一轮出错的房间'
            : tone === 'running'
              ? '有房间在跑'
              : asking > 0 || unread > 0
                ? '有房间在等你'
                : '没有需要处理的房间';

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-2xs"
                        className={`relative ${toneClass}`}
                        title={`${stateText}（${summary}）`}
                        aria-label={`房间状态：${summary}`}
                    />
                }
            >
                {tone === 'running' ? (
                    <StatusMotionMark motion={motion} iconClass="size-3.5" />
                ) : (
                    <Activity
                        aria-hidden
                        className={`size-3.5 shrink-0 ${tone === 'error' ? 'wb-status-glow' : ''}`}
                    />
                )}
                {asking > 0 ? (
                    <CircleHelp
                        aria-hidden
                        strokeWidth={2.5}
                        className="absolute -top-1 -right-1 size-3.5 rounded-full bg-background text-sky-500"
                    />
                ) : null}
                {unread > 0 ? (
                    <span
                        aria-hidden
                        className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-sky-500"
                    />
                ) : null}
            </PopoverTrigger>
            <PopoverContent side="bottom" align="end" aria-label="房间状态汇总" className="w-64 p-1">
                {KINDS.map((kind) => {
                    const count = counts[kind.key];
                    const Icon = kind.icon;
                    const live = count > 0;
                    return (
                        <Button
                            key={kind.key}
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-auto w-full justify-start gap-2 px-2 py-1.5"
                            onClick={() => {
                                setOpen(false);
                                onOpenAll?.();
                            }}
                        >
                            <Icon
                                className={`size-3.5 shrink-0 ${live ? kind.tone : 'text-muted-foreground/60'}`}
                                aria-hidden
                            />
                            <span className={`text-xs ${live ? 'text-foreground' : 'text-muted-foreground'}`}>
                                {kind.label}
                            </span>
                            <span className="ml-auto text-xs tabular-nums text-muted-foreground">{count} 个房间</span>
                        </Button>
                    );
                })}
                <div className="mt-1 border-t px-2 pt-1">
                    <Button
                        variant="ghost"
                        size="xs"
                        className="w-full justify-center text-muted-foreground"
                        disabled={onOpenAll === undefined}
                        onClick={() => {
                            setOpen(false);
                            onOpenAll?.();
                        }}
                    >
                        所有房间 ›
                    </Button>
                </div>
            </PopoverContent>
        </Popover>
    );
}
