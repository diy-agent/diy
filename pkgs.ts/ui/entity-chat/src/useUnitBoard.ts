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

/** 开批 / 改批的入参（与 `units.batch.save` 同形；不传 `batchId` = 开新的一批） */
export interface BatchSaveInput {
    batchId?: string;
    title?: string;
    requirements?: string[];
    plan?: string;
    todos?: Array<{ id?: string; text: string; done?: boolean; note?: string }>;
    accept?: string;
    invariant?: string;
    git?: { worktree?: string; branch?: string; pr?: string };
}

export function useUnitBoard(chatId: string): {
    board: UnitBoardView | null;
    error: string | null;
    /** 人自己关闭 / 重开一条（`closed = false` 重开）—— 关闭权在人 */
    setClosed: (unit: string, closed: boolean) => void;
    /** 完成：人验收并收口（顺带收掉未处理的批注） */
    acceptAll: (unit: string) => void;
    /**
     * 收批（2026-12-12 批次成实体后按**批号**收）：todo 全勾才好收，
     * 一次把这批里还 open 的条目关掉；没勾完服务端会拒（错误进 `error`）。
     */
    acceptBatch: (batchId?: string) => Promise<void>;
    /** 开批 / 改批（不传 batchId = 开新的一批） */
    saveBatch: (input: BatchSaveInput) => Promise<boolean>;
    /** 踢出：把一条从当前批移走（那条回待选池，自己没被关） */
    kickUnit: (unit: string) => Promise<void>;
    /** 放弃这批（条目回池、不关） */
    closeBatch: () => Promise<void>;
    /** 退回并留一句批注（不满意时；条目会回到 open） */
    /** 写一条批注（**对整批**，2026-12-13 用户裁） */
    annotate: (text: string) => Promise<boolean>;
    /** 收掉一条批注（按批注改完、复查通过） */
    resolveNote: (noteId: string) => Promise<boolean>;
} {
    const [board, setBoard] = React.useState<UnitBoardView | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const load = React.useCallback(() => {
        void diy2.units
            .list(chatId)
            .then((body) => {
                setBoard(body);
                setError(null);
            })
            .catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
            });
    }, [chatId]);

    React.useEffect(() => {
        let alive = true;
        const tick = (): void => {
            void diy2.units
                .list(chatId)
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
    }, [chatId]);


    const setClosed = React.useCallback(
        (unit: string, closed: boolean): void => {
            // 与聚焦同理：写完立刻重拉，别本地猜（关掉聚焦那条时服务端会顺手清聚焦）
            void diy2.units
                .close(chatId, unit, closed)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [chatId, load],
    );

    const acceptAll = React.useCallback(
        (unit: string): void => {
            void diy2.units
                .accept(chatId, unit)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [chatId, load],
    );

    const acceptBatch = React.useCallback(
        async (batchId?: string): Promise<void> => {
            try {
                await diy2.units.acceptBatch(chatId, batchId);
                load();
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        },
        [chatId, load],
    );

    const saveBatch = React.useCallback(
        async (input: BatchSaveInput): Promise<boolean> => {
            try {
                await diy2.units.batches.save(chatId, input);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const kickUnit = React.useCallback(
        async (unit: string): Promise<void> => {
            try {
                await diy2.units.batches.remove(chatId, unit);
                load();
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        },
        [chatId, load],
    );

    const closeBatch = React.useCallback(
        async (): Promise<void> => {
            try {
                await diy2.units.batches.close(chatId);
                load();
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        },
        [chatId, load],
    );

    const annotate = React.useCallback(
        async (text: string): Promise<boolean> => {
            try {
                await diy2.units.batches.annotate(chatId, text);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );
    const resolveNote = React.useCallback(
        async (noteId: string): Promise<boolean> => {
            try {
                await diy2.units.batches.resolveNote(chatId, noteId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    return { board, error, setClosed, acceptAll, acceptBatch, saveBatch, kickUnit, closeBatch, annotate, resolveNote };
}
