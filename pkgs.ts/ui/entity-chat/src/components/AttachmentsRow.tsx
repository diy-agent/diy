// AttachmentsRow —— 薄适配层：缩略图行已搬到 `@diy-agent/agent-ui-shadcn`（批 18 / u58）。
// 保留原有 props 形状（ref 是 diy2 的 AttachmentRef）给旧面用。

import type { ReactElement } from 'react';

import {
    AttachmentsRow as SharedAttachmentsRow,
    type PendingAttachment as SharedPendingAttachment,
} from '@diy-agent/agent-ui-shadcn';
import type { AttachmentRef } from '@diy-agent/chat-core';

import type { PendingAttachment } from './useComposerAttachments';

export function AttachmentsRow({
    items,
    onRemove,
    busy,
}: {
    items: readonly PendingAttachment[];
    onRemove: (ref: AttachmentRef) => void;
    busy?: boolean;
}): ReactElement | null {
    return (
        <SharedAttachmentsRow
            items={items as unknown as readonly SharedPendingAttachment[]}
            onRemove={(ref) => onRemove(ref as unknown as AttachmentRef)}
            {...(busy === undefined ? {} : { busy })}
        />
    );
}
