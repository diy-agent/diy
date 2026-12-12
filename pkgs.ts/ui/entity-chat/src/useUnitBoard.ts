// useUnitBoard —— 「目标」视图（列表 / 源码两种形态）的数据源。
//
// 为什么要抽：列表与源码讲的是同一份数据（源码那一侧由 `useUnitText` 取，形态一致），
// 各写一份轮询会出现「一个形态刷新了、另一个还是旧的」这种谁也说不清的现象；
// 而且轮询节奏（5s）与错误处理也该只有一处。
//
// 为什么轮询而不是订阅事件：unit 只有 agent 写，改图频率是「分钟级」，不值得为它新开一种
// 事件类型（事件通道现在是给对话流用的）。要改成推送时，改这一个文件就够。
//
// 2026-12-09 加 `setFocus`：人点「开始做 / 停」要立刻有反应（等 5s 轮询像没生效）。
// 写完之后**立刻重拉一次**而不是本地猜状态 —— 聚焦的有效性（指向的条目还在不在 / 关没关）
// 由服务端说了算，本地拼一份就会与服务端分叉。
import * as React from 'react';

import { diy2 } from './store';
import type { UnitBoardView } from '@diy-agent/chat-transport-rpc';

const POLL_MS = 5000;

export function useUnitBoard(roomId: string): {
    board: UnitBoardView | null;
    error: string | null;
    /** 把某一条钉成（或取消）现在做的那条；`null` = 取消 */
    setFocus: (unit: string | null) => void;
    /** 人自己关闭 / 重开一条（`closed = false` 重开）—— 关闭权在人 */
    setClosed: (unit: string, closed: boolean) => void;
    /** 完成：人验收并收口（顺带收掉未处理的批注） */
    acceptAll: (unit: string) => void;
    /**
     * 整批收（2026-12-12）：把这一批里「等你验收」的几条一次收掉。
     * 服务端只收 bot 全勾完的，其余原样留着（返回里点名跳过谁）。
     */
    acceptBatch: (batch: string) => Promise<void>;
    /** 退回并留一句批注（不满意时；条目会回到 open） */
    annotate: (unit: string, text: string) => Promise<boolean>;
} {
    const [board, setBoard] = React.useState<UnitBoardView | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const load = React.useCallback(() => {
        void diy2.units
            .list(roomId)
            .then((body) => {
                setBoard(body);
                setError(null);
            })
            .catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
            });
    }, [roomId]);

    React.useEffect(() => {
        let alive = true;
        const tick = (): void => {
            void diy2.units
                .list(roomId)
                .then((body) => {
                    if (!alive) return;
                    setBoard(body);
                    setError(null);
                })
                .catch((cause: unknown) => {
                    if (alive) setError(cause instanceof Error ? cause.message : String(cause));
                });
        };
        tick();
        const timer = setInterval(tick, POLL_MS);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [roomId]);

    const setFocus = React.useCallback(
        (unit: string | null): void => {
            // 先写服务端再重拉（不乐观更新）：聚焦指向已关闭的条会被服务端拒，本地先改会闪一下再弹回
            void diy2.units
                .focus(roomId, unit)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [roomId, load],
    );

    const setClosed = React.useCallback(
        (unit: string, closed: boolean): void => {
            // 与聚焦同理：写完立刻重拉，别本地猜（关掉聚焦那条时服务端会顺手清聚焦）
            void diy2.units
                .close(roomId, unit, closed)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [roomId, load],
    );

    const acceptAll = React.useCallback(
        (unit: string): void => {
            void diy2.units
                .accept(roomId, unit)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [roomId, load],
    );

    const acceptBatch = React.useCallback(
        async (batch: string): Promise<void> => {
            try {
                await diy2.units.acceptBatch(roomId, batch);
                load();
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        },
        [roomId, load],
    );

    const annotate = React.useCallback(
        async (unit: string, text: string): Promise<boolean> => {
            try {
                await diy2.units.annotate(roomId, unit, text);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [roomId, load],
    );

    return { board, error, setFocus, setClosed, acceptAll, acceptBatch, annotate };
}
