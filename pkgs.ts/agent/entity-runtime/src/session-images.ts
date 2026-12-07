// session-images.ts —— 把「带附件的 transcript 条目」变成模型看得懂的**文字描述**。
//
// 2026-12-07 设计决定（替换旧的 file/image part 展开）：
//   · 主请求里**不再出现图片字节**。用户贴的图只留「附件描述 + path」；模型需要看内容时
//     自己调用 read_image，由它发一次独立、无历史的 vision 子请求（user message 里才放
//     image_url）。
//   · transcript 仍然只存 ref（`.jsonl` checkpoint 不膨胀），但组装请求时也不再读图。
//   · tool 结果里的图片路径整体删除；旧数据里的 `file` part 由 media-scrub 处理，不再重建。
//
// 原因（用户明确要求）：调试 UI 时会频繁截图，图片一旦进入主 transcript，每个 step / turn
// 的请求都会重新携带 base64，请求历史越滚越大；国内网络不稳定，上传体积和时延比 token
// 费用更先成为问题。独立请求只携带一张图和问题，主历史只带文字。
//
// 读不到 path 时**不静默丢**：补一行说明，模型才知道这里本来有个附件、为什么读不了。

import type { ModelMessage } from 'ai';

import type { AttachmentRef } from '@diy-agent/attachment/types';

import type { TranscriptEntry } from './compaction';
import { renderParts } from './user-envelope';

/** 读一个附件的字节（由宿主注入；read_image / UI 用，不再用于主请求组装） */
export type AttachmentReader = (ref: AttachmentRef) => Promise<Uint8Array>;

/** 一个附件的本地绝对路径；stored ref 由 room 用 `<home>/blobs/<relPath>` 拼出来 */
export type AttachmentPathOf = (ref: AttachmentRef) => string | undefined;

export interface AttachmentMessageOptions {
    /** 当前是否还有可用视觉模型；没有就明说「无法读取」，不诱导模型调工具 */
    readonly hasVision: boolean;
    /** ref → 本地路径；缺省 = 只描述、不给路径 */
    readonly pathOf?: AttachmentPathOf;
}

function describe(ref: AttachmentRef): string {
    const size = ref.image === undefined ? '' : `，${ref.image.width}×${ref.image.height}`;
    return `${ref.displayName}（${ref.mime}${size}，${formatBytes(ref.bytes)}）`;
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 把一条 user 消息的 content 归一成文本；老数据里的非文本 part 不在这里重放 */
function textOf(content: ModelMessage['content']): string {
    if (typeof content === 'string') return content;
    return content
        .filter((part): part is { type: 'text'; text: string } =>
            part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text' &&
            typeof (part as { text?: unknown }).text === 'string',
        )
        .map((part) => part.text)
        .join('\n');
}

/**
 * 一条 transcript 条目 → 真正发给模型的 message。
 *
 * 无附件（99% 的消息）原样返回，一个字符串都不建 —— 常规路径不为附件付代价。
 * tool 消息原样返回：旧图片由 `media-scrub` 换成说明，不再重建。
 *
 * ⚠️ 有附件且条目带信封（`entry.envelope`）时，说明必须**并进 chat 项的正文**：
 * 接在整份 YAML 后面会让它不再是合法 YAML（信封移植后这条是硬约束，a1 直接破）。
 */
export async function messageWithAttachments(
    entry: TranscriptEntry,
    options: AttachmentMessageOptions,
): Promise<ModelMessage> {
    if (entry.message.role !== 'user') return entry.message;
    const refs = entry.attachments ?? [];
    if (refs.length === 0) return entry.message;

    const notes = refs.map((ref) => noteOf(ref, options)).join('\n\n');
    if (entry.envelope !== undefined) {
        return { role: 'user', content: renderParts(entry.envelope, notes) };
    }
    const base = textOf(entry.message.content);
    return {
        role: 'user',
        content: [base, notes].filter((text) => text.trim() !== '').join('\n\n'),
    };
}

function noteOf(ref: AttachmentRef, options: AttachmentMessageOptions): string {
    if (ref.kind !== 'image') {
        return `[附件] ${describe(ref)} —— 未自动送进上下文；需要内容请让用户用文字描述。`;
    }

    const header = `[图片附件] ${describe(ref)}`;
    if (!options.hasVision) {
        return `${header}\n当前没有可用视觉模型，无法读取；不要声称看过这张图。`;
    }

    const path = options.pathOf?.(ref);
    if (path === undefined) {
        return `${header}\n路径不可用，无法调用 read_image；请让用户重新贴图。`;
    }
    return [
        header,
        `path: ${path}`,
        '需要读取内容时调用 read_image({ path, question })，question 写清用户要你看什么。',
        '不要声称已经看过图片；不要用路径猜内容。',
    ].join('\n');
}
