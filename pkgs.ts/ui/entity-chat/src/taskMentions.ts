// taskMentions.ts —— 实体（任务 / 项目）→ 输入框 `@` 候选（纯函数，便于单测）。
// （`mentionLabelOf` 从 chat-core 转手导出，两面共用同一份显示文本规则）
//
// 2026-12-20 用户：输入框按 `@23` 也能像 `/skill:xx` 那样激活列表，显示过滤后的任务
// （按任务名或 number 搜索）、选中形成 chip。候选的过滤/补全规则仍在 chat-core 的 mention.ts。
// 2026-12-20 u40：候选覆盖**所有**任务 / 项目 bot（不只当前房间的）；项目按项目名过滤。

import { mentionLabelOf, type MentionCandidate } from '@diy-agent/chat-core';

import { chatTitle, taskNumberOf, taskStatusOf, type Chat } from './model';

export { mentionLabelOf };

/**
 * 只收 `type === 'task'` 且有合法编号的容器（别的类型哪怕碰巧有 number 也不是「任务 #n」）。
 * 顺序：进行中（open）在前、已关闭在后；同类按编号倒序（越新的越靠前）。
 */
export function taskMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'task') continue;
        const number = taskNumberOf(chat);
        if (number === undefined) continue;
        items.push({
            id: chat.id,
            name: String(number),
            isOwner: false,
            kind: 'task',
            number,
            title: chatTitle(chat),
            status: taskStatusOf(chat),
        });
    }
    items.sort((left, right) => {
        const closed = Number(left.status === 'closed') - Number(right.status === 'closed');
        if (closed !== 0) return closed;
        return (right.number ?? 0) - (left.number ?? 0);
    });
    return items;
}

/** 全部项目容器（`type === 'project'`），按名字排 —— 候选里的显示名就是项目名 */
export function projectMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'project') continue;
        const name = chatTitle(chat);
        items.push({
            id: chat.id,
            name,
            isOwner: false,
            kind: 'project',
            title: name,
        });
    }
    items.sort((left, right) => left.name.localeCompare(right.name));
    return items;
}

/** 输入框 `@` 的全部候选：任务在前（编号/标题），项目在后（名字） */
export function entityMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    return [...taskMentionCandidatesOf(chats), ...projectMentionCandidatesOf(chats)];
}

/** 需求 → `#` 候选（u95）：编号 / 标题都可搜 */
export function requirementMentionCandidatesOf(
    requirements: readonly { id: string; number: number; requirement: string; status?: string }[],
): MentionCandidate[] {
    return requirements.map((item) => ({
        id: item.id,
        name: String(item.number),
        isOwner: false,
        kind: 'requirement' as const,
        number: item.number,
        title: (item.requirement.trim().split('\n')[0] ?? '').slice(0, 60),
        ...(item.status === undefined ? {} : { status: item.status }),
    }));
}

/** 批 → `#` 候选（u95）：批号就是 id */
export function batchMentionCandidatesOf(batches: readonly { id: string; title: string }[]): MentionCandidate[] {
    return batches.map((item) => {
        const number = Number(item.id);
        return {
            id: item.id,
            name: item.id,
            isOwner: false,
            kind: 'batch' as const,
            ...(Number.isFinite(number) ? { number } : {}),
            title: item.title,
        };
    });
}
