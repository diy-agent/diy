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
    // 面包屑上层（2026-12-22 批 31 修改要求）：@ 任务的显示是「项目-任务」
    const projectNames = new Map<string, string>();
    for (const chat of chats) {
        if (chat.type === 'project') projectNames.set(chat.id, chatTitle(chat));
    }
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'task') continue;
        const number = taskNumberOf(chat);
        if (number === undefined) continue;
        const projectName = typeof chat.projectId === 'string' ? projectNames.get(chat.projectId) : undefined;
        items.push({
            id: chat.id,
            name: String(number),
            isOwner: false,
            kind: 'task',
            number,
            title: chatTitle(chat),
            status: taskStatusOf(chat),
            ...(projectName === undefined ? {} : { parent: projectName }),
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

/** 全局容器（`type === 'global'`）→ `@` 候选（u104：@ 筛选条件 任务/项目/全局） */
export function globalMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'global') continue;
        const name = chatTitle(chat);
        items.push({
            id: chat.id,
            name,
            isOwner: false,
            kind: 'global',
            title: name,
        });
    }
    items.sort((left, right) => left.name.localeCompare(right.name));
    return items;
}

/**
 * `bots` 行里的全局助手 → `@` 候选（u109）：global bot 的 `domain_id` 为 NULL，不进 `listChats()`
 * （它不是任务 / 项目房），所以不能从 chats 拼；身份表（chat.bots / botProfiles）里它是
 * `type === 'global'` 的那一行，按 bot id 引用。
 */
export function globalBotMentionCandidatesOf(
    bots: readonly { id: string; name: string; type?: string }[],
): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const bot of bots) {
        if (bot.type !== 'global') continue;
        items.push({ id: bot.id, name: bot.name, isOwner: false, kind: 'global', title: bot.name });
    }
    items.sort((left, right) => left.name.localeCompare(right.name));
    return items;
}

/** 输入框 `@` 的全部候选：任务在前（编号/标题），项目，全局（chats 里的 + bots 里的，去重） */
export function entityMentionCandidatesOf(
    chats: readonly Chat[],
    botGlobals: readonly MentionCandidate[] = [],
): MentionCandidate[] {
    const chatGlobals = globalMentionCandidatesOf(chats);
    const seen = new Set(chatGlobals.map((item) => item.id));
    return [
        ...taskMentionCandidatesOf(chats),
        ...projectMentionCandidatesOf(chats),
        ...chatGlobals,
        ...botGlobals.filter((item) => !seen.has(item.id)),
    ];
}

/**
 * 需求 → `#` 候选（u95）：编号 / 标题都可搜。
 * 2026-12-22 批 31 修改要求：标题（candidate.parent）取所在批号，显示面包屑 `#B31-#R89`。
 */
export function requirementMentionCandidatesOf(
    requirements: readonly { id: string; number: number; requirement: string; status?: string }[],
    batches: readonly { id: string; requirements?: readonly string[] }[] = [],
): MentionCandidate[] {
    const batchOf = new Map<string, string>();
    for (const batch of batches) {
        for (const requirementId of batch.requirements ?? []) {
            if (!batchOf.has(requirementId)) batchOf.set(requirementId, batch.id);
        }
    }
    return requirements.map((item) => {
        const parent = batchOf.get(item.id);
        return {
            id: item.id,
            name: String(item.number),
            isOwner: false,
            kind: 'requirement' as const,
            number: item.number,
            title: (item.requirement.trim().split('\n')[0] ?? '').slice(0, 60),
            ...(item.status === undefined ? {} : { status: item.status }),
            ...(parent === undefined ? {} : { parent }),
        };
    });
}

/** 批 → `#` 候选（u95）：批号就是 id（带状态，悬停卡片用） */
export function batchMentionCandidatesOf(
    batches: readonly { id: string; title: string; status?: string }[],
): MentionCandidate[] {
    return batches.map((item) => {
        const number = Number(item.id);
        return {
            id: item.id,
            name: item.id,
            isOwner: false,
            kind: 'batch' as const,
            ...(Number.isFinite(number) ? { number } : {}),
            title: item.title,
            ...(item.status === undefined ? {} : { status: item.status }),
        };
    });
}

/**
 * `#` 引用候选（2026-12-22 批 31 修改要求）：只给需求 + 批。
 * 任务本身是 bot，归 `@`（原来 `#` 里也放了一份任务，搜 `#R89` 时容易被任务号抢走）。
 */
export function refMentionCandidatesOf(
    requirements: readonly { id: string; number: number; requirement: string; status?: string }[],
    batches: readonly { id: string; title: string; requirements?: readonly string[]; status?: string }[],
): MentionCandidate[] {
    return [...requirementMentionCandidatesOf(requirements, batches), ...batchMentionCandidatesOf(batches)];
}
