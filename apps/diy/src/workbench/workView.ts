// workView.ts —— 项目页左栏「工作」列表与中间对话区共享的小状态（2026-12-28 u64）。
//
// 左栏工作列表（待我处理 + Works 卡片）搬到项目页左栏 viewset（`ProjectWorksView`）后，
// 它与中间对话区（`ChatBody`）不再是同一棵组件树 —— 但两边要联动：
//   · 左栏点「待答」→ 中间区切回 dir bot 会话并跳 AskCard；
//   · 左栏点带 worker 的条目 / 侧栏蜂窝绿格 → 导航到 `/chat/<sessionId>`
//     （worker 会话有独立地址：可分享 / 刷新 / 后退回来，不再只是内存 overlay）。
// 用一个模块级小 store（useSyncExternalStore）传话，不引全局状态库。
import * as React from 'react';

import { openLinkedChat } from '@diy-agent/entity-chat';

export type WorkerLease = {
    id: string;
    workId?: string;
    /** null = 整 Work 租约（u78） */
    workitemId?: string | null;
    workerBotId?: string;
    sessionId?: string;
    fencingToken?: number;
    status?: string;
    createdAt?: number;
    heartbeatAt?: number;
    expiresAt?: number;
    endedAt?: number | null;
};

export interface WorkViewState {
    /** 待跳转的提问 id（左栏点了「待答」→ ChatBody 切回 dir bot 会话后跳 AskCard） */
    jumpAskId: string | null;
}

let state: WorkViewState = { jumpAskId: null };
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

export function requestJumpAsk(askId: string): void {
    state = { jumpAskId: askId };
    emit();
}

/**
 * 「点侧栏蜂窝绿格 → 打开 worker 会话」的**全页面**入口（挂在 App 根上一次）。
 *
 * 以前这个活是项目页左栏 `BotSideColumn` 的 effect 接的 —— 只有在项目页挂载时才听得到，
 * 在别的页点绿格就石沉大海（用户报的「点了没反应」）。现在改到壳这一层，
 * 统一走 `openLinkedChat(sessionId)` → 导航到 `/chat/<sessionId>`：
 * worker 会话有自己的地址（可分享 / 刷新 / 后退回来），不再只是内存里的 overlay。
 */
export function useGlobalOpenWorker(): void {
    React.useEffect(() => {
        const onOpen = (event: Event): void => {
            const lease = (event as CustomEvent).detail as WorkerLease | undefined;
            if (lease === undefined || lease.sessionId === undefined || lease.sessionId === '') return;
            void openLinkedChat(lease.sessionId);
        };
        window.addEventListener('diy:open-worker', onOpen);
        return () => window.removeEventListener('diy:open-worker', onOpen);
    }, []);
}

export function clearJumpAsk(): void {
    if (state.jumpAskId === null) return;
    state = { ...state, jumpAskId: null };
    emit();
}
