// workView.ts —— 项目页「中间对话区 ↔ 左栏工作列表」共享的小状态（2026-12-28 u64）。
//
// 左栏工作列表（待我处理 + Works 卡片）搬到项目页左栏 viewset（`ProjectWorksView`）后，
// 它与中间对话区（`ChatBody`）不再是同一棵组件树 —— 但两边要联动：
//   · 左栏点带 worker 的条目 → 中间区切到那个 worker 的会话；
//   · 左栏点 dir bot 头像入口 → 中间区回到 dir bot 会话；
//   · 左栏点「待答」→ 中间区切回 dir bot 会话并跳 AskCard。
// 用一个模块级小 store（useSyncExternalStore）传话，不引全局状态库。
import * as React from 'react';

export type WorkerLease = {
    id: string;
    workId?: string;
    workitemId?: string;
    workerBotId?: string;
    sessionId?: string;
    fencingToken?: number;
    status?: string;
    createdAt?: number;
    heartbeatAt?: number;
    expiresAt?: number;
    endedAt?: number | null;
};

/** 中间对话区要展示的 worker 会话（点左栏 WorkItem / 蜂窝绿格得到） */
export type WorkerTarget = {
    sessionId: string;
    lease: WorkerLease;
    workId: string;
    workTitle: string;
    workitemLabel: string;
};

export interface WorkViewState {
    worker: WorkerTarget | null;
    /** 待跳转的提问 id（左栏点了「待答」→ ChatBody 切回 dir bot 会话后跳 AskCard） */
    jumpAskId: string | null;
}

let state: WorkViewState = { worker: null, jumpAskId: null };
const listeners = new Set<() => void>();

function emit(): void {
    for (const listener of listeners) listener();
}

export function subscribeWorkView(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getWorkView(): WorkViewState {
    return state;
}

export function useWorkView(): WorkViewState {
    return React.useSyncExternalStore(subscribeWorkView, getWorkView, getWorkView);
}

export function setWorkerView(worker: WorkerTarget | null): void {
    state = { ...state, worker };
    emit();
}

export function requestJumpAsk(askId: string): void {
    state = { worker: null, jumpAskId: askId };
    emit();
}

export function clearJumpAsk(): void {
    if (state.jumpAskId === null) return;
    state = { ...state, jumpAskId: null };
    emit();
}
