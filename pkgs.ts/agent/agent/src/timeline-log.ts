// timeline-log.ts —— 房间公共层（append-only 的内存日志）。
//
// 公共层只放"对所有人可见"的条目：人说的话、bot 的结论、通知。
// think / tool call / 中途草稿都不进这里 —— 那些是各 bot 自己 session 的私有内容。
//
// 关键约定：
//   · 日志只追加，**永不压缩、永不删除**；压缩发生在每个 session 内部，各压各的。
//   · 结论不会唤醒任何人，只是被复制进其他 bot 的 session（下一轮才生效）。
//   · 谁 @ 了谁决定唤醒，那是编排层的事，日志只记录事实。

import type { ModelMessage } from 'ai';

import type { AttachmentRef } from '@diy-agent/attachment/types';
import type { NotifyItem } from '@diy-agent/context/envelope';

import type { ChatSkillRef, ChatMentionRef, ChatRef, Item } from '@diy-agent/protocol';
import { orderedByAppearance } from '@diy-agent/protocol';

import { envelopeOf, renderParts, type EnvelopeParts } from './user-envelope';
import type { Author, EventOrigin } from './types';

interface EntryBase {
    /** 单调递增，房间内唯一 */
    seq: number;
    at: number;
    turn?: number;
    turnId?: string;
}

export type TimelineEntry =
    /**
     * `messageId` = 对应的那条 item（`u-*`）。崩溃恢复要按它把「这条投递」和「这条公共条目」
     * 对上：没对上的话，重投时无从判断这句话到底进没进过这个 bot 的上下文（见 chat.recover）。
     */
    | (EntryBase & {
          kind: 'say';
          author: Author;
          text: string;
          messageId?: string;
          /**
           * 随这句进来的附件（图 / 文件 / 目录引用）。
           *
           * 为什么要带进公共日志：别的 bot 要靠它把图送进自己的模型（`toMessage` 出 image part），
           * 而它读不到发送者的 blobs —— 所以 ref 必须跟着条目走，不能只活在发送者的 session 里。
           */
          attachments?: readonly AttachmentRef[];
          /**
           * 随这句进来的技能引用（用户显式 `/skill:<名>`，u16）：正文走挂载进 vars，
           * 条目上只留结构化引用（别的房间 ingest / 重投也看得到）。
           */
          skills?: readonly ChatSkillRef[];
          /**
           * 随这句进来的结构化任务提及（`@<n>`，u35）：进模型信封的 `chat[].mentions`，
           * 也过给 UI 画 chip。
           */
          mentions?: readonly ChatMentionRef[];
          /** 统一引用（u93）：`item.data.refs` 进信封 `chat[].refs` */
          refs?: readonly ChatRef[];
          /**
           * 这条“发言”其实是一件**机器事件**（账本变更 / 写日志 / 压缩完成…）。
           *
           * 给了它就**不进 chat 段**，而是落进 `notify:`（与 diy-app 同一口径：
           * 机器事件不能伪装成人话，否则模型会把“账本新增了一条WorkItem”当成谁在跟它说话）。
           */
          notify?: NotifyItem;
          /**
           * 这句是从**别的房间**转过来的（`post_message`）。
           *
           * 必须落在条目上（而不是只在投递参数里）：非收件人的 `ingest`、崩溃后的重投
           * 都只能看到条目 —— 只放投递参数，那些路径上 `chat[].chat` 就丢了。
           */
          origin?: EventOrigin;
      })
    | (EntryBase & { kind: 'conclusion'; botId: string; name: string; color?: string; text: string })
    | (EntryBase & { kind: 'notice'; text: string });

export type TimelineEntryInput =
    | {
          kind: 'say';
          author: Author;
          text: string;
          messageId?: string;
          attachments?: readonly AttachmentRef[];
          skills?: readonly ChatSkillRef[];
          mentions?: readonly ChatMentionRef[];
          refs?: readonly ChatRef[];
          notify?: NotifyItem;
          origin?: EventOrigin;
          turn?: number;
          turnId?: string;
      }
    | { kind: 'conclusion'; botId: string; name: string; color?: string; text: string; turn?: number; turnId?: string }
    | { kind: 'notice'; text: string; turn?: number; turnId?: string };

/**
 * 从**条目流**派生公共日志（2026-12-11，u240：一份日志、两种投影）。
 *
 * 判据（实测自生产库：每条 say 条目都能指到自己那条 item）：
 *   · `u-*` 的 chat item = `say()` 落的那条（人话 / 系统通知 / 跨 bot 发言）
 *   · `c-*` 的 chat item = 结论（`publishConclusion`，`c-<turnId>-<botId>`）
 *   · `msg-*` 是 bot 的**轮内产出**，不是公共日志 —— 不进派生
 *   · `scope: 'trace'` 的 `u-*` 只留档、不进公共日志（迁移 084 标出来的那 55 条早期孤儿条目，
 *     它们当年就没进过日志；把它们算进来会让 4 个房的 seq 整体后移、打断会话水位）
 *
 * 顺序：按**出现顺序**（`item.order`；缺 order 的按 `at` 在梯子里插值，即
 * `@diy-agent/protocol` 的 `orderedByAppearance`）—— **不能用 `item.seq`**：它是「写进库的时刻」，
 * 062 回填的结论拿到的是新 seq、却带着 11 月的老 `at`（实测按 seq 排会把结论全推到房尾）；
 * 也不能只用 `at`：结论的 `at` 可能早于它前面那句话。房内序号从 1 连续重编。
 */
