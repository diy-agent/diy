// Surface.tsx —— shadcn 面（legacy 入口，批 19 / u64 之后是薄壳）。
//
// 渲染树已整体提取到 @diy-agent/agent-ui-shadcn 的 chat-view（ChatViewSurface / MessageList /
// EntryView / ChatViewComposer…，单一实现）；diy2 的数据与域组件装配在 Diy2ChatView。
// 这里只保留原导出名与 props，保证既有调用方 / 测试零变化。

import * as React from 'react';

import { Diy2ChatView } from '../../diy2-chat-view';
import type { ConversationView } from '../../view';

export function ShadcnSurface({
    targetId,
    composerExtras,
    composerAbove,
    locate,
    view,
    onOpenModelSettings,
    placeholder,
    emptyPrompt,
}: {
    targetId: string;
    /** 输入框占位（各 app 可传） */
    placeholder?: string;
    /** 空对话提示（各 app 可传） */
    emptyPrompt?: React.ReactNode;
    /** 会话区看哪一面（缺省「对话」）；由宿主（工作台的区域视图）给，理由见 `../../view.ts` */
    view?: ConversationView;
    /** 打开宿主的「设置 → 模型」页（错卡的「模型设置」链接用） */
    onOpenModelSettings?: () => void;
    composerExtras?: React.ReactNode;
    /** 输入框**上方**的块（工作流：bot 参数卡） */
    composerAbove?: React.ReactNode;
    /** 外部定位：滚到某条消息并高亮（工作流左栏点工作卡 → 右栏对应轮次） */
    locate?: { itemId: string; seq: number } | undefined;
}) {
    return (
        <Diy2ChatView
            chatId={targetId}
            {...(placeholder === undefined ? {} : { placeholder })}
            {...(emptyPrompt === undefined ? {} : { emptyPrompt })}
            {...(composerExtras === undefined ? {} : { composerExtras })}
            {...(composerAbove === undefined ? {} : { composerAbove })}
            {...(locate === undefined ? {} : { locate })}
            {...(view === undefined ? {} : { view })}
            {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
        />
    );
}
