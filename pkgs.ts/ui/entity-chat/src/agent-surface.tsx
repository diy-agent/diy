// agent-surface.tsx —— diy2 聊天面的「共享组件」路径（批 18 / u56 → 批 19 / u64 改为同一份 chat-view）。
//
// 渲染树 = agent-ui-shadcn 的 ChatViewSurface（与 legacy ShadcnSurface 同一份，Diy2ChatView 装配
// diy2 的数据与域端口）；外层壳 = AgentChatWorkspace（顶栏 / 视图 tab / 右侧栏面板）。
// 简化版 AgentChatShadcn 已删 —— 全仓只留这一份聊天渲染。

import * as React from 'react';
import type { ReactNode } from 'react';

import type {
    AgentChatWorkspacePanel,
    AgentChatWorkspaceView,
} from '@diy-agent/agent-ui-shadcn';
import { AgentChatWorkspace } from '@diy-agent/agent-ui-shadcn';

import { Diy2ChatView } from './diy2-chat-view';
import { TraceLedger } from './components/TraceLedger';
import { conversationOf } from './store';

/**
 * 执行视图（共享面 views 的「执行」面）：TraceLedger 要的 prompts / tools 从 diy2 的会话状态现算
 * （与 Diy2ChatView / ShadcnSurface 里 turnPrompts / toolItems 同一口径）。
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

export interface Diy2AgentSurfaceProps {
    chatId: string;
    /** 输入框占位 */
    placeholder?: string;
    /** 空对话提示（各 app 可传） */
    emptyPrompt?: ReactNode;
    /** 输入框底栏 extras（模型 chip / 压缩面板 / 工作方式…） */
    composerExtras?: ReactNode;
    /** 输入框上方块（运行状态行 / 工作流参数卡） */
    composerAbove?: ReactNode;
    /** 顶栏（房间名 / 表面切换） */
    header?: ReactNode;
    /** 消息区下方状态条（缺省不画：Diy2ChatView 里已含 ChatStatusBar） */
    status?: ReactNode;
    /** 右侧栏面板（技能 / 上下文 / 步骤明细） */
    side?: readonly AgentChatWorkspacePanel[];
    /** 打开宿主的「设置 → 模型」页（错卡的「模型设置」链接用） */
    onOpenModelSettings?: () => void;
    /** 视图（对话 / 执行）：`{id,label,content?}`，缺省 = 只有对话 */
    views?: readonly AgentChatWorkspaceView[];
    className?: string;
}

/**
 * diy2 聊天面（共享壳版）：AgentChatWorkspace（顶栏 / 视图 / 右侧栏）+ Diy2ChatView（同一份 chat-view）。
 *
 * 数据与域能力由 Diy2ChatView 走 diy2 store（与 legacy 面完全同一份）；`deps` 不再需要。
 */
export function Diy2AgentSurface(props: Diy2AgentSurfaceProps): ReactNode {
    const { chatId, placeholder, emptyPrompt, composerExtras, composerAbove, status, onOpenModelSettings, ...rest } = props;
    return (
        <AgentChatWorkspace
            chat={
                <Diy2ChatView
                    chatId={chatId}
                    {...(placeholder === undefined ? {} : { placeholder })}
                    {...(emptyPrompt === undefined ? {} : { emptyPrompt })}
                    {...(composerExtras === undefined ? {} : { composerExtras })}
                    {...(composerAbove === undefined ? {} : { composerAbove })}
                    {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                />
            }
            {...rest}
            {...(status === undefined ? {} : { status })}
        />
    );
}
