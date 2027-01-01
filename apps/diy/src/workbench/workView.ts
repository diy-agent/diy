// workView.ts —— 项目页左栏「工作」列表与中间对话区共享的小状态（2026-12-28 u64）。
//
// 左栏工作列表（Works 卡片）搬到项目页左栏 viewset（`ProjectWorksView`）后，
// 它与中间对话区（`ChatBody`）不再是同一棵组件树 —— 但两边要联动：
//   · 左栏点「待答」→ 中间区切回 dir bot 会话并跳 AskCard；
//   · 左栏点带 worker 的条目 / 侧栏蜂窝绿格 → 导航到 `/chat/<sessionId>`
//     （worker 会话有独立地址：可分享 / 刷新 / 后退回来，不再只是内存 overlay）。
// 用一个模块级小 store（useSyncExternalStore）传话，不引全局状态库。
import * as React from 'react';

import { openLinkedChat } from '@diy-agent/entity-chat';

/**
 * 执行者（2026-12-30 执行者建模 v3：executor = worker_bot_id ?? owner_bot_id）。
 * 没有生命周期状态机 —— 谁负责看 botId/kind，在不在跑看会话 activity，交付看 review_state。
 */
export type WorkerLease = {
    workId?: string;
    botId?: string;
    workerBotId?: string | null;
    sessionId?: string | null;
    fencingToken?: number;
    kind?: 'worker' | 'owner';
    reviewState?: string;
};

export type BotFocusTarget = { kind: 'project' | 'worker'; id: string };
export type BotFocusRequest = BotFocusTarget & { seq: number };
/** 状态箱点标题：定位到具体 Work 卡片（切项目页后滚动 + 高亮） */
export type WorkFocusRequest = { workId: string; seq: number };

/**
 * 占位聊天窗（#312 u2）：没配置 worker（无执行者会话）的 Work，点击后不导航到 worker 会话，
 * 而是在中间对话区显示一个**禁用的占位聊天窗**告诉用户发生了什么（等执行者关系理顺后再弄）。
 */
export type WorkPlaceholderChat = {
    workId: string;
    /** 属于哪个项目房（只有当前选中的是它时才显示占位窗） */
    projectId: string;
    workTitle: string;
    number?: number;
    /** 为什么禁用（一句话告诉用户） */
    reason: string;
};

export interface WorkViewState {
    /** 待跳转的提问 id（左栏点了「待答」→ ChatBody 切回 dir bot 会话后跳 AskCard） */
    jumpAskId: string | null;
    /** 导航栏点了 bot / subbot：左栏「工作」视图滚到对应卡片并聚焦（2026-12-31 Work #311） */
    botFocus: BotFocusRequest | null;
    /** 状态箱点条目标题：滚到对应 Work 卡片并高亮（Work #347 u4） */
    workFocus: WorkFocusRequest | null;
    /** 禁用的占位聊天窗（#312 u2；null = 正常显示当前会话） */
    placeholderChat: WorkPlaceholderChat | null;
}

let state: WorkViewState = { jumpAskId: null, botFocus: null, workFocus: null, placeholderChat: null };
let botFocusSeq = 0;
let workFocusSeq = 0;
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
    state = { ...state, jumpAskId: askId };
    emit();
}

/** 请求定位并聚焦到某个 bot / subbot 卡片（kind=project = dir bot；worker = worker 会话） */
export function requestBotFocus(target: BotFocusTarget): BotFocusRequest {
    botFocusSeq += 1;
    const request: BotFocusRequest = { ...target, seq: botFocusSeq };
    state = { ...state, botFocus: request };
    emit();
    return request;
}

/** 请求定位并高亮某个 Work 卡片（状态箱点标题用；先发请求再导航，页面切换后由左栏接） */
export function requestWorkFocus(workId: string): WorkFocusRequest {
    workFocusSeq += 1;
    const request: WorkFocusRequest = { workId, seq: workFocusSeq };
    state = { ...state, workFocus: request };
    emit();
    return request;
}

/** 定位完成后清掉待处理请求（seq 对不上 = 已被新请求取代，不动） */
export function clearWorkFocus(seq?: number): void {
    if (state.workFocus === null) return;
    if (seq !== undefined && state.workFocus.seq !== seq) return;
    state = { ...state, workFocus: null };
    emit();
}

/** 定位完成后清掉待处理请求（seq 对不上 = 已被新请求取代，不动） */
export function clearBotFocus(seq?: number): void {
    if (state.botFocus === null) return;
    if (seq !== undefined && state.botFocus.seq !== seq) return;
    state = { ...state, botFocus: null };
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
            if (lease === undefined || typeof lease.sessionId !== 'string' || lease.sessionId === '') return;
            void openLinkedChat(lease.sessionId);
        };
        // 导航栏点 bot / subbot：先记下聚焦请求（页面切过去后由工作视图滚到卡片并聚焦）
        const onFocus = (event: Event): void => {
            const detail = (event as CustomEvent).detail as BotFocusTarget | undefined;
            if (detail === undefined) return;
            if (detail.kind !== 'project' && detail.kind !== 'worker') return;
            if (typeof detail.id !== 'string' || detail.id === '') return;
            requestBotFocus({ kind: detail.kind, id: detail.id });
        };
        window.addEventListener('diy:open-worker', onOpen);
        window.addEventListener('diy:focus-bot', onFocus);
        return () => {
            window.removeEventListener('diy:open-worker', onOpen);
            window.removeEventListener('diy:focus-bot', onFocus);
        };
    }, []);
}

export function clearJumpAsk(): void {
    if (state.jumpAskId === null) return;
    state = { ...state, jumpAskId: null };
    emit();
}

/** 打开占位聊天窗（没执行者的 Work 点击后调用） */
export function openWorkPlaceholder(info: WorkPlaceholderChat): void {
    state = { ...state, placeholderChat: info };
    emit();
}

/** 关掉占位聊天窗（切到 dir bot / worker 会话 / 其他房间时调用） */
export function clearWorkPlaceholder(): void {
    if (state.placeholderChat === null) return;
    state = { ...state, placeholderChat: null };
    emit();
}
