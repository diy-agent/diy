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

import { CircleDollarSign } from 'lucide-react';
import * as React from 'react';

import { moneyText, sessionCostOf } from '@diy-agent/chat-core';
import { CostMonitorPanel } from '@diy-agent/cost-monitor';
import { Button, Dialog, DialogContent, DialogTrigger } from '@diy-agent/ui-shadcn';
import type { Chat } from '../model';

import { conversationOf } from '../store';

export function CostChip({ chat }: { chat: Chat }): React.ReactNode {
    const conversation = React.useMemo(() => conversationOf(chat.id), [chat.id]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const [open, setOpen] = React.useState(false);
    const cost = sessionCostOf(state.turns);
    // 一轮都没跑过：不占位置（空 chip 只是噪音）
    if (cost.pricedTurns === 0 && !cost.unknown) return null;
    // 模型没配价目（或 0 轮有价）时显示 $0（2026-12-03 用户口径：不要「未定价」这个文字值）
    const label = cost.pricedTurns === 0 ? moneyText(0) : moneyText(cost.total);
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        className="gap-1 text-muted-foreground tabular-nums"
                        title={`本房间累计花费 ${label}（USD，models.dev 原生价、不换汇）· ${cost.pricedTurns} 轮有价 —— 点击看花费分析`}
                        aria-label="打开花费分析"
                    />
                }
            >
                <CircleDollarSign className="size-3" />
                {label}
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
