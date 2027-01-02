// hooks.ts —— agent-ui 的公开 hooks：useAgent / useAgentState / useAgentAction。
//
// 全部只读 AgentContext（AgentProvider 提供）；不直接碰 client（除 state.patch 走 client.post）。

import { useEffect } from 'react';

import type {
    AgentAskAnswer,
    AgentAskRequest,
    AgentContextState,
    AgentItem,
    AgentModelOption,
    AgentModelState,
    AgentSkillInfo,
    AgentStepInfo,
} from '@diy-agent/agent-protocol';

import { stepsOf, type ContextUsage, type LiveProgress, type LiveTurn } from './reducer';
import { useAgentContext, type AgentAction } from './provider';

export interface UseAgentResult {
    items: readonly AgentItem[];
    running: boolean;
    state?: Record<string, unknown>;
    /** 流式中的文本（text.delta 累积；落定后消失） */
    streaming?: string;
    /** 还在等回答的提问（ask.answer 后消失） */
    asks: readonly AgentAskRequest[];
    /** 执行步骤明细（type === 'step' 的条目，按 step 升序）—— 执行视图用 */
    steps: readonly AgentStepInfo[];
    /** 上下文占用（context.usage 事件；压缩面板用） */
    contextUsage?: ContextUsage;
    /** 当前模型配置（modelKey / reasoningEffort / options） */
    model?: AgentModelState;
    /** 可选模型目录（model.options 的简写；没有 = 空数组） */
    models: readonly AgentModelOption[];
    /** 可用技能清单（快照 skills；没有 = 空数组） */
    skills: readonly AgentSkillInfo[];
    /** 结构化上下文（vars / mounts；宿主配置 provider 才有） */
    context?: AgentContextState;
    /** 轮内进展（progress 事件；运行中才在） */
    progress?: LiveProgress;
    /** 轮内实时用量（turn.usage 事件；运行中才在） */
    liveTurn?: LiveTurn;
    send(text: string): Promise<void>;
    stop(): Promise<void>;
    answerAsk(askId: string, answer: AgentAskAnswer): Promise<void>;
    /** 压缩上下文（可传保留轮数 / 摘要 / 清零） */
    compact(options?: { keepTurns?: number; strategy?: 'recall' | 'summary' | 'reset' }): Promise<void>;
    /** 切换模型 / 推理强度 */
    setModel(patch: { modelKey?: string; reasoningEffort?: string }): Promise<void>;
}

export function useAgent(): UseAgentResult {
    const { conversation, send, stop, answerAsk, compact, setModel } = useAgentContext();
    return {
        items: conversation.items,
        running: conversation.running,
        ...(conversation.state === undefined ? {} : { state: conversation.state }),
        ...(conversation.streaming === undefined ? {} : { streaming: conversation.streaming }),
        asks: conversation.asks,
        steps: stepsOf(conversation.items),
        ...(conversation.contextUsage === undefined ? {} : { contextUsage: conversation.contextUsage }),
        ...(conversation.model === undefined ? {} : { model: conversation.model }),
        models: conversation.model?.options ?? [],
        skills: conversation.skills ?? [],
        ...(conversation.context === undefined ? {} : { context: conversation.context }),
        ...(conversation.progress === undefined ? {} : { progress: conversation.progress }),
        ...(conversation.liveTurn === undefined ? {} : { liveTurn: conversation.liveTurn }),
        send,
        stop,
        answerAsk,
        compact,
        setModel,
    };
}

/** 与模型共享的状态：`[state, patch]`（patch 走 `state.patch` 命令） */
export function useAgentState<T extends Record<string, unknown> = Record<string, unknown>>(): readonly [
    T | undefined,
    (patch: Partial<T>) => Promise<void>,
] {
    const { conversation, client, threadId } = useAgentContext();
    const patch = async (value: Partial<T>): Promise<void> => {
        await client.post(
            { threadId, command: { type: 'state.patch', patch: value as Record<string, unknown> } },
            () => {},
        );
    };
    return [conversation.state as T | undefined, patch] as const;
}

/**
 * 登记一个前端工具：模型调用它 → 在浏览器执行 `handler`（结果回模型由后续阶段接上；
 * 阶段 3 先把 API 与登记表钉住，`actions` 表在 Provider 的 context 里）。
 */
export function useAgentAction(action: AgentAction): void {
    const { actions } = useAgentContext();
    useEffect(() => {
        actions.set(action.name, action);
        return () => {
            actions.delete(action.name);
        };
    }, [actions, action]);
}
