// room-log.ts —— 房间公共层（append-only 的内存日志）。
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

import type { WorkflowEventMeta } from '@diy-agent/protocol';

import { envelopeOf, renderParts, type EnvelopeParts } from './user-envelope';
import type { Author, EventOrigin } from './types';

interface EntryBase {
    /** 单调递增，房间内唯一 */
    seq: number;
    at: number;
    turn?: number;
    turnId?: string;
    /**
     * 这一条属于工作流的哪次执行（2026-12-04）。
     *
     * 必须落到**公共日志**上：bot 的产出消息要能按 `stepRunId` 反查（左栏点执行记录 →
     * 滚到聊天里那一条）。只挂在「启动指令」上的话，人点记录只能落到指令，落不到回复。
     */
    workflow?: WorkflowEventMeta;
}

export type RoomEntry =
    /**
     * `messageId` = 对应的那条 item（`u-*`）。崩溃恢复要按它把「这条投递」和「这条公共条目」
     * 对上：没对上的话，重投时无从判断这句话到底进没进过这个 bot 的上下文（见 room.recover）。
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
           * 这条“发言”其实是一件**机器事件**（账本变更 / 写日志 / 压缩完成…）。
           *
           * 给了它就**不进 chat 段**，而是落进 `notify:`（与 diy-app 同一口径：
           * 机器事件不能伪装成人话，否则模型会把“账本新增了一条需求”当成谁在跟它说话）。
           */
          notify?: NotifyItem;
          /**
           * 这句是从**别的房间**转过来的（`post_room`）。
           *
           * 必须落在条目上（而不是只在投递参数里）：非收件人的 `ingest`、崩溃后的重投
           * 都只能看到条目 —— 只放投递参数，那些路径上 `chat[].room` 就丢了。
           */
          origin?: EventOrigin;
      })
    | (EntryBase & { kind: 'conclusion'; botId: string; name: string; color?: string; text: string })
    | (EntryBase & { kind: 'notice'; text: string });

export type RoomEntryInput =
    | {
          kind: 'say';
          author: Author;
          text: string;
          messageId?: string;
          attachments?: readonly AttachmentRef[];
          notify?: NotifyItem;
          origin?: EventOrigin;
          turn?: number;
          turnId?: string;
      }
    | { kind: 'conclusion'; botId: string; name: string; color?: string; text: string; turn?: number; turnId?: string }
    | { kind: 'notice'; text: string; turn?: number; turnId?: string };

export class RoomLog {
    private readonly entries: RoomEntry[];
    private seq = 0;

    /** 可从持久化条目恢复（seq 接着往下走） */
    constructor(entries: readonly RoomEntry[] = []) {
        this.entries = [...entries];
        this.seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
    }

    append(input: RoomEntryInput, now = Date.now()): RoomEntry {
        const entry = { ...input, seq: ++this.seq, at: now } as RoomEntry;
        this.entries.push(entry);
        return entry;
    }

    all(): readonly RoomEntry[] {
        return this.entries;
    }

    since(afterSeq = 0): RoomEntry[] {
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
export function envelopePartsOf(entry: RoomEntry, selfId: string): EnvelopeParts | null {
    switch (entry.kind) {
        case 'say':
            return envelopeOf({
                text: entry.text,
                author: entry.author,
                notify: entry.notify,
                origin: entry.origin,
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
export function toMessage(entry: RoomEntry, selfId: string): ModelMessage | null {
    const parts = envelopePartsOf(entry, selfId);
    return parts === null ? null : { role: 'user', content: renderParts(parts) };
}
