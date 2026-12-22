// user-envelope.ts —— diy2 里 **role:user 消息的唯一产出点**。
//
// 为什么要有它（2026-12-07，从 diy-app 移植）：diy2 此前把「谁说的」「机器事件」全拍平成
// 裸文本（`[cops 的结论] …` / `[后台作业结束] …`），模型只看到一段散文 ——
// 分不出这是人说的、另一个 agent 说的，还是后台进程收口；跨房间的消息更是连
// 「来自哪个房间」都没留下。
//
// 现在统一成 `@diy-agent/context` 的信封（与 diy-app 同一份实现、同一个键序）：
//
//   vars:    ← 变量增量（隐藏；由 ContextSession 的 step() 给，不在这里产）
//   notify:  ← 机器事件（job-done / compact / 账本 / 日志）—— **不混进 chat**
//   chat:    ← 人 / agent 发言，每项 `{ from, text, chat? }`
//
// from 的词表沿用 diy-app（`human:<名>` / `agent:<名>`），跨房间时 chat 项额外带 `chat`。
//
// 约定：纯函数，无 IO —— 同一份输入在任何宿主上都产出逐字节相同的文本（对照测试拿它当基准）。

import { userEnvelope, type ChatItem, type NotifyItem } from '@diy-agent/context/envelope';

import type { ChatMentionRef, ChatRef } from '@diy-agent/protocol';

import type { Author, EventOrigin } from './types';

/**
 * 发言者 → 信封里的 `from`。
 *
 * 三种角色各有落法：
 *   · 人   → `human:<名>`（diy-app 同表：`HUMAN_MEMBER_ID` 那族）
 *   · bot  → `agent:<名>`（**名**而不是实例 id：`bot-fl-01a25065:dev` 模型读不出人味，
 *             而信封的读者是模型 —— 它要知道「是小满说的」）
 *   · 系统 → `agent:<名>`（工作流指令这类确实是某个"代理"下的活）；没有名才退回 `agent:system`
 */
export function memberIdOf(author: Author): string {
    const name = author.name.trim();
    if (author.role === 'human') return `human:${name === '' ? author.id : name}`;
    // 非 human 一律 agent：`role` 缺失 / 写错时**不能**默默当成人说的 ——
    // 反方向更危险（“某个 bot 说的一句话”被当成用户原话先去执行）。
    return `agent:${name === '' ? 'system' : name}`;
}

/** 一条发言 → `chat` 数组的元素（跨房间时带上来源房间，模型才知道这句属于哪边） */
export function chatItemOf(input: {
    author: Author;
    text: string;
    origin?: EventOrigin | undefined;
    /** 正文里提及记号的结构化引用（u35 → u41 泛化）：进信封让模型直接读结构，不用猜符号 */
    mentions?: readonly ChatMentionRef[] | undefined;
    /** 统一引用（u93）：`refTokensOf` 解析出的结构化引用（task/project/global/requirement/batch/skill/gh/path） */
    refs?: readonly ChatRef[] | undefined;
}): ChatItem {
    const chat = input.origin?.name ?? input.origin?.chatId ?? input.origin?.roomId;
    return {
        from: memberIdOf(input.author),
        text: input.text,
        ...(chat === undefined || chat === '' ? {} : { chat }),
        ...(input.mentions === undefined || input.mentions.length === 0 ? {} : { mentions: [...input.mentions] }),
        ...(input.refs === undefined || input.refs.length === 0 ? {} : { refs: [...input.refs] }),
    };
}

/** 一条 user 消息要带的三段（结构化形态；附件说明改正文时靠它重建，见 session-images） */
export interface EnvelopeParts {
    notify?: readonly NotifyItem[];
    chat?: readonly ChatItem[];
}

/**
 * 三段 → 一份合法 YAML（键序由 `userEnvelope` 固定：vars → notify → chat）。
 *
 * 空段不注入：`chat: []` 与「没有 chat 段」不是一回事，模型会去读那个空数组。
 */
