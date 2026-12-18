// BotAvatar —— 发言人头像（entity-chat 适配层：从 store 取房间类型，UI 用共享 BotAvatar）。

import type { CSSProperties } from 'react';

import type { Author } from '@diy-agent/chat-core';
import { BotAvatar as SharedBotAvatar } from '@diy-agent/agent-ui-shadcn';

import { useStore } from '../store';

export function BotAvatar({
    author,
    chatId,
    size = 22,
    style,
}: {
    author?: Author;
    /** 当前房间：优先按它取图标（同一个 bot 借到任务房间时显示任务图标） */
    chatId?: string;
    size?: number;
    style?: CSSProperties;
}) {
    const shell = useStore();
    const chat = chatId === undefined ? undefined : shell.chats.find((entry) => entry.id === chatId);
    const home = author === undefined ? undefined : shell.bots[author.id]?.homeChatId;
    const type = chat?.type ?? (home === undefined ? undefined : shell.chats.find((entry) => entry.id === home)?.type);
    const kind = author?.role === 'human' ? 'human' : type === 'project' ? 'project' : type === 'task' ? 'task' : 'bot';
    return <SharedBotAvatar author={author} kind={kind} size={size} style={style} />;
}
