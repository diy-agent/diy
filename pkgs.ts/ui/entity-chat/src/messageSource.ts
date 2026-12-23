// messageSource.ts —— 消息的「源码」：模型真正收到的 user 信封（chat 项）
//
// 2026-12-20 u36 用户：「在用户消息下面的 copy 按钮旁加一个看源码按钮，可以看到实际消息内容」
// —— 实际内容就是发给模型的那份 `chat:` YAML（含结构化 mentions）。
//
// 2026-12-21 u44：跨 bot 消息（来自别的房间，条目上带 `origin`）也一样 —— 本房间收到的
// 那条在时间线上是 assistant 条目，源码要按 `origin` 还原成模型读到的 chat 项
// （`from: agent:<来源 bot>` / `text: <原文>` / `chat: <来源房间>`），不能用当前房间的信封。
//
// 用和产出端同一个 `userEnvelope`（@diy-agent/context/envelope）重建结构，再用展示用
// YAML 渲染器（toYamlText：多行文本用块标量 `|`）译给人看 —— 2026-12-23 用户：
// 模型 wire 用紧凑 JSON 省 token，页面翻成 YAML 方便看（原始消息页签另有「JSON（模型原样）」视图）。

import type { TimelineEntry } from '@diy-agent/chat-core';
import type { ChatItem } from '@diy-agent/context/envelope';

import { toYamlText } from './lib/yaml';

export function userMessageSourceOf(entry: TimelineEntry): string | undefined {
    const text = entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
    if (text === '') return undefined;
    // 用户发言（人）或跨 bot 消息（来自别的房间的 origin 条目，可能是 assistant 条目）
    const crossBot = entry.origin !== undefined;
    if (entry.kind !== 'user' && !crossBot) return undefined;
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
    return toYamlText({ chat: [item] });
}
