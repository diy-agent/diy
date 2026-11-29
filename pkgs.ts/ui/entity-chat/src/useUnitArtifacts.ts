// useUnitArtifacts —— 一条需求（或整个任务）名下的产物清单（2026-11-28）
//
// 为什么单独一个 hook 而不并进 useUnitDetail：产物是**宿主自动认的**（落消息时扫地址），
// 它会随每一轮变化；而需求详情是点开才拉一次的东西。混在一起会让「只是多了个 lab 地址」
// 也触发一次详情重取。
//
// 轮询节奏与账本一致（5s）：agent 起完 lab 就会多一条，人不用刷新。
import * as React from 'react';

import { diy2 } from './store';
import type { UnitArtifact } from '@diy-agent/chat-transport-rpc';

export function useUnitArtifacts(
    roomId: string,
    unitId?: string | null,
): { rows: UnitArtifact[]; error: string | null } {
    const [rows, setRows] = React.useState<UnitArtifact[]>([]);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        let alive = true;
        const load = (): void => {
            void diy2.units
                .artifacts(roomId, unitId ?? undefined)
                .then((view) => {
                    if (!alive) return;
                    setRows(view.rows);
                    setError(null);
                })
                .catch((err: unknown) => {
                    if (!alive) return;
                    setError(err instanceof Error ? err.message : String(err));
                });
        };
        load();
        const timer = setInterval(load, 5_000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [roomId, unitId]);

    return { rows, error };
}
