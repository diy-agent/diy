// useComposerAttachments —— 薄适配层：逻辑已搬到 `@diy-agent/agent-ui-shadcn` 的 attachments.tsx
// （批 18 / u58 第二刀：主 app 与 demo 共用同一份待发附件规则）。
//
// 这里只把 diy2 的 `ConversationModel.putAttachment` 绑成通用上传口；类型直接沿用共享层
// （ref 是协议最小形状 `AgentAttachmentRef`，diy2 的完整 `AttachmentRef` 是它的子类型）。
// 批 23 / u77：去掉原来的 `as unknown as` —— 共享层契约以 `AgentAttachmentRef` 为准。

import {
    displayNameOf,
    limitMessage,
    MAX_PENDING_ATTACHMENTS,
    useComposerAttachments as useSharedComposerAttachments,
    type ComposerAttachments,
    type PendingAttachment,
} from '@diy-agent/agent-ui-shadcn';
import type { ConversationModel } from '@diy-agent/chat-core';

export { displayNameOf, limitMessage, MAX_PENDING_ATTACHMENTS };
export type { ComposerAttachments, PendingAttachment };

export function useComposerAttachments(
    model: Pick<ConversationModel, 'putAttachment'>,
    chatId: string,
): ComposerAttachments {
    const put = model.putAttachment?.bind(model);
    return useSharedComposerAttachments({
        ...(put === undefined ? {} : { putAttachment: put }),
        resetKey: chatId,
    });
}
