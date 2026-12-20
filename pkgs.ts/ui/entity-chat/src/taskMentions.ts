// taskMentions.ts —— 任务 → 输入框 `@` 候选（纯函数，便于单测）。
//
// 2026-12-20 用户：输入框按 `@23` 也能像 `/skill:xx` 那样激活列表，显示过滤后的任务
// （按任务名或 number 搜索）、选中形成 chip。候选的过滤/补全规则仍在 chat-core 的 mention.ts。

import type { MentionCandidate } from '@diy-agent/chat-core';

import { chatTitle, taskNumberOf, taskStatusOf, type Chat } from './model';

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
