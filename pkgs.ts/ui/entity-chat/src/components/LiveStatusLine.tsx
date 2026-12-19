// LiveStatusLine —— diy2 的薄适配（批 22 / u72：渲染实现已提取到 @diy-agent/agent-ui-shadcn 的 chat-view，
// 单一实现；这里只把 entity-chat 会话 store 的 progress / retry 事实订阅出来喂给它）。

import type { TimelineEntry } from '@diy-agent/chat-core';
import { LiveStatusLine as SharedLiveStatusLine } from '@diy-agent/agent-ui-shadcn';

import { useBotProgress } from './useBotProgress';
import { useBotRetry } from './useBotRetry';

export function LiveStatusLine({
    entry,
    chatId,
    name,
    onStopBot,
}: {
    entry: TimelineEntry;
    chatId: string;
    /** 多成员的房间：在「执行中」前面写清楚是谁（单 bot 房间可以不传） */
    name?: string;
    /** 停这个成员（只有 live 时有意义：单停在这一行，全停在 composer 底栏） */
    onStopBot?: (botId: string) => void;
}) {
    const botId = entry.author?.id;
    const progress = useBotProgress(chatId, botId);
    const retry = useBotRetry(chatId, botId);
    return (
        <SharedLiveStatusLine
            entry={entry}
            chatId={chatId}
            {...(name === undefined ? {} : { name })}
            {...(onStopBot === undefined ? {} : { onStopBot })}
            {...(progress === undefined ? {} : { progress })}
            {...(retry === undefined ? {} : { retry })}
        />
    );
}
