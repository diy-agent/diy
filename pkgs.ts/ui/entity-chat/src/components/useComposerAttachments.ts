// useComposerAttachments —— 薄适配层：逻辑已搬到 `@diy-agent/agent-ui-shadcn` 的 attachments.tsx
// （批 18 / u58 第二刀：主 app 与 demo 共用同一份待发附件规则）。
//
// 这里只把 diy2 的 `ConversationModel.putAttachment` 绑成通用上传口，并保留原有导出形状
// （ref 类型是 diy2 的 `AttachmentRef`，调用方 / 测试不用改）。

import {
    displayNameOf,
    limitMessage,
    MAX_PENDING_ATTACHMENTS,
    useComposerAttachments as useSharedComposerAttachments,
    type PendingAttachment as BasePendingAttachment,
} from '@diy-agent/agent-ui-shadcn';
import type { AttachmentRef, ConversationModel } from '@diy-agent/chat-core';

export { displayNameOf, limitMessage, MAX_PENDING_ATTACHMENTS };

/** 一条待发附件（ref 用 diy2 的 AttachmentRef） */
export interface PendingAttachment {
    readonly ref: AttachmentRef;
    readonly preview?: string;
    readonly name: string;
}

export interface ComposerAttachments {
    readonly items: readonly PendingAttachment[];
    readonly supported: boolean;
    readonly busy: boolean;
    readonly error: string | undefined;
    addFiles: (files: readonly File[]) => void;
    remove: (ref: AttachmentRef) => void;
    clear: () => void;
    refs: readonly AttachmentRef[] | undefined;
    warn: (message: string) => void;
}

export function useComposerAttachments(
    model: Pick<ConversationModel, 'putAttachment'>,
    chatId: string,
): ComposerAttachments {
    const put = model.putAttachment?.bind(model);
    const shared = useSharedComposerAttachments({
        ...(put === undefined ? {} : { putAttachment: put }),
        resetKey: chatId,
    });
    return shared as unknown as ComposerAttachments & { items: readonly BasePendingAttachment[] };
}
