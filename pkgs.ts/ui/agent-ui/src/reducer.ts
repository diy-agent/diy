// reducer.ts —— 会话状态的无框架归约（纯函数，便于单测；Provider 用它消费 AgentEvent）。
//
// 状态只装「通用」的东西：items（时间线）/ running / state（共享状态）/ streaming（未落定的文本）。
// 域字段（任务、需求、产物…）在 item.data 里，归约不解释。

import type { AgentEvent, AgentItem, AgentSnapshot } from '@diy-agent/agent-protocol';

export interface ConversationState {
    threadId: string;
    items: readonly AgentItem[];
    running: boolean;
    state?: Record<string, unknown>;
    /** 流式中的文本（text.delta 累积；run.finished / item(bot) 落定后清掉） */
    streaming?: string;
}

export function emptyConversation(threadId: string): ConversationState {
    return { threadId, items: [], running: false };
}

export function fromSnapshot(snapshot: AgentSnapshot): ConversationState {
    return {
        threadId: snapshot.threadId,
        items: [...snapshot.items],
        running: snapshot.running === true,
        ...(snapshot.state === undefined ? {} : { state: snapshot.state }),
    };
}

/** 一条事件 → 新状态（未知事件原样返回：向前兼容） */
export function applyAgentEvent(state: ConversationState, event: AgentEvent): ConversationState {
    switch (event.type) {
        case 'item': {
            const index = state.items.findIndex((item) => item.id === event.item.id);
            const items =
                index >= 0
                    ? state.items.map((item, i) => (i === index ? event.item : item))
                    : [...state.items, event.item];
            return { ...state, items };
        }
        case 'run.started':
            return { ...state, running: true, streaming: '' };
        case 'text.delta':
            return { ...state, streaming: `${state.streaming ?? ''}${event.delta}` };
        case 'run.finished':
        case 'run.failed': {
            const { streaming: _streaming, ...rest } = state;
            return { ...rest, running: false };
        }
        case 'state':
            return { ...state, state: event.state };
        default:
            return state;
    }
}
