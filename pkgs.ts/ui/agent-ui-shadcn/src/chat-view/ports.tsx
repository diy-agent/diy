// ports.tsx —— 提取出的聊天渲染树对宿主（diy2 域 / demo / 共享面）的端口契约（批 19 / u63-a）。
//
// 渲染件（ProcessGroup / ReasoningBlock / ToolRow / …）原样从 legacy Surface 搬来，
// 唯一变化：原来直接 import 的域 IO / 组件换成从 React context 取的回调与组件槽。
// legacy 适配层（entity-chat Surface）与共享面 / demo 各自只提供一组 ports —— 渲染代码同一份。

import { createContext, useContext, type ComponentType, type MouseEvent, type ReactNode } from 'react';

import type { FenceAction } from '@diy-agent/agent-ui';
import type { AttachmentRef, JobView } from '@diy-agent/chat-core';

import type { CompactResultNotice } from '../compact-card';

export interface ChatViewPorts {
    /** 截断的思考取全文（legacy 走 `GET /api/reasoning`） */
    loadReasoning?: (botId: string, turn: number) => Promise<string>;
    /** 外置工具输出取全文（legacy 走 `GET /api/tool-output`；> 2MB 交给浏览器新窗口） */
    loadToolOutput?: (input: { id: string; bytes?: number }) => Promise<string>;
    /** 拉附件内容（图按需 data URL） */
    readAttachment?: (ref: AttachmentRef) => Promise<{ base64: string; mime: string }>;
    /** 过程组里文本块的围栏动作回调（A2UI 按钮 → 发回人消息） */
    fenceAction?: (action: FenceAction) => void;
    /** 过程组里的 markdown 文本渲染（legacy 挂实体链/围栏渲染的那一份） */
    Markdown?: ComponentType<{
        text: string;
        onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => false | void;
        onFenceAction?: (action: FenceAction) => void;
        className?: string;
    }>;
    /** 气泡里的附件区（legacy 的 MessageAttachments） */
    MessageAttachments?: ComponentType<{
        refs?: readonly AttachmentRef[];
        read?: (ref: AttachmentRef) => Promise<{ base64: string; mime: string }>;
        onOpenImage?: (url: string) => void;
    }>;
    /** 后台作业卡（legacy JobCard） */
    JobCard?: ComponentType<{ view: JobView; live?: boolean }>;
    /** 压缩结论卡（缺省用共享 CompactResultCard） */
    CompactResultCard?: ComponentType<{ notice: CompactResultNotice; text?: string }>;
}

const ChatViewPortsContext = createContext<ChatViewPorts>({});

export function ChatViewProvider({
    ports,
    children,
}: {
    ports: ChatViewPorts;
    children: ReactNode;
}): React.JSX.Element {
    return <ChatViewPortsContext.Provider value={ports}>{children}</ChatViewPortsContext.Provider>;
}

export function useChatViewPorts(): ChatViewPorts {
    return useContext(ChatViewPortsContext);
}
