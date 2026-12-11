// CostChip —— 输入框底栏常驻的「本房间累计花费」。
//
// 用户 2026-11-30：「会话的总金额需要显示到输入框下面，和老 app 类似」——
// 之前它只躺在上下文面板的弹层里，得点开才看得到；而花费是要**随时瞥一眼**的数
// （判断还能不能再烧），藏起来等于没有。
//
// 口径与上下文面板同一份实现（`chat-core` 的 `sessionCostOf`）：只累加有金额的轮。

import { CircleDollarSign } from 'lucide-react';
import * as React from 'react';

import { moneyText, sessionCostOf } from '@diy-agent/chat-core';
import type { Room } from '../model';

import { conversationOf } from '../store';

export function CostChip({ room }: { room: Room }) {
    const conversation = React.useMemo(() => conversationOf(room.id), [room.id]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const cost = sessionCostOf(state.turns);
    // 一轮都没跑过：不占位置（空 chip 只是噪音）
    if (cost.pricedTurns === 0 && !cost.unknown) return null;
    // 模型没配价目（或 0 轮有价）时显示 $0（2026-12-03 用户口径：不要「未定价」这个文字值）
    const label = cost.pricedTurns === 0 ? moneyText(0) : moneyText(cost.total);
    return (
        <span
            title={`本房间累计花费 ${label}（USD，models.dev 原生价、不换汇）· ${cost.pricedTurns} 轮有价`}
            className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground tabular-nums"
        >
            <CircleDollarSign className="size-3" />
            {label}
        </span>
    );
}
