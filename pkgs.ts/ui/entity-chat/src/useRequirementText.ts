// useRequirementText —— 「目标」视图里源码形态的数据源：模型实际读到的 `requirements` 节原文。
//
// 为什么单独一个 hook 而不是塞进 `useRequirementBoard`：两者触发的时机不同 —— 树一直在跟
// 账本事件（ledger.changed），原文只在人切到「源码」时才有必要拉，所以这里由 `enabled` 把关。
// 2026-12-20（u39）：原来 5 秒轮询，改成同一个房间事件订阅（收到 ledger.changed / ready 就重拉）。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementTextView } from '@diy-agent/chat-transport-rpc';
import { useLedgerChange } from './useLedgerChange';

/**
 * `enabled=false` 时不拉取（保留上次结果）：源码形态是「按需看一眼」，
 * 没切到源码就不该跟着账本事件白花 RPC 与 DOM 重排。
 */
export function useRequirementText(
    chatId: string,
    enabled: boolean,
): { view: RequirementTextView | null; error: string | null } {
    const [view, setView] = React.useState<RequirementTextView | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const aliveRef = React.useRef(true);

    React.useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    const load = React.useCallback((): void => {
        if (!enabled) return;
        void diy2.requirements
            .text(chatId)
            .then((body) => {
                if (!aliveRef.current) return;
                setView(body);
                setError(null);
            })
            .catch((cause: unknown) => {
                if (aliveRef.current) setError(cause instanceof Error ? cause.message : String(cause));
            });
    }, [chatId, enabled]);

    React.useEffect(() => {
        if (!enabled) return;
        load();
    }, [enabled, load]);
    useLedgerChange(chatId, load, enabled);

    return { view, error };
}
