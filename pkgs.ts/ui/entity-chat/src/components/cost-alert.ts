// cost-alert.ts —— 本房间花费异常（「我们破坏缓存 bug」）的共用取数口（Work #347 u5）。
//
// 2027-01-01 用户：「只有异常 cost 才通知」「cost 相关有花费分析的角标，重叠不？统一一下机制」。
// 现在与状态箱（channel='cost' 的状态式 notice）**同一条数据**：
//   · 扫描（apps/diy/server/cost-notices.ts）按唯一判据 costAnomalyByChat 写 notice
//     （condition = cost:bug:<chatId>，条件归零自动 resolved；level=inbox）；
//   · CostAlertBanner 读这条 notice（resolvedAt === null 即 bug 成立）—— 不会出现「横幅亮、状态箱没条」或反过来；
//   · warn（服务商侧丢缓存）不建 notice、不上横幅（用户：只有异常 cost 才通知）。
// 刷新时机：本房间轮次变化（turns/cost）+ 10s 轮询（扫描 60s 一轮，等自动 resolved）。

import * as React from 'react';

import type { Chat } from '../model';
import { conversationOf, diy } from '../store';

export interface CostAlertSummary {
    readonly total: number;
    readonly bug: { readonly n: number; readonly wasted: number };
    readonly warn: { readonly n: number; readonly wasted: number };
}

const POLL_MS = 10_000;
const ZERO: CostAlertSummary = { total: 0, bug: { n: 0, wasted: 0 }, warn: { n: 0, wasted: 0 } };

/**
 * 拉本房间的花费异常计数（来自状态箱 channel='cost' 的同一条 notice）。
 * 每轮结束 / 换房间时重拉，并 10s 轮询一次跟扫描（60s）对齐。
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
        const load = (): void => {
            const api = diy.notices;
            if (api?.list === undefined) return;
            void api
                .list({ channel: 'cost', view: 'all', subjectId: chat.id, limit: 20 })
                .then((res) => {
                    if (!alive) return;
                    const notice = (res.notices ?? []).find(
                        (item) =>
                            item.kind === 'cost-cache-bug' &&
                            item.subjectId === chat.id &&
                            item.resolvedAt === null,
                    );
                    if (notice === undefined) {
                        setAlert(ZERO);
                        return;
                    }
                    const ev = notice.evidence as Record<string, unknown>;
                    const numOf = (key: string): number => {
                        const value = ev[key];
                        return typeof value === 'number' ? value : 0;
                    };
                    setAlert({
                        total: numOf('total'),
                        bug: { n: numOf('bugN'), wasted: numOf('wasted') },
                        warn: { n: numOf('warnN'), wasted: numOf('warnWasted') },
                    });
                })
                .catch(() => {
                    /* 拿不到就不显示告警（不是错误） */
                });
        };
        load();
        const timer = window.setInterval(load, POLL_MS);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, [chat.id, turnCount, lastCost]);
    return alert;
}