export function entriesFromItems(items: readonly Item[]): TimelineEntry[] {
    type ChatItem = Extract<Item, { type: 'chat' }>;
    const picked = items.filter(
        (item): item is ChatItem =>
            item.type === 'chat' && (item.id.startsWith('c-') || (item.id.startsWith('u-') && item.scope !== 'trace')),
    );
    // 排序函数只认 `Item`，会丢掉「这是 chat」的窄化 —— 再窄一次（集合不变，纯类型）
    const ordered = orderedByAppearance(picked).filter((item): item is ChatItem => item.type === 'chat');
    return ordered.map((item, index) => {
        const seq = index + 1;
        const base = {
            seq,
            at: item.at,
            ...(item.turn === undefined ? {} : { turn: item.turn }),
            turnId: item.turnId,
        };
        if (item.id.startsWith('c-')) {
            const source = item.source;
            const botId = source !== undefined && source.kind === 'bot' ? source.botId : '';
            const name = source !== undefined && 'label' in source && source.label !== undefined ? source.label : '';
            return {
                kind: 'conclusion',
                ...base,
                botId,
                name,
                ...(item.author?.color === undefined ? {} : { color: item.author.color }),
                text: item.data.text,
            } satisfies TimelineEntry;
        }
        return {
            kind: 'say',
            ...base,
            author: item.author ?? { id: 'agent:system', name: 'system', color: '', role: 'system' },
            text: item.data.text,
            messageId: item.id,
            ...(item.data.attachments === undefined || item.data.attachments.length === 0
                ? {}
                : { attachments: item.data.attachments }),
            ...(item.data.skills === undefined || item.data.skills.length === 0
                ? {}
                : { skills: item.data.skills }),
            ...(item.data.mentions === undefined || item.data.mentions.length === 0
                ? {}
                : { mentions: item.data.mentions }),
            ...(item.data.refs === undefined || item.data.refs.length === 0 ? {} : { refs: item.data.refs }),
            ...(item.notify === undefined ? {} : { notify: item.notify }),
            ...(item.origin === undefined ? {} : { origin: item.origin }),
        } satisfies TimelineEntry;
    });
}

export class TimelineLog {
    private readonly entries: TimelineEntry[];
    private seq = 0;

    /** 可从持久化条目恢复（seq 接着往下走） */
    constructor(entries: readonly TimelineEntry[]) {
        this.entries = [...entries];
        this.seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
    }

    append(input: TimelineEntryInput, now: number): TimelineEntry {
        const entry = { ...input, seq: ++this.seq, at: now } as TimelineEntry;
        this.entries.push(entry);
        return entry;
    }

    all(): readonly TimelineEntry[] {
        return this.entries;
    }

    since(afterSeq: number): TimelineEntry[] {
        return this.entries.filter((entry) => entry.seq > afterSeq);
    }

    get lastSeq(): number {
        return this.seq;
    }
}

/**
 * 公共条目 → 这份 user 消息的**信封结构**（`null` = 不产消息：自己的结论 / 纯通知）。
 *
 * 这是「条目长什么样 → 模型看到什么」的**唯一出口**：
 *   · `toMessage`（ingest / 回放）与 `session.post`（直投 / 重投）都经它；
 *   · 给出的是**结构化形态**而不是成品文本 —— 附件说明要并进 chat 正文时
 *     （`session-images.renderParts`）还能重新渲染成合法 YAML。
 *     上一版的缺陷就是这个：直接给文本，于是附件说明只能接在 YAML 后面。
 *
 * 发言人 / 来源房间都从条目上取（`author` / `origin`），不从投递参数取：
 * 一条消息可能走「直投」「非收件人 ingest」「重启重投」三条路，只有条目是三者共用的事实。
 */
export function envelopePartsOf(entry: TimelineEntry, selfId: string): EnvelopeParts | null {
    switch (entry.kind) {
        case 'say':
            return envelopeOf({
                text: entry.text,
                author: entry.author,
                notify: entry.notify,
                origin: entry.origin,
                mentions: entry.mentions,
                refs: entry.refs,
            });
        case 'conclusion':
            // 自己的结论已经在 assistant 产出里，再塞一次就重复了
            if (entry.botId === selfId) return null;
            // 结论是那个 bot 说的话，不是“系统通知”：from 写它，正文只留它说的内容
            return envelopeOf({
                text: entry.text,
                author: { id: entry.botId, name: entry.name, color: entry.color ?? '', role: 'bot' },
            });
        case 'notice':
            // 通知不进 session（它是 UI 事件，进上下文只是噪音）
            return null;
    }
}

/**
 * 公共条目 → 某个 bot 视角的一条消息。
 *
 * 内容全由 `envelopePartsOf` 决定（本函数只负责渲染），于是 ingest 与直投不会分叉。
 */
export function toMessage(entry: TimelineEntry, selfId: string): ModelMessage | null {
    const parts = envelopePartsOf(entry, selfId);
    return parts === null ? null : { role: 'user', content: renderParts(parts) };
}
