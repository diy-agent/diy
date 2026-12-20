// TaskMentionChip —— 消息正文里的 `@<n>` 任务提及 chip + 悬停卡片（2026-12-20 u34）
//
// 与输入框里的任务 chip 对齐：显示 `@1`，悬停弹出卡片（编号 / 标题 / 状态），
// 点击 chip 或卡片里的「打开任务」跳到那个任务页。
//
// 数据两源：
//   · 新消息：`ChatTaskMentionRef`（服务端按 `@<n>` 解析、存在 item.data.mentions）——
//     带发送时的任务 id / 标题 / 状态快照；
//   · 老消息 / 未带结构化字段：按任务号在当前 chats 里现查。
//   两边都找不到 = 不是认得的任务 → 原样显示文本（不假装认得出）。

import * as React from 'react';

import type { ChatTaskMentionRef } from '@diy-agent/protocol';
import {
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    InlineCitationSource,
} from '@diy-agent/ui-shadcn';

import { chatTitle, taskNumberOf, taskStatusOf } from '../model';
import { actions, useChats } from '../store';

export function TaskMentionChip({
    number,
    label,
    mention,
}: {
    number: number;
    label?: React.ReactNode;
    mention?: ChatTaskMentionRef;
}): React.JSX.Element {
    const chats = useChats();
    const task = chats.find((chat) => chat.type === 'task' && taskNumberOf(chat) === number);
    const taskId = mention?.id ?? task?.id;
    const text = label ?? `@${number}`;
    if (taskId === undefined || taskId === '') return <>{text}</>;
    const title = task === undefined ? mention?.title : chatTitle(task);
    const status = task === undefined ? mention?.status : taskStatusOf(task);
    const statusLabel = status === 'closed' ? 'closed' : 'open';
    const open = (): void => {
        actions.select(taskId);
    };
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-mono text-xs font-normal"
                    title={title === undefined || title === '' ? `任务 #${number}` : `任务 #${number} ${title}`}
                    onClick={open}
                >
                    {text}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource
                        title={title === undefined || title === '' ? `#${number}` : `#${number} ${title}`}
                        description={`${statusLabel} · 点击打开任务`}
                    />
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}
