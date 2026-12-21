// cost-alert.ts —— 本房间花费告警计数（`/api/cost/analysis?...&summary=1`）的共用取数口。
//
// 两处要同一份数：输入框花费 chip 上的红 / 黄点（CostChip）与标题栏下方的错误横幅
// （CostAlertBanner）。两处各 fetch 一遍会各写一份依赖时机 —— 同一份口径就该只有一份实现。

import * as React from 'react';

import type { Chat } from '../model';
import { conversationOf } from '../store';

export interface CostAlertSummary {
    readonly total: number;
    readonly bug: { readonly n: number; readonly wasted: number };
    readonly warn: { readonly n: number; readonly wasted: number };
}

/**
 * 拉本房间的花费告警计数；每轮结束 / 换房间时重拉一次。
 *
 * 刷新时机与花费统计本身同源（`useTurns` 的 turns 数量 + 最后一条 cost）——
 * 不轮询：轮次结算落库后 `conversation` 才变，变了才重拉。
 */
export function useCostAlert(chat: Chat): CostAlertSummary | null {
    const conversation = React.useMemo(() => conversationOf(chat.id), [chat.id]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const [alert, setAlert] = React.useState<CostAlertSummary | null>(null);
    const turnList = Object.values(state.turns);
    const turnCount = turnList.length;
    const lastCost = turnList[turnCount - 1]?.cost ?? 0;
    React.useEffect(() => {
        let alive = true;
        fetch(`/api/cost/analysis?scope=chat&chat=${encodeURIComponent(chat.id)}&summary=1`, {
            headers: { accept: 'application/json' },
        })
            .then((res) => (res.ok ? (res.json() as Promise<CostAlertSummary>) : null))
            .then((body) => {
                if (alive && body !== null) setAlert(body);
            })
            .catch(() => {
                /* 拿不到就不显示告警（不是错误） */
            });
        return () => {
            alive = false;
        };
    }, [chat.id, turnCount, lastCost]);
    return alert;
}
