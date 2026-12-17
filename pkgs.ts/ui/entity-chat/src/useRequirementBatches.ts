// useRequirementBatches —— 账本的**全部批次**（prep / active / closed）数据源。
//
// 2026-12-16 批次为中心：`requirements.list` 只带 requirements 行，批次（含准备批 prep 与已收的）走
// 新 `batches.list` 域一次拉全 —— 界面上「未完成批次」就是这里不在 closed 的那些。
// 历史是「按需看一眼」的量，但折叠行上要显示条数，所以默认就拉一次、跟着 5 秒轮询走。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementBatchView } from '@diy-agent/chat-transport-rpc';

const POLL_MS = 5000;

export function useRequirementBatches(chatId: string, enabled = true): { batches: RequirementBatchView[]; error: string | null } {
    const [batches, setBatches] = React.useState<RequirementBatchView[]>([]);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        if (!enabled) return;
        let alive = true;
        const load = (): void => {
            void diy2.batches
                .list(chatId)
                .then((body) => {
                    if (!alive) return;
                    setBatches(body.batches);
                    setError(null);
                })
                .catch((cause: unknown) => {
                    if (alive) setError(cause instanceof Error ? cause.message : String(cause));
                });
        };
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [chatId, enabled]);

    return { batches, error };
}