export function promptOf(input: {
    text: string;
    author: Author;
    notify?: NotifyItem | undefined;
    origin?: EventOrigin | undefined;
    mentions?: readonly ChatMentionRef[] | undefined;
    refs?: readonly ChatRef[] | undefined;
}): string {
    if (input.notify !== undefined) return userEnvelope({ notify: [input.notify] });
    return userEnvelope({
        chat: [
            chatItemOf({
                author: input.author,
                text: input.text,
                origin: input.origin,
                mentions: input.mentions,
                refs: input.refs,
            }),
        ],
    });
}

/** 同 `promptOf`，但给出结构化形态（session 侧要按附件追加说明时重建） */
export function envelopeOf(input: {
    text: string;
    author: Author;
    notify?: NotifyItem | undefined;
    origin?: EventOrigin | undefined;
    mentions?: readonly ChatMentionRef[] | undefined;
    refs?: readonly ChatRef[] | undefined;
}): EnvelopeParts {
    if (input.notify !== undefined) return { notify: [input.notify] };
    return {
        chat: [
            chatItemOf({
                author: input.author,
                text: input.text,
                origin: input.origin,
                mentions: input.mentions,
                refs: input.refs,
            }),
        ],
    };
}

/**
 * **老条目**（信封之前写进 transcript 的 user 消息）→ 三段（u222 c1）。
 *
 * 为什么需要：`~/.diy2/sessions` 实测 69 个文件 / 20956 条条目里 20690 条没有 `envelope`
 * （其中 996 条是 `role: user`），而 `build()` 直接拿 `message.content` 拼请求 ——
 * 于是同一次请求里信封与裸文本混排，模型对着一堆没有 `from:` 的散文猜「这是谁说的」。
 *
 * 三条判据：
 *   ① **折叠标记**（`[更早的 N 条消息已折叠]`）→ `notify: compact`（它本来就是说明条）
 *   ② **直接贴上去的错误串**（`type: xxx` / `message: ...`）→ `notify: event`
 *   ③ 其余 → `chat`，`from` 显式写 `system:legacy`
 *
 * ③ 为什么不是 `human:`：**当年的发言人根本没存**（`envelope` 之前 transcript 只有正文），
 * 猜成「人说的」比让它是一段无主文本更糟 —— 模型会把旧结论当成用户原话去执行。
 * 写 `system:legacy` 是**诚实的说法**：这是旧记录，不知道谁说的。
 */
export function legacyUserPartsOf(text: string): EnvelopeParts {
    const trimmed = text.trim();
    const folded = /^\[更早的 ([0-9]+) 条消息已折叠\]$/.exec(trimmed);
    if (folded !== null) {
        return { notify: [{ kind: 'compact', summary: `更早的 ${folded[1] ?? '?'} 条消息已折叠（旧记录）` }] };
    }
    if (/^type: /m.test(trimmed) && /^message: /m.test(trimmed)) {
        return { notify: [{ kind: 'event', text: trimmed.slice(0, 400) }] };
    }
    return { chat: [{ from: 'system:legacy', text }] };
}

/**
 * 结构化形态 + 附加说明 → 信封文本。
 *
 * 唯一消费者是 `session-images.messageWithAttachments`：附件说明必须进 **chat 项的正文**
 * （而不是接在 YAML 后面 —— 那样整份就不是合法 YAML 了，a1 直接破）。
 */
export function renderParts(parts: EnvelopeParts, extra?: string): string {
    if (parts.notify !== undefined && parts.chat === undefined) {
        return userEnvelope({
            notify: extra === undefined || extra === '' ? parts.notify : [...parts.notify, { kind: 'attachment', text: extra }],
        });
    }
    const chat = [...(parts.chat ?? [])];
    if (extra !== undefined && extra !== '') {
        const last = chat[chat.length - 1];
        if (last === undefined) chat.push({ from: 'agent:system', text: extra });
        else chat[chat.length - 1] = { ...last, text: `${last.text}\n\n${extra}` };
    }
    return userEnvelope({ chat });
}
