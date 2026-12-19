// agent-surface.tsx —— diy2 聊天面挂到「共用组件」的新路径（批 18 / u56 阶段 1c）。
//
// 链路：diy2 会话状态 --agent-source--> AgentItem/AgentSnapshot/AgentEvent --AgentProvider-->
//       agent-ui-shadcn 的 AgentChatWorkspace（+ diy2 域槽位 diy2ChatSlots）。
//
// 这是**新增的可选导出**：现有 `surfaces/shadcn/Surface.tsx` 的默认聊天面不动（阶段 1d 再切默认）。
// 域渲染件通过 slots 注入，api 包（agent-ui / agent-ui-shadcn）不 import 任何 diy2 域包。

import * as React from 'react';
import type { ReactNode } from 'react';

import type { AgentClient } from '@diy-agent/agent-client';
import { createHttpClient } from '@diy-agent/agent-client';
import { AgentProvider, type AgentMentionCandidate } from '@diy-agent/agent-ui';
import {
    AgentChatWorkspace,
    type AgentChatWorkspacePanel,
    type AgentChatWorkspaceView,
    type AgentChatShadcnProps,
} from '@diy-agent/agent-ui-shadcn';

import { createDiy2AgentClient, type Diy2AgentDeps } from './agent-source';
import { setComposerMentions } from './composerMentions';
import { useMentionCandidates } from './mentions';
import { ChatStatusBar } from './components/ChatStatusBar';
import { TraceLedger } from './components/TraceLedger';
import { diy2ChatSlots } from './diy2-chat-kit';
import { answerAsk, conversationOf } from './store';

/**
 * 执行视图（共享面 views 的「执行」面）：TraceLedger 要的 prompts / tools 从 diy2 的会话状态现算
 * （与 ShadcnSurface 里 turnPrompts / toolItems 同一口径）。
 */
export function Diy2TraceView({ chatId }: { chatId: string }): ReactNode {
    const conversation = React.useMemo(() => conversationOf(chatId), [chatId]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const turnPrompts = React.useMemo(() => {
        const map: Record<string, string> = {};
        for (const item of state.items) {
            if (item.type !== 'chat') continue;
            if (item.author?.role !== 'human') continue;
            const text = item.data.text.trim();
            if (text === '') continue;
            if (map[item.turnId] === undefined) map[item.turnId] = text;
        }
        return map;
    }, [state.items]);
    const toolItems = React.useMemo(
        () =>
            state.items.flatMap((item) =>
                item.type === 'tool'
                    ? [
                          {
                              callId: item.id,
                              turnId: item.turnId,
                              name: item.data.name,
                              ...(item.data.args === undefined ? {} : { args: item.data.args }),
                              state: item.data.state,
                              at: item.at,
                              ...(item.data.error === undefined ? {} : { error: item.data.error.message }),
                          },
                      ]
                    : [],
            ),
        [state.items],
    );
    return <TraceLedger chatId={chatId} prompts={turnPrompts} tools={toolItems} />;
}

/** HTTP 客户端（`/api/agent`，diy2 的 createAgentService 入口）：模块级缓存，避免每渲染新建 */
let httpClient: AgentClient | undefined;
export function diy2HttpAgentClient(): AgentClient {
    httpClient ??= createHttpClient({ baseUrl: '/api/agent' });
    return httpClient;
}

/** 真实 diy2 路径的依赖：会话源 = conversationOf(chatId)，回答提问 = store.answerAsk */
export function diy2AgentDeps(): Diy2AgentDeps {
    return {
        // ConversationStore 满足这个接口（send/stop/cancel/get/subscribe）；attachments 形参类型放宽容错
        conversation: (chatId) =>
            conversationOf(chatId) as unknown as ReturnType<Diy2AgentDeps['conversation']>,
        answerAsk,
    };
}

export interface Diy2AgentSurfaceProps {
    chatId: string;
    /** 输入框占位 */
    placeholder?: string;
    /** 输入框底栏 extras（模型 chip / 压缩面板 / 工作方式…） */
    composerExtras?: ReactNode;
    /** 输入框上方块（运行状态行 / 工作流参数卡） */
    composerAbove?: ReactNode;
    /** 顶栏（房间名 / 表面切换） */
    header?: ReactNode;
    /** 消息区下方状态条 */
    status?: ReactNode;
    /** 右侧栏面板（技能 / 上下文 / 步骤明细） */
    side?: readonly AgentChatWorkspacePanel[];
    /** 视图（对话 / 执行）：`{id,label,content?}`，缺省 = 只有对话 */
    views?: readonly AgentChatWorkspaceView[];
    /** 追加槽位（覆盖 diy2ChatSlots 同名项） */
    slots?: AgentChatShadcnProps['slots'];
    /** 客户端：缺省 = createDiy2AgentClient（diy2 ConversationStore 适配）；传则用（如 HTTP `/api/agent`） */
    client?: AgentClient;
    /** 可 @ 的候选：缺省 = useMentionCandidates(chatId)（diy2 容器里的 bot） */
    mentions?: readonly AgentMentionCandidate[];
    /** 当前输入里 @ 了谁（名字）：缺省 = 写入 diy2 的 composerMentions 通道（底栏指示器） */
    onMentionsChange?: (names: readonly string[]) => void;
    className?: string;
}

/**
 * diy2 聊天面（共用组件版）：AgentProvider（diy2 适配客户端）+ AgentChatWorkspace + 域槽位。
 *
 * 依赖由 `deps` 注入（缺省 = 真实 diy2 store 路径）；测试可传假实现。
 */
export function Diy2AgentSurface(
    props: Diy2AgentSurfaceProps & { deps?: Diy2AgentDeps },
): ReactNode {
    const {
        chatId,
        deps,
        slots,
        status,
        placeholder,
        client: givenClient,
        mentions,
        onMentionsChange,
        ...rest
    } = props;
    const mentionCandidates = useMentionCandidates(chatId);
    const handleMentions = React.useCallback(
        (names: readonly string[]) => {
            const ids = names
                .map((name) => mentionCandidates.find((candidate) => candidate.name === name)?.id)
                .filter((id): id is string => id !== undefined);
            setComposerMentions(chatId, ids);
        },
        [chatId, mentionCandidates],
    );
    const client = React.useMemo(
        () => givenClient ?? createDiy2AgentClient(deps ?? diy2AgentDeps(), chatId),
        [chatId, deps, givenClient],
    );
    const mergedSlots = React.useMemo(
        () => ({ ...diy2ChatSlots({ chatId }), ...slots }),
        [chatId, slots],
    );
    return (
        <AgentProvider client={client} threadId={chatId}>
            <AgentChatWorkspace
                grouping="turns"
                slots={mergedSlots}
                status={status ?? <ChatStatusBar chatId={chatId} surfaceId="shadcn" />}
                placeholder={placeholder ?? '和这个实体对话…（@ 选 bot、粘贴/拖入图片）'}
                mentions={mentions ?? mentionCandidates}
                onMentionsChange={onMentionsChange ?? handleMentions}
                {...rest}
            />
        </AgentProvider>
    );
}
