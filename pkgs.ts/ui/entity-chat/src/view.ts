// view.ts —— 会话区看**哪一面**：对话（Chat）还是执行（Trace）。
//
// 用户 2026-12-09：
//   「可以做成 dsh 类似的 Chat/Trajectory 2 个 view，我们可以叫 **trace**，
//     然后用技术监控的形式表现会话，更贴近实际运行机制」
//
// 为什么要单独一个 store（不塞进 `surface.ts`）：那是**渲染面**（shadcn / astryx，
// 同一个内容的两种画法），这是**内容视图**（对话 / 执行，看的是不同的东西）。
// 两者正交：`surface = shadcn` + `view = trace` 是合法组合，混在一个字段里就必须
// 枚举成 4 个值，加一个渲染面就翻倍。
//
// 存储策略与 `surface.ts` 完全一致（模块级 + localStorage + useSyncExternalStore）——
// 宿主（工作台的区域标题栏）和对话区是两个组件，状态必须落在两者之上。

import * as React from 'react';

/** 会话区的两种看法 */
export const CONVERSATION_VIEWS = [
    {
        id: 'chat',
        label: '对话',
        title: '按人话看：谁说了什么（缺省）',
    },
    {
        id: 'trace',
        label: '执行',
        title: '按运行机制看：每一轮发了什么、跑了什么、花了多少',
    },
] as const;

export type ConversationViewId = (typeof CONVERSATION_VIEWS)[number]['id'];

const KEY = 'entity-chat:conversation-view';
const DEFAULT_VIEW: ConversationViewId = 'chat';

function load(): ConversationViewId {
    try {
        const saved = localStorage.getItem(KEY);
        if (saved !== null && CONVERSATION_VIEWS.some((view) => view.id === saved)) {
            return saved as ConversationViewId;
        }
    } catch {
        /* 存储不可用：用缺省 */
    }
    return DEFAULT_VIEW;
}

let current: ConversationViewId = load();
const listeners = new Set<() => void>();

export function getConversationView(): ConversationViewId {
    return current;
}

export function setConversationView(id: ConversationViewId): void {
    if (id === current) return;
    if (!CONVERSATION_VIEWS.some((view) => view.id === id)) return;
    current = id;
    try {
        localStorage.setItem(KEY, id);
    } catch {
        /* 存储不可用：本次运行仍然生效 */
    }
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function useConversationView(): [ConversationViewId, (id: ConversationViewId) => void] {
    const id = React.useSyncExternalStore(subscribe, getConversationView, getConversationView);
    return [id, setConversationView];
}
