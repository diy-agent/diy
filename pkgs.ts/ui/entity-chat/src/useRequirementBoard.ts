// useRequirementBoard —— 账本页（批次中心）的数据源与写入。
//
// 2026-12-16 批次为中心：写入一律走新 `batches.*` 域（u22）——
//   · 验收是人点的动作：`batches.accept`（需求全部由 bot 标 `done` 之后才通过）；
//   · 取消批：`batches.close`（未关闭的批都能取消，成员留在批上）；恢复：`batches.restore`；
//   · 意见：`batches.annotate` / `batches.resolveNote`（只挂批次）。
//
// 为什么轮询而不是订阅事件：账本只有 agent 写，改图频率是「分钟级」，
// 不值得为它新开一种事件类型。写完之后**立刻重拉一次**而不是本地猜状态 ——
// 校验（能不能验收 / 批注收没收）由服务端说了算。
import * as React from 'react';

import { diy2 } from './store';
import type { RequirementBoardView } from '@diy-agent/chat-transport-rpc';

const POLL_MS = 5000;

/** 改批入参（与 `batches.upsert` 同形；不给 `batch` = 开新的一批） */
export interface BatchSaveInput {
    batch?: string;
    title?: string;
    requirements?: string[];
    plan?: string;
    todos?: Array<{ id?: string; text: string; done?: boolean; note?: string }>;
    memo?: string;
    accept?: string;
    invariant?: string;
    git?: { worktree?: string; branch?: string; pr?: string };
}

export function useRequirementBoard(chatId: string): {
    board: RequirementBoardView | null;
    error: string | null;
    /** 人自己关闭 / 重开一条（`closed = false` 重开）—— 关闭权在人 */
    setClosed: (requirement: string, closed: boolean) => void;
    /** 人验收整批：需求全部 done → 全部 closed + 批 closed（有未收批注会挡） */
    acceptBatch: (batchId: string) => Promise<boolean>;
    /** 取消这批（prep / active 都能取消；成员不动） */
    closeBatch: (batchId: string) => Promise<boolean>;
    /** 恢复取消的批（closed → prep；成员原样还在） */
    restoreBatch: (batchId: string) => Promise<boolean>;
    /** 写一条批注（对整批）；没收掉会挡住验收 */
    annotate: (batchId: string, text: string) => Promise<boolean>;
    /** 收掉一条批注（复查通过：`check → done`） */
    resolveNote: (batchId: string, noteId: string) => Promise<boolean>;
    /** 删掉一条批注（作废：写错了 / 不需要了）—— 删掉后不再挡验收 */
    removeNote: (batchId: string, noteId: string) => Promise<boolean>;
    /** 改批（git 现场等） */
    saveBatch: (input: BatchSaveInput) => Promise<boolean>;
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
        let alive = true;
        const tick = (): void => {
            void diy2.requirements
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

    return {
        board,
        error,
        setClosed,
        acceptBatch,
        closeBatch,
        restoreBatch,
        annotate,
        resolveNote,
        removeNote,
        saveBatch,
        saveRequirement,
    };
}
