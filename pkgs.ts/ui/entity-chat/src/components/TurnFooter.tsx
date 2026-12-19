// TurnFooter —— 薄适配层：实现已搬到 `@diy-agent/agent-ui-shadcn` 的 chat-view/turn-footer（批 19 / u63-b）。
// 保留原有 props 形状；注入 diy2 的 RetryButton 端口（测试直接渲染本文件仍拿得到重试按钮）。

import type { TimelineEntry } from '@diy-agent/chat-core';
import { TurnFooter as SharedTurnFooter } from '@diy-agent/agent-ui-shadcn';

import { ChatViewProvider } from '@diy-agent/agent-ui-shadcn';

import { RetryButton } from './RetryButton';

export function TurnFooter({
    entry,
    chatId,
    retryText,
    failureCard,
}: {
    entry: TimelineEntry;
    chatId: string;
    retryText?: string;
    failureCard?: boolean;
}) {
    return (
        <ChatViewProvider ports={{ RetryButton }}>
            <SharedTurnFooter
                entry={entry}
                chatId={chatId}
                {...(retryText === undefined ? {} : { retryText })}
                {...(failureCard === undefined ? {} : { failureCard })}
            />
        </ChatViewProvider>
    );
}
