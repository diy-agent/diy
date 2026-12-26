// useRequirementBoard —— 账本页（批次中心）的数据源与写入。
//
// 2026-12-16 批次为中心：写入一律走新 `batches.*` 域（u22）——
//   · 验收是人点的动作：`batches.accept`（需求全部由 bot 标 `done` 之后才通过）；
//   · 取消批：`batches.close`（未关闭的批都能取消，成员留在批上）；恢复：`batches.restore`；
//   · 修改要求：`batches.annotate` / `batches.resolveNote`（只挂批次）。
//
// 2026-12-20（u39）：改为**订阅房间事件** `ledger.changed`（服务端在 store 写钩子上广播），
// 不再 5 秒轮询。写完仍立刻重拉一次而不是本地猜状态 —— 校验（能不能验收 / 修改要求收没收）由服务端说了算；
// 收到事件 / 重连 ready 也再拉一次。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementBoardView } from '@diy-agent/chat-transport-rpc';
import { useLedgerChange } from './useLedgerChange';

/** 改批入参（与 `batches.upsert` 同形；不给 `batch` = 开新的一批） */
export interface BatchSaveInput {
    batch?: string;
    title?: string;
    requirements?: string[];
    plan?: string;
    todos?: Array<{ id?: string; text: string; done?: boolean; note?: string }>;
    git?: Array<{ worktree?: string; branch?: string; pr?: string }>;
}

export function useRequirementBoard(chatId: string): {
    board: RequirementBoardView | null;
    error: string | null;
    /** 推进当前阶段（批 24） */
    advanceBatch: (batchId: string) => Promise<boolean>;
    /** 跳过当前阶段（这步不做） */
    skipBatch: (batchId: string) => Promise<boolean>;
    /** 待评估 → 选一个阶段 */
    assessBatch: (batchId: string, to: string) => Promise<boolean>;
    /** 全部待评估批一键重设（to 缺省 = 第一步） */
    assessAllBatches: (to?: string) => Promise<boolean>;
    /** 人自己关闭 / 重开一条（`closed = false` 重开）—— 关闭权在人 */
    setClosed: (requirement: string, closed: boolean) => void;
    /** 人验收整批：需求全部 done → 全部 closed + 批 closed（有未收修改要求会挡） */
    acceptBatch: (batchId: string) => Promise<boolean>;
    /** 打回整批（批 22 / u68）：flow 打回到 `to` 步骤（级联清勾 + 留打回记录） */
    rejectBatch: (batchId: string, to: string, reason?: string) => Promise<boolean>;
    /** 取消这批（prep / active 都能取消；成员不动） */
    closeBatch: (batchId: string) => Promise<boolean>;
    /** 恢复取消的批（closed → prep；成员原样还在） */
    restoreBatch: (batchId: string) => Promise<boolean>;
    /** 写一条修改要求（对整批）；没收掉会挡住验收 */
    annotate: (batchId: string, text: string) => Promise<boolean>;
    /** 收掉一条修改要求（复查通过：`check → done`） */
    resolveNote: (batchId: string, noteId: string) => Promise<boolean>;
    /** 删掉一条修改要求（作废：写错了 / 不需要了）—— 删掉后不再挡验收 */
    removeNote: (batchId: string, noteId: string) => Promise<boolean>;
    /** 改批（git 现场等） */
    saveBatch: (input: BatchSaveInput) => Promise<boolean>;
    /** 删掉一条需求（真删，并从所在批移走） */
    removeRequirement: (requirementId: string) => Promise<boolean>;
    /** 现场改需求正文（只动 requirement 一格；人在需求行内编辑） */
    saveRequirement: (requirementId: string, requirement: string) => Promise<boolean>;
} {
    const [board, setBoard] = React.useState<RequirementBoardView | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    const load = React.useCallback(() => {
        void diy2.requirements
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
    // 2026-12-20（u39）：账本变更走房间事件订阅 —— 收到 ledger.changed / 重连 ready 就重拉
    useLedgerChange(chatId, load);

    const setClosed = React.useCallback(
        (requirement: string, closed: boolean): void => {
            void diy2.requirements
                .close(chatId, requirement, closed)
                .then(load)
                .catch((cause: unknown) => {
                    setError(cause instanceof Error ? cause.message : String(cause));
                });
        },
        [chatId, load],
    );

    const acceptBatch = React.useCallback(
        async (batchId: string): Promise<boolean> => {
            try {
                await diy2.batches.accept(chatId, batchId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const rejectBatch = React.useCallback(
        async (batchId: string, to: string, reason?: string): Promise<boolean> => {
            try {
                await diy2.batches.reject(chatId, batchId, to, reason);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const advanceBatch = React.useCallback(
        async (batchId: string): Promise<boolean> => {
            try {
                await diy2.batches.advance(chatId, batchId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const skipBatch = React.useCallback(
        async (batchId: string): Promise<boolean> => {
            try {
                await diy2.batches.skip(chatId, batchId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const assessBatch = React.useCallback(
        async (batchId: string, to: string): Promise<boolean> => {
            try {
                await diy2.batches.assess(chatId, batchId, to);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const assessAllBatches = React.useCallback(
        async (to?: string): Promise<boolean> => {
            try {
                await diy2.batches.assessAll(chatId, to);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const closeBatch = React.useCallback(
        async (batchId: string): Promise<boolean> => {
            try {
                await diy2.batches.close(chatId, batchId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const restoreBatch = React.useCallback(
        async (batchId: string): Promise<boolean> => {
            try {
                await diy2.batches.restore(chatId, batchId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const saveBatch = React.useCallback(
        async (input: BatchSaveInput): Promise<boolean> => {
            try {
                await diy2.batches.upsert(chatId, input);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const annotate = React.useCallback(
        async (batchId: string, text: string): Promise<boolean> => {
            try {
                await diy2.batches.annotate(chatId, batchId, text);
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
        async (batchId: string, noteId: string): Promise<boolean> => {
            try {
                await diy2.batches.resolveNote(chatId, batchId, noteId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const removeNote = React.useCallback(
        async (batchId: string, noteId: string): Promise<boolean> => {
            try {
                await diy2.batches.removeNote(chatId, batchId, noteId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const saveRequirement = React.useCallback(
        async (requirementId: string, requirement: string): Promise<boolean> => {
            try {
                await diy2.requirements.setRequirement(chatId, requirementId, requirement);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    const removeRequirement = React.useCallback(
        async (requirementId: string): Promise<boolean> => {
            try {
                await diy2.requirements.remove(chatId, requirementId);
                load();
                return true;
            } catch (cause: unknown) {
                setError(cause instanceof Error ? cause.message : String(cause));
                return false;
            }
        },
        [chatId, load],
    );

    return {
        board,
        error,
        advanceBatch,
        skipBatch,
        assessBatch,
        assessAllBatches,
        setClosed,
        acceptBatch,
        rejectBatch,
        closeBatch,
        restoreBatch,
        annotate,
        resolveNote,
        removeNote,
        saveBatch,
        saveRequirement,
        removeRequirement,
    };
}
