// useWorkItemBoard —— Work 账本（WorkItem 级）的数据源与写入（2026-12-28 批退役后重写）。
//
// 写入：
//   · 验收 / 打回：`workItems.accept` / `workItems.reject`（人动作，WorkItem 级）；
//   · 关闭 / 重开：`workItems.close`；删：`workItems.remove`；改正文：`workItems.setWorkItem`；
//   · flow 阶段动作（Work 级）：`flows.advance / skip / assess / reject`。
//
// 账本变更走房间事件订阅 `ledger.changed`（不再轮询）；写完立刻重拉一次。
import * as React from 'react';

import { diy } from './store';
import type { WorkItemBoardView } from '@diy-agent/chat-transport-rpc';
import { useLedgerChange } from './useLedgerChange';

export function useWorkItemBoard(chatId: string): {
    board: WorkItemBoardView | null;
    error: string | null;
    reload: () => void;
    /** 验收一条 WorkItem（done → closed） */
    acceptWorkItem: (workItemId: string) => Promise<boolean>;
    /** 打回一条 WorkItem（done → open；原因写 journal） */
    rejectWorkItem: (workItemId: string, reason?: string) => Promise<boolean>;
    /** 人自己关闭 / 重开一条（`closed = false` 重开） */
    setClosed: (workItemId: string, closed: boolean) => void;
    /** 删掉一条 WorkItem（真删） */
    removeWorkItem: (workItemId: string) => Promise<boolean>;
    /** 现场改 WorkItem 正文（只动 workitem 一格） */
    saveWorkItem: (workItemId: string, workitem: string) => Promise<boolean>;
    /** 推进当前 flow 阶段 */
    advanceFlow: () => Promise<boolean>;
    /** 跳过当前 flow 阶段 */
    skipFlow: () => Promise<boolean>;
    /** 待评估 → 选一个阶段 */
    assessFlow: (to: string) => Promise<boolean>;
    /** 打回到更早的阶段 */
    rejectFlow: (to: string, reason?: string) => Promise<boolean>;
} {
    const [board, setBoard] = React.useState<WorkItemBoardView | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const load = React.useCallback(() => {
        void diy.workItems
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
        load();
    }, [load]);
    useLedgerChange(chatId, load);

    const run = React.useCallback(
        async (action: () => Promise<unknown>): Promise<boolean> => {
            try {
                await action();
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [load],
    );

    const setClosed = React.useCallback(
        (workItemId: string, closed: boolean): void => {
            void diy.workItems
                .close(chatId, workItemId, closed)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [chatId, load],
    );

    return {
        board,
        error,
        reload: load,
        acceptWorkItem: React.useCallback(
            (workItemId) => run(() => diy.workItems.accept(chatId, workItemId)),
            [chatId, run],
        ),
        rejectWorkItem: React.useCallback(
            (workItemId, reason) => run(() => diy.workItems.reject(chatId, workItemId, reason)),
            [chatId, run],
        ),
        setClosed,
        removeWorkItem: React.useCallback(
            (workItemId) => run(() => diy.workItems.remove(chatId, workItemId)),
            [chatId, run],
        ),
        saveWorkItem: React.useCallback(
            (workItemId, workitem) => run(() => diy.workItems.setWorkItem(chatId, workItemId, workitem)),
            [chatId, run],
        ),
        advanceFlow: React.useCallback(() => run(() => diy.flows.advance(chatId)), [chatId, run]),
        skipFlow: React.useCallback(() => run(() => diy.flows.skip(chatId)), [chatId, run]),
        assessFlow: React.useCallback((to: string) => run(() => diy.flows.assess(chatId, to)), [chatId, run]),
        rejectFlow: React.useCallback(
            (to: string, reason?: string) => run(() => diy.flows.reject(chatId, to, reason)),
            [chatId, run],
        ),
    };
}
