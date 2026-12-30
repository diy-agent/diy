// useWorkItemBoard —— Work 账本（WorkItem 级）的数据源与写入（2026-12-28 批退役后重写）。
//
// 写入：
//   · 验收 / 打回：`works.accept` / `works.reject`（人动作，**Work 级**，2026-12-28 u74）；
//   · 关闭 / 重开：`workItems.close`；删：`workItems.remove`；改正文：`workItems.setWorkItem`；设优先级：`workItems.setPriority`；
//   · flow 阶段动作（Work 级）：`flows.advance / skip / assess / reject`。
//
// 账本变更走房间事件订阅 `ledger.changed`（不再轮询）；写完立刻重拉一次。
import * as React from 'react';

import { actions, diy } from './store';
import type { WorkItemPriority } from '@diy-agent/protocol';
import type { WorkItemBoardView } from '@diy-agent/chat-transport-rpc';
import { useLedgerChange } from './useLedgerChange';

export function useWorkItemBoard(chatId: string): {
    board: WorkItemBoardView | null;
    error: string | null;
    reload: () => void;
    /** Work 级验收（done WorkItem 全 closed + Work 归档） */
    acceptWork: () => Promise<boolean>;
    /** Work 级打回（done WorkItem 回 open；原因写 journal） */
    rejectWork: (reason?: string) => Promise<boolean>;
    /** 人自己关闭 / 重开一条（`closed = false` 重开） */
    setClosed: (workItemId: string, closed: boolean) => void;
    /** 删掉一条 WorkItem（真删） */
    removeWorkItem: (workItemId: string) => Promise<boolean>;
    /** 现场改 WorkItem 正文（只动 workitem 一格） */
    saveWorkItem: (workItemId: string, workitem: string) => Promise<boolean>;
    /** 设 / 清一条 WorkItem 的优先级（`null` = 清除 / 未设） */
    setPriority: (workItemId: string, priority: WorkItemPriority | null) => Promise<boolean>;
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
        // Work 级验收 / 打回会改 Work 行（关闭 / 归档）—— 除了重拉本账本，还要重拉 works 投影，
        // 否则侧栏 / 导航的 Work 状态要等 30s 轮询或刷新页面才变。
        acceptWork: React.useCallback(
            () =>
                run(() => diy.works.accept(chatId)).then((ok) => {
                    if (ok) void actions.refresh();
                    return ok;
                }),
            [chatId, run],
        ),
        rejectWork: React.useCallback(
            (reason?: string) =>
                run(() => diy.works.reject(chatId, reason)).then((ok) => {
                    if (ok) void actions.refresh();
                    return ok;
                }),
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
        setPriority: React.useCallback(
            (workItemId, priority) => run(() => diy.workItems.setPriority(chatId, workItemId, priority)),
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
