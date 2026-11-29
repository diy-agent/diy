// useRoomArtifacts —— 一个房间（任务/项目）里的**全部**产物（2026-11-28，2026-11-29 改）
//
// 为什么单独一个 hook 而不并进 useUnitDetail：产物是**宿主自动认的**（落消息时扫地址），
// 它会随每一轮变化；而需求详情是点开才拉一次的东西。混在一起会让「只是多了个 lab 地址」
// 也触发一次详情重取。
//
// 轮询节奏与账本一致（5s）：agent 起完 lab 就会多一条，人不用刷新。
//
// 2026-11-29 改：**返回整个房的清单，由调用方按 unitId 分组**。以前是「按 unit 拉、服务端顺带
// 把房间级的一起返回」，结果每条目标/需求的详情里都重复列同一批任务级产物（用户报
// 「每个 goal 里都有一样的产物」）。共用 ≠ 复制：任务级归任务级，需求只认自己那几条。
import * as React from 'react';

import { diy2 } from './store';
import type { UnitArtifact } from '@diy-agent/chat-transport-rpc';

export function useRoomArtifacts(roomId: string): { rows: UnitArtifact[]; error: string | null } {
    const [rows, setRows] = React.useState<UnitArtifact[]>([]);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        let alive = true;
        const load = (): void => {
            void diy2.units
                .artifacts(roomId)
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
    }, [roomId]);

    return { rows, error };
}
