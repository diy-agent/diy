// MentionChip / TaskMentionChip —— 消息正文里的提及 chip + 悬停卡片（u34 → u41）
//
// 2026-12-20 u41：提及变成稳定富文本记号 `[显示](mention:<type>:<id>)`（kind = task / project，
// id = 实体 id）；渲染只按 type+id 现查 chats（名字 / 编号 / 状态都是现算），`[]` 里的显示文本
// 只是快照。悬停卡片与点击导航两类型共用同一种展示。
//
// 旧 `@<n>`（u34）保留兼容：`TaskMentionChip` 按任务号解析成 task 的 MentionChip。
// 数据两源：
//   · 新消息 / 结构化字段：`ChatMentionRef`（服务端解析、存在 item.data.mentions）——
//     带 kind / id / 名称快照 / 状态快照；
//   · 老消息 / 未带结构化字段：按 kind + id 在当前 chats 现查（旧 `@n` 按任务号查）。
//   两边都找不到 = 不是认得的实体 → 纯文本（不假装认得出）。

import * as React from 'react';

import type { ChatMentionRef } from '@diy-agent/protocol';
import {
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    InlineCitationSource,
} from '@diy-agent/ui-shadcn';

import { chatTitle, taskNumberOf, taskStatusOf } from '../model';
import { actions, useChats, useWorks } from '../store';

type MentionKind = ChatMentionRef['kind'] | 'global';

function MentionChipView({
    kind,
    id,
    label,
    mention,
}: {
    kind: MentionKind;
    id: string;
    label?: React.ReactNode;
    mention?: ChatMentionRef | undefined;
}): React.JSX.Element {
    const chats = useChats();
    const works = useWorks();
    const chat = chats.find((entry) => entry.id === id) ?? works.find((entry) => entry.id === id);
    const isTask = kind === 'task';
    const number =
        isTask && chat !== undefined && chat.type === 'task' ? taskNumberOf(chat) : (mention?.number ?? undefined);
    const title = chat !== undefined ? chatTitle(chat) : mention?.title;
    const status = isTask ? (chat !== undefined ? taskStatusOf(chat) : mention?.status) : undefined;
    const statusLabel = status === 'closed' ? 'closed' : 'open';
    const text = label ?? (isTask && number !== undefined ? `@${number}` : `@${title ?? id}`);
    const badge = isTask ? (number === undefined ? `@${id}` : `@${number}`) : `@${title ?? id}`;
    const displayTitle = title === undefined || title === '' ? badge : `${badge} ${title}`;
    const triggerTitle = isTask
        ? number === undefined
            ? `任务 ${displayTitle}`
            : `任务 @${number}${title === undefined || title === '' ? '' : ` ${title}`}`
        : `项目 ${title ?? id}`;
    const description = isTask
        ? `${statusLabel} · 点击打开任务`
        : kind === 'global'
          ? '全局 · 点击打开'
          : '项目 · 点击打开';
    const open = (): void => {
        actions.select(id);
    };
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger className="mx-0.5 font-mono text-xs font-normal" title={triggerTitle} onClick={open}>
                    {text}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource title={displayTitle} description={description} />
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

/** 通用提及 chip（u41）：按 kind + id 现查 / 快照回退，悬停卡片 + 点击导航 */
export function MentionChip({
    kind,
    id,
    label,
    mention,
}: {
    kind: MentionKind;
    id: string;
    label?: React.ReactNode;
    mention?: ChatMentionRef | undefined;
}): React.JSX.Element {
    if (id === '') return <>{label ?? ''}</>;
    return <MentionChipView kind={kind} id={id} label={label} mention={mention} />;
}

/** 旧 `@<n>` 任务提及（u34，保留兼容）：按任务号/快照解出任务 id → 走 MentionChip */
export function TaskMentionChip({
    number,
    label,
    mention,
}: {
    number: number;
    label?: React.ReactNode;
    mention?: ChatMentionRef | undefined;
}): React.JSX.Element {
    const chats = useChats();
    const works = useWorks();
    // 批 11 / u43：task 提及查 Work 列表（Work 不在 chats 里）
    const task = works.find((work) => taskNumberOf(work) === number) ?? chats.find((chat) => chat.type === 'task' && taskNumberOf(chat) === number);
    const taskId = mention?.id ?? task?.id;
    const text = label ?? `@${number}`;
    if (taskId === undefined || taskId === '') return <>{text}</>;
    return (
        <MentionChip
            kind="task"
            id={taskId}
            label={text}
            {...(mention === undefined ? {} : { mention: { ...mention, number: mention.number ?? number } })}
        />
    );
}
