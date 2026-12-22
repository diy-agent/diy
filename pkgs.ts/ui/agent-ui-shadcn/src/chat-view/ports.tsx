// ports.tsx —— 提取出的聊天渲染树对宿主（diy2 域 / demo / 共享面）的端口契约（批 19 / u63）。
//
// 渲染件（ProcessGroup / EntryView / MessageList / …）从 legacy Surface 原样搬来，
// 唯一变化：原来直接 import 的域 IO / 域组件换成从 React context 取的回调与组件槽。
// legacy 适配层（entity-chat Surface）与共享面 / demo 各自只用一组 ports —— 渲染代码同一份。

import { createContext, useContext, type ComponentType, type MouseEvent, type ReactNode } from 'react';

import type { AgentAttachmentRef } from '@diy-agent/agent-protocol';
import type { FenceAction } from '@diy-agent/agent-ui';
import type {
    AskAnswer,
    AskRequest,
    Author,
    ErrorFacts,
    EventSource,
    JobView,
    TimelineEntry,
} from '@diy-agent/chat-core';

import type { CompactResultNotice } from '../compact-card';

export interface ChatViewPorts {
    /** 会话本轮模型显示名（legacy: `modelLabel(providers, modelKey)`） */
    modelLabel?: (modelKey: string) => string;
    /** bot 显示名（legacy: `botDisplayName(bots, author.id, chatId, author.name)`） */
    authorName?: (author: Author | undefined, entry: TimelineEntry) => string;
    /** 错误归因 → 人话（legacy: ORIGIN_LABEL[origin]） */
    originLabel?: (origin: ErrorFacts['origin']) => string | undefined;
    /** 截断的思考取全文（legacy 走 `GET /api/reasoning`） */
    loadReasoning?: (botId: string, turn: number) => Promise<string>;
    /** 外置工具输出取全文（legacy 走 `GET /api/tool-output`；> 2MB 交给浏览器新窗口） */
    loadToolOutput?: (input: { id: string; bytes?: number }) => Promise<string>;
    /** 拉附件内容（图按需 data URL）；契约取通用最小形状 `AgentAttachmentRef`（diy2 的完整 AttachmentRef 是其子类型） */
    readAttachment?: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>;
    /** 过程组里文本块的围栏动作回调（A2UI 按钮 → 发回人消息） */
    fenceAction?: (action: FenceAction) => void;
    /** 跨房间定位动作：取走并清掉待定位 itemId（legacy originLocate.takeLocate） */
    takeLocate?: (chatId: string) => string | undefined;
    /** ask 卡跳转注册（legacy askJump.registerAskJumper('shadcn', fn)） */
    registerAskJumper?: (jumper: (askId: string) => void) => void | (() => void);
    /** 定位到 ask 卡时闪一下（legacy askJump.flashAskCardWhenRendered） */
    flashAskCard?: (askId: string, tries: number) => void;

    /** 过程组里的 markdown 文本渲染（legacy 挂实体链/围栏渲染的那一份） */
    Markdown?: ComponentType<{
        text: string;
        onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => false | void;
        onFenceAction?: (action: FenceAction) => void;
        className?: string;
    }>;
    /** 气泡里的附件区（legacy 的 MessageAttachments） */
    MessageAttachments?: ComponentType<{
        refs?: readonly AgentAttachmentRef[];
        read?: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>;
        onOpenImage?: (url: string) => void;
    }>;
    /** 后台作业卡（legacy JobCard） */
    JobCard?: ComponentType<{ view: JobView; live?: boolean }>;
    /** 压缩结论卡（缺省用共享 CompactResultCard） */
    CompactResultCard?: ComponentType<{ notice: CompactResultNotice; text?: string }>;
    /** 错误卡（legacy ErrorCard） */
    ErrorCard?: ComponentType<{
        message: string;
        facts?: ErrorFacts;
        modelKey?: string;
        density?: 'card' | 'inline';
        action?: ReactNode;
    }>;
    /** 提问卡（legacy AskCard，样式 + 草稿 / 翻页等域能力） */
    AskCard?: ComponentType<{
        chatId: string;
        request: AskRequest;
        resolved?: {
            answer?: AskAnswer;
            cancelled?: boolean;
            expired?: boolean;
            reason?: string;
        };
    }>;
    /** 用户消息里 `/skill:<名>` / `@<n>` 的内联引用块（legacy UserMessageText） */
    UserMessageText?: ComponentType<{
        text: string;
        skills?: TimelineEntry['skills'];
        mentions?: TimelineEntry['mentions'];
        refs?: TimelineEntry['refs'];
    }>;
    /** 消息「看源码」（用户消息 / 跨 bot 消息）：返回发给模型的实际文本（信封 YAML）；不传 = 不画那颗按钮 */
    userMessageSource?: (entry: TimelineEntry) => string | undefined;
    /** 发言人头像（legacy 会按房间类型取图标） */
    BotAvatar?: ComponentType<{ author?: Author; chatId?: string; size?: number }>;
    /** 可见性徽标（legacy ScopeBadge） */
    ScopeBadge?: ComponentType<{ visibility: NonNullable<TimelineEntry['visibility']> }>;
    /** 跨房间来源标签（legacy OriginTag） */
    OriginTag?: ComponentType<{ origin: NonNullable<TimelineEntry['origin']> }>;
    /** 轮次结算行（legacy TurnFooter） */
    TurnFooter?: ComponentType<{
        entry: TimelineEntry;
        chatId: string;
        retryText?: string;
        failureCard?: boolean;
    }>;
    /** 失败重试按钮（legacy RetryButton） */
    RetryButton?: ComponentType<{ chatId: string; text: string; label?: string }>;
    /** 运行状态行（legacy LiveStatusLine；挂在本轮末尾 typing 条目上，位置固定在输入框上沿） */
    LiveStatusLine?: ComponentType<{
        entry: TimelineEntry;
        chatId: string;
        name?: string;
        onStopBot?: (botId: string) => void;
    }>;
    /** 系统行出处标签用的来源类型（保留给 port 透传） */
    sourceLabelOf?: (source?: EventSource) => string | undefined;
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
