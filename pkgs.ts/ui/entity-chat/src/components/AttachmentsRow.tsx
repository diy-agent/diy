// AttachmentsRow —— 薄适配层：缩略图行已搬到 `@diy-agent/agent-ui-shadcn`（批 18 / u58）。
// 批 23 / u77：类型直接沿用共享层（`AgentAttachmentRef`），不再用 `as unknown as` 搬来搬去。

import type { ReactElement } from 'react';

import { AttachmentsRow as SharedAttachmentsRow } from '@diy-agent/agent-ui-shadcn';
import type { AgentAttachmentRef } from '@diy-agent/agent-protocol';

import type { PendingAttachment } from './useComposerAttachments';

export function AttachmentsRow({
    items,
    onRemove,
    busy,
}: {
    items: readonly PendingAttachment[];
    onRemove: (ref: AgentAttachmentRef) => void;
    busy?: boolean;
}): ReactElement | null {
    return (
        <SharedAttachmentsRow
            items={items}
            onRemove={onRemove}
            {...(busy === undefined ? {} : { busy })}
        />
    );
}
