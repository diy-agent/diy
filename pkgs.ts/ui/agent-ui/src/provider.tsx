// provider.tsx —— AgentProvider：把 AgentClient + threadId 接进 React（订阅快照 / watch / 事件）。
//
// 只认通用 wire（agent-protocol）与 AgentClient 接口：不认识 diy2 域，也不认识传输（HTTP / rpc / mock）。

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { AgentClient } from '@diy-agent/agent-client';
import type { AgentAskAnswer, AgentAttachmentRef, AgentEvent, AgentSnapshot } from '@diy-agent/agent-protocol';

import {
    applyAgentEvent,
    applyLocalAskAnswer,
    emptyConversation,
    fromSnapshot,
    type ConversationState,
} from './reducer';

/** 前端工具（useAgentAction）：模型调用 → 在浏览器执行宿主代码 */
export interface AgentAction {
    name: string;
    description?: string;
    /** 参数的 JSON Schema（或任意描述；后续上报给服务端时用） */
    parameters?: unknown;
    handler: (input: unknown) => unknown | Promise<unknown>;
    /** 可选：把这次调用渲染成 UI（槽位可复用） */
    render?: unknown;
}

export interface AgentContextValue {
    client: AgentClient;
    threadId: string;
    agentId?: string;
    conversation: ConversationState;
    /** 前端工具表（useAgentAction 登记） */
    actions: Map<string, AgentAction>;
    /** 说一句话（user.message）；可选带附件 refs（空正文 + 有附件也合法） */
    send(text: string, attachments?: readonly AgentAttachmentRef[]): Promise<void>;
    /** 取消当前轮（client.cancel 缺省 = post run.cancel） */
    stop(): Promise<void>;
    /** 回答一条挂起的提问（post ask.answer；本地立即标成已回答） */
    answerAsk(askId: string, answer: AgentAskAnswer): Promise<void>;
    /** 压缩上下文（post compact 命令；完成后拉快照替换旧 items） */
    compact(options?: { keepTurns?: number; summarize?: boolean; reset?: boolean }): Promise<void>;
    /** 切换模型 / 推理强度（post model.set 命令；事件走 applyAgentEvent） */
    setModel(patch: { modelKey?: string; reasoningEffort?: string }): Promise<void>;
}

const AgentContext = createContext<AgentContextValue | null>(null);

export function useAgentContext(): AgentContextValue {
    const value = useContext(AgentContext);
    if (value === null) throw new Error('useAgent* 必须在 <AgentProvider> 内使用');
    return value;
}

export interface AgentProviderProps {
    client: AgentClient;
    threadId: string;
    agentId?: string;
    /** 初始快照（SSR / 静态渲染 / 测试）；不传 = 挂载后拉 snapshot */
    initialSnapshot?: AgentSnapshot;
    children: ReactNode;
}

export function AgentProvider(props: AgentProviderProps): ReactNode {
    const { client, threadId, agentId, initialSnapshot } = props;
    const [conversation, setConversation] = useState<ConversationState>(() =>
        initialSnapshot === undefined ? emptyConversation(threadId) : fromSnapshot(initialSnapshot),
    );
    // useState 的惰性初始化器：只建一次、恒稳定，且不在渲染期读写 ref（React Compiler 规则）
    const [actions] = useState(() => new Map<string, AgentAction>());

    // threadId 变了（或首屏）：拉一次快照
    useEffect(() => {
        if (initialSnapshot !== undefined) return;
        let cancelled = false;
        void client
            .snapshot(threadId)
            .then((snapshot) => {
                if (cancelled) return;
                const next = fromSnapshot(snapshot);
                setConversation((prev) => {
                    // 快照可能比 watch 补发的事件晚到（StrictMode 重挂 / 网络慢）：已有状态更新时
                    // 不要用旧快照盖回去（seq 更小 = 旧）。
                    if (prev.seq > next.seq) return prev;
                    if (prev.seq === next.seq && prev.items.length > next.items.length) return prev;
                    return next;
                });
            })
            .catch(() => {
                // 拉不到快照：保留空态（界面仍可发消息）
            });
        return () => {
            cancelled = true;
        };
    }, [client, threadId, initialSnapshot]);

    // 常驻订阅（传输支持 watch 才有）
    useEffect(() => {
        const watch = client.watch;
        if (watch === undefined) return;
        return watch.call(client, threadId, (event: AgentEvent) => {
            setConversation((prev) => applyAgentEvent(prev, event));
        });
    }, [client, threadId]);

    const value = useMemo<AgentContextValue>(
        () => ({
            client,
            threadId,
            ...(agentId === undefined ? {} : { agentId }),
            conversation,
            actions,
            async send(text: string, attachments?: readonly AgentAttachmentRef[]): Promise<void> {
                const trimmed = text.trim();
                if (trimmed === '' && (attachments === undefined || attachments.length === 0)) return;
                await client.post(
                    {
                        threadId,
                        ...(agentId === undefined ? {} : { agentId }),
                        command: {
                            type: 'user.message',
                            text: trimmed,
                            ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
                        },
                    },
                    (event) => setConversation((prev) => applyAgentEvent(prev, event)),
                );
            },
            async stop(): Promise<void> {
                if (client.cancel !== undefined) {
                    await client.cancel(threadId);
                    return;
                }
                await client.post({ threadId, command: { type: 'run.cancel' } }, () => {});
            },
            async answerAsk(askId: string, answer: AgentAskAnswer): Promise<void> {
                await client.post(
                    {
                        threadId,
                        ...(agentId === undefined ? {} : { agentId }),
                        command: { type: 'ask.answer', askId, answer },
                    },
                    (event) => setConversation((prev) => applyAgentEvent(prev, event)),
                );
                setConversation((prev) => applyLocalAskAnswer(prev, askId, answer));
            },
            async compact(options?: { keepTurns?: number; summarize?: boolean; reset?: boolean }): Promise<void> {
                const keepTurns = options?.keepTurns;
                await client.post(
                    {
                        threadId,
                        ...(agentId === undefined ? {} : { agentId }),
                        command: {
                            type: 'compact',
                            ...(keepTurns === undefined ? {} : { keepTurns }),
                            ...(options?.summarize === undefined ? {} : { summarize: options.summarize }),
                            ...(options?.reset === undefined ? {} : { reset: options.reset }),
                        },
                    },
                    (event) => setConversation((prev) => applyAgentEvent(prev, event)),
                );
                const snapshot = await client.snapshot(threadId);
                setConversation((prev) => {
                    const next = fromSnapshot(snapshot);
                    return prev.contextUsage === undefined
                        ? next
                        : { ...next, contextUsage: prev.contextUsage };
                });
            },
            async setModel(patch: { modelKey?: string; reasoningEffort?: string }): Promise<void> {
                await client.post(
                    {
                        threadId,
                        ...(agentId === undefined ? {} : { agentId }),
                        command: {
                            type: 'model.set',
                            ...(patch.modelKey === undefined ? {} : { modelKey: patch.modelKey }),
                            ...(patch.reasoningEffort === undefined ? {} : { reasoningEffort: patch.reasoningEffort }),
                        },
                    },
                    (event) => setConversation((prev) => applyAgentEvent(prev, event)),
                );
            },
        }),
        [client, threadId, agentId, conversation, actions],
    );

    return <AgentContext.Provider value={value}>{props.children}</AgentContext.Provider>;
}
