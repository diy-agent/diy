// useRequirementBatches —— 账本的**全部批次**（状态派生：未开始 / 进行中 / 待验收 / 已收）数据源。
//
// 2026-12-16 批次为中心：`requirements.list` 只带 requirements 行，批次走 `batches.list` 域一次拉全
// —— 界面上「未关闭批」就是这里不在 closed 的那些。
// 历史是「按需看一眼」的量，但折叠行上要显示条数，所以默认就拉一次、跟着 5 秒轮询走。
//
// 2026-12-20：不再 5 秒轮询 —— u39 改订阅房间事件 `ledger.changed`（重连 ready 也补拉）；
// 写操作（验收 / 取消 / 恢复 / 修改要求…）之后仍**立刻**重拉一次（`reload` 返回给页面用，
// 本机点了一下不该等网络推送绕一圈）。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementBatchView } from '@diy-agent/chat-transport-rpc';
import { useLedgerChange } from './useLedgerChange';

export function useRequirementBatches(
    chatId: string,
    enabled = true,
): { batches: RequirementBatchView[]; error: string | null; reload: () => void } {
    const [batches, setBatches] = React.useState<RequirementBatchView[]>([]);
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
        void diy2.batches
            .list(chatId)
            .then((body) => {
                if (!aliveRef.current) return;
                setBatches(body.batches);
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
    // 2026-12-20（u39）：账本变更走房间事件订阅（原来 5 秒轮询）
    useLedgerChange(chatId, load, enabled);

    return { batches, error, reload: load };
}
