// CostChip —— 输入框底栏常驻的「本房间累计花费」；点它 → 半窗花费分析面板。
//
// 用户 2026-11-30：「会话的总金额需要显示到输入框下面，和老 app 类似」——
// 之前它只躺在上下文面板的弹层里，得点开才看得到；而花费是要**随时瞥一眼**的数
// （判断还能不能再烧），藏起来等于没有。
//
// 口径与上下文面板同一份实现（`chat-core` 的 `sessionCostOf`）：只累加有金额的轮。
//
// 2026-12-18 用户：花费指示器要能**激活分析页**（默认本会话、页内可切「全部花费」）。
// 分析页本体在新包 `@diy-agent/cost-monitor`，这里只负责把触发点改成可点按钮 + 弹层尺寸。
// 同日用户：页面先放到按钮上最大化 —— 点按钮开的是铺满窗口的弹层（四边留 8px 窄边），
// 不再是 1100×640 半窗。
// 同日用户：对话里没有「请求」这个对应位置，告警就直接标在本会话金额上 ——
//   红点 = 我们破坏缓存（bug，去找开发者 / 更新版本）；黄点 = 服务商侧未给缓存（warn）。
//   计数走 `/api/cost/analysis?...&summary=1`（只回计数，不拉整份逐请求行）。

import { CircleDollarSign } from 'lucide-react';
import * as React from 'react';

import { moneyText, sessionCostOf } from '@diy-agent/chat-core';
import { CostMonitorPanel } from '@diy-agent/cost-monitor';
import { Button, Dialog, DialogContent, DialogTrigger, cn } from '@diy-agent/ui-shadcn';
import type { Chat } from '../model';

import { conversationOf } from '../store';

interface AlertSummary {
    readonly total: number;
    readonly bug: { readonly n: number; readonly wasted: number };
    readonly warn: { readonly n: number; readonly wasted: number };
}

export function CostChip({ chat }: { chat: Chat }): React.ReactNode {
    const conversation = React.useMemo(() => conversationOf(chat.id), [chat.id]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const [open, setOpen] = React.useState(false);
    const [alert, setAlert] = React.useState<AlertSummary | null>(null);
    const cost = sessionCostOf(state.turns);
    const turnList = Object.values(state.turns);
    const turnCount = turnList.length;
    const lastCost = turnList[turnCount - 1]?.cost ?? 0;
    // 每轮结束 / 换房间时拉一次告警计数（summary=1：只回 bug / warn 计数，不拉逐请求行）
    React.useEffect(() => {
        let alive = true;
        fetch(`/api/cost/analysis?scope=chat&chat=${encodeURIComponent(chat.id)}&summary=1`, {
            headers: { accept: 'application/json' },
        })
            .then((res) => (res.ok ? (res.json() as Promise<AlertSummary>) : null))
            .then((body) => {
                if (alive && body !== null) setAlert(body);
            })
            .catch(() => {
                /* 拿不到就不显示告警点（不是错误） */
            });
        return () => {
            alive = false;
        };
    }, [chat.id, turnCount, lastCost]);
    // 一轮都没跑过：不占位置（空 chip 只是噪音）
    if (cost.pricedTurns === 0 && !cost.unknown) return null;
    // 模型没配价目（或 0 轮有价）时显示 $0（2026-12-03 用户口径：不要「未定价」这个文字值）
    const label = cost.pricedTurns === 0 ? moneyText(0) : moneyText(cost.total);
    const dot = alert === null ? null : alert.bug.n > 0 ? 'bug' : alert.warn.n > 0 ? 'warn' : null;
    const alertNote =
        dot === null
            ? ''
            : dot === 'bug'
              ? ` · ⚠ 本会话 ${String(alert?.bug.n ?? 0)} 次「我们破坏缓存」（bug，多付 ${moneyText(alert?.bug.wasted ?? 0)}）`
              : ` · 服务商侧未给缓存 ${String(alert?.warn.n ?? 0)} 次（warn，多付 ${moneyText(alert?.warn.wasted ?? 0)}）`;
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        className="relative gap-1 text-muted-foreground tabular-nums"
                        title={`本房间累计花费 ${label}（USD，models.dev 原生价、不换汇）· ${cost.pricedTurns} 轮有价${alertNote} —— 点击看花费分析`}
                        aria-label="打开花费分析"
                    />
                }
            >
                <CircleDollarSign className="size-3" />
                {label}
                {dot === null ? null : (
                    <span
                        data-testid={dot === 'bug' ? 'cost-bug-dot' : 'cost-warn-dot'}
                        title={alertNote.replace(/^ · /, '')}
                        className={cn(
                            'absolute -top-1 -right-1 size-2 rounded-full ring-2 ring-background',
                            dot === 'bug' ? 'bg-destructive' : 'bg-amber-500',
                        )}
                    />
                )}
            </DialogTrigger>
            <DialogContent
                showCloseButton={false}
                className="top-2 right-2 bottom-2 left-2 flex h-auto w-auto max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-lg p-0 sm:max-w-none"
            >
                {open ? <CostMonitorPanel chatId={chat.id} onClose={() => setOpen(false)} /> : null}
            </DialogContent>
        </Dialog>
    );
}
