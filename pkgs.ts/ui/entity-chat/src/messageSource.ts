// messageSource.ts —— 用户消息的「源码」：模型真正收到的 user 信封（chat 项）
//
// 2026-12-20 u36 用户：「在用户消息下面的 copy 按钮旁加一个看源码按钮，可以看到实际消息内容」
// —— 实际内容就是发给模型的那份 `chat:` YAML（含结构化 mentions）。
//
// 用和产出端同一个 `userEnvelope`（@diy-agent/context/envelope）重建，键序 / 引号 /
// 块标量都与真正发出去的一致；不是另写一套近似渲染。

import type { TimelineEntry } from '@diy-agent/chat-core';
import { userEnvelope, type ChatItem } from '@diy-agent/context/envelope';

export function userMessageSourceOf(entry: TimelineEntry): string | undefined {
    if (entry.kind !== 'user') return undefined;
    const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
    if (text === '') return undefined;
    const author = entry.author;
    const name = author?.name !== undefined && author.name !== '' ? author.name : (author?.id ?? '我');
    const from = author?.role === 'human' ? `human:${name}` : `agent:${name}`;
    const origin = entry.origin;
    const chat = origin?.name ?? origin?.chatId;
    const item: ChatItem = {
        from,
        text,
        ...(chat === undefined || chat === '' ? {} : { chat }),
        ...(entry.mentions === undefined || entry.mentions.length === 0 ? {} : { mentions: [...entry.mentions] }),
    };
    return userEnvelope({ chat: [item] });
}
