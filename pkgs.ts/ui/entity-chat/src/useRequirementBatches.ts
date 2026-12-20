// useRequirementBatches —— 账本的**全部批次**（状态派生：未开始 / 进行中 / 待验收 / 已收）数据源。
//
// 2026-12-16 批次为中心：`requirements.list` 只带 requirements 行，批次走 `batches.list` 域一次拉全
// —— 界面上「未关闭批」就是这里不在 closed 的那些。
// 历史是「按需看一眼」的量，但折叠行上要显示条数，所以默认就拉一次、跟着 5 秒轮询走。
//
// 2026-12-20（u36）：写操作（验收 / 取消 / 恢复 / 意见…）之后要**立刻**重拉一次 —— 以前只能等
// 5 秒轮询（后台还会被节流），点了验收卡片半天不变，看着像"反应极慢"。返回的 `reload` 给那个用。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementBatchView } from '@diy-agent/chat-transport-rpc';

const POLL_MS = 5000;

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
        const timer = setInterval(load, POLL_MS);
        return () => clearInterval(timer);
    }, [enabled, load]);

    return { batches, error, reload: load };
}
