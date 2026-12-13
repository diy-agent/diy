// useUnitBatches —— 账本的**批次历史**（含已收的批）数据源。
//
// 为什么单独一个 hook（2026-12-13，u13）：`units.list` 只带**当前那一批**，而人还要能回头看
// 「上一批做了啥、当时提了什么意见」—— 那在 `units.batch.list`（RPC 早就有，之前零调用方）。
// 历史是「按需看一眼」的量，但折叠行上要显示条数，所以默认就拉一次、跟着 5 秒轮询走
// （一次索引查询，比轮询整棵树便宜）。
import * as React from 'react';

import { diy2 } from './store';
import type { UnitBatchView } from '@diy-agent/chat-transport-rpc';

const POLL_MS = 5000;

export function useUnitBatches(roomId: string, enabled = true): { batches: UnitBatchView[]; error: string | null } {
    const [batches, setBatches] = React.useState<UnitBatchView[]>([]);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        if (!enabled) return;
        let alive = true;
        const load = (): void => {
            void diy2.units.batches
                .list(roomId)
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
    }, [roomId, enabled]);

    return { batches, error };
}
