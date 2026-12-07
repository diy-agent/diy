// useBotRetry —— 只订阅**一个成员**的重试事实（与 useBotProgress 同一个理由、同一套写法）。
//
// 为什么不把 state.retrying 顺着 props 传下去：`retry` 事件虽然低频（一次重试一条，
// 一轮最多 5 条），但它与 text.delta 共用同一个 store 订阅 —— 让整棵时间线为它重渲
// 就为了改一行茶色小字，代价与收益完全不成比例。真正需要它的只有 TurnFooter 那一个组件。
//
// getSnapshot 必须**按字段比较再返回旧引用**：store 里任何变化都会让 useSyncExternalStore
// 再调它一次，每次返回新对象 = 无限重渲（这条坑在 useBotProgress 里已经踩过）。

import type { TurnRetryState } from '@diy-agent/chat-core';
import * as React from 'react';

import { conversationOf } from '../store';

function sameRetry(a: TurnRetryState, b: TurnRetryState): boolean {
    return (
        a.attempt === b.attempt &&
        a.max === b.max &&
        a.code === b.code &&
        a.reason === b.reason &&
        a.delayMs === b.delayMs &&
        a.at === b.at
    );
}

export function useBotRetry(roomId: string | undefined, botId: string | undefined): TurnRetryState | undefined {
    const conversation = React.useMemo(() => (roomId === undefined ? undefined : conversationOf(roomId)), [roomId]);
    const cache = React.useRef<TurnRetryState | undefined>(undefined);

    const getSnapshot = React.useCallback((): TurnRetryState | undefined => {
        const next = conversation?.get().retrying[botId ?? ''] ?? undefined;
        const prev = cache.current;
        if (prev === next) return prev;
        if (prev !== undefined && next !== undefined && sameRetry(prev, next)) return prev;
        cache.current = next;
        return next;
    }, [conversation, botId]);

    const subscribe = React.useCallback(
        (listener: () => void) => conversation?.subscribe(listener) ?? (() => {}),
        [conversation],
    );
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
