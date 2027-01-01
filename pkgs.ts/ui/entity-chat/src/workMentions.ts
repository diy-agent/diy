// workMentions.ts —— 实体（任务 / 项目）→ 输入框 `@` 候选（纯函数，便于单测）。
// （`mentionLabelOf` 从 chat-core 转手导出，两面共用同一份显示文本规则）
//
// 2026-12-20 用户：输入框按 `@23` 也能像 `/skill:xx` 那样激活列表，显示过滤后的任务
// （按任务名或 number 搜索）、选中形成 chip。候选的过滤/补全规则仍在 chat-core 的 mention.ts。
// 2026-12-20 u40：候选覆盖**所有**任务 / 项目 bot（不只当前房间的）；项目按项目名过滤。

import { mentionLabelOf, workItemRefIdOf, type MentionCandidate } from '@diy-agent/chat-core';

import { chatTitle, taskNumberOf, taskStatusOf, type Chat } from './model';

export { mentionLabelOf };

/**
 * 同名项目的消歧信息（u97）：项目名重了就用目录区分。
 *   · `dir`：只在重名时给（不重名的项目不加噪声）
 *   · `label`：面包屑用的显示名 —— 重名时 `名字（目录）`
 */
interface ProjectDisambig {
    readonly dir?: string;
    readonly label: string;
}

function projectDirOf(chat: Chat): string {
    const dir = typeof chat.dir === 'string' ? chat.dir.trim() : '';
    return dir === '' ? '（无目录）' : dir;
}

function projectDisambigOf(chats: readonly Chat[]): Map<string, ProjectDisambig> {
    const projects = chats.filter((chat) => chat.type === 'project');
    const nameCount = new Map<string, number>();
    for (const project of projects) {
        const name = chatTitle(project);
        nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
    }
    const out = new Map<string, ProjectDisambig>();
    for (const project of projects) {
        const name = chatTitle(project);
        if ((nameCount.get(name) ?? 0) > 1) {
            const dir = projectDirOf(project);
            out.set(project.id, { dir, label: `${name}（${dir}）` });
        } else {
            out.set(project.id, { label: name });
        }
    }
    return out;
}

/**
 * 只收 `type === 'task'` 且有合法编号的容器（别的类型哪怕碰巧有 number 也不是「任务 #n」）。
 * 顺序：进行中（open）在前、已关闭在后；同类按编号倒序（越新的越靠前）。
 */
export function workMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    // 面包屑上层（2026-12-22 批 31 修改要求）：@ 任务的显示是「项目-任务」
    // 同名项目重名时上层带目录（u97）：`diy（~/git/a）-任务`
    const projectLabel = projectDisambigOf(chats);
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'task') continue;
        const number = taskNumberOf(chat);
        if (number === undefined) continue;
        const projectName = typeof chat.projectId === 'string' ? projectLabel.get(chat.projectId)?.label : undefined;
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

/**
 * 全部项目容器（`type === 'project'`），按名字排 —— 候选里的显示名就是项目名。
 * 同名项目的候选带上 `dir`（u97）：列表里显示目录、可按目录搜、插入的引用文本也带目录。
 */
export function projectMentionCandidatesOf(chats: readonly Chat[]): MentionCandidate[] {
    const disambig = projectDisambigOf(chats);
    const items: MentionCandidate[] = [];
    for (const chat of chats) {
        if (chat.type !== 'project') continue;
        const name = chatTitle(chat);
        const dir = disambig.get(chat.id)?.dir;
        items.push({
            id: chat.id,
            name,
            isOwner: false,
            kind: 'project',
            title: name,
            ...(dir === undefined ? {} : { dir }),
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
        ...workMentionCandidatesOf(chats),
        ...projectMentionCandidatesOf(chats),
        ...chatGlobals,
        ...botGlobals.filter((item) => !seen.has(item.id)),
    ];
}

/**
 * WorkItem → `#` 候选（u95）：编号 / 标题都可搜。
 * 2026-12-28 批退役：不再有批级面包屑（parent），只显示 `#W<号>`。
 */
export function workItemMentionCandidatesOf(
    workItems: readonly { id: string; number: number; workitem: string; status?: string }[],
): MentionCandidate[] {
    return workItems.map((item) => ({
        id: item.id,
        name: String(item.number),
        isOwner: false,
        kind: 'workitem' as const,
        number: item.number,
        title: (item.workitem.trim().split('\n')[0] ?? '').slice(0, 60),
        ...(item.status === undefined ? {} : { status: item.status }),
    }));
}

/**
 * `#` 引用候选：只给 WorkItem（任务本身归 `@`；批 2026-12-28 退役）。
 * （旧签名保留给兼容调用；新代码用 `hashRefCandidatesOf`，见下）
 */
export function refMentionCandidatesOf(
    workItems: readonly { id: string; number: number; workitem: string; status?: string }[],
): MentionCandidate[] {
    return workItemMentionCandidatesOf(workItems);
}

/** 一条 WorkItem 账本行（boards 请求回来的最小形状） */
export type WorkItemBoardRowLite = {
    id: string;
    number?: number;
    workitem?: string;
    status?: string;
};

type WorkBoards = Readonly<Record<string, { rows?: readonly WorkItemBoardRowLite[] }>>;

function workNumberOf(work: Chat): number | undefined {
    const raw = (work as unknown as { number?: unknown }).number;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * `#` 的 Work 引用候选（#312 u4）：`#<Work 编号>`。
 * 全部 Works（open 在前、编号倒序）；title = Work 标题，按标题 / `#编号` 都能搜。
 */
export function workRefCandidatesOf(works: readonly Chat[]): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const work of works) {
        const number = workNumberOf(work);
        if (number === undefined) continue;
        items.push({
            id: work.id,
            name: String(number),
            isOwner: false,
            kind: 'task',
            number,
            title: chatTitle(work),
            status: taskStatusOf(work),
        });
    }
    items.sort((left, right) => {
        const closed = Number(left.status === 'closed') - Number(right.status === 'closed');
        if (closed !== 0) return closed;
        return (right.number ?? 0) - (left.number ?? 0);
    });
    return items;
}

/**
 * `#` 的 WorkItem 引用候选（#312 u4）：`#<Work 编号>.<WorkItem 编号>`（如 `#312.1`）。
 * workNumber 来自所属 Work；title = WorkItem 首行（截 60 字）。
 */
export function workItemRefCandidatesOf(works: readonly Chat[], boards: WorkBoards): MentionCandidate[] {
    const items: MentionCandidate[] = [];
    for (const work of works) {
        const workNumber = workNumberOf(work);
        if (workNumber === undefined) continue;
        const rows = boards[work.id]?.rows ?? [];
        for (const row of rows) {
            if (typeof row.number !== 'number' || !Number.isFinite(row.number)) continue;
            items.push({
                // 组合 id：`u1` 这类 id 只要 Work 内唯一，跨 Work 引用必须带 Work id（#312 u4）
                id: workItemRefIdOf(work.id, row.id),
                name: String(row.number),
                isOwner: false,
                kind: 'workitem',
                number: row.number,
                workNumber,
                workTitle: chatTitle(work),
                title: ((row.workitem ?? '').trim().split('\n')[0] ?? '').slice(0, 60),
                ...(row.status === undefined ? {} : { status: row.status }),
            });
        }
    }
    return items;
}

/**
 * `#` 的全部候选（#312 u4）：Work（`#312`）在前、WorkItem（`#312.1`）在后。
 * `boards` 只给要展开 WorkItem 的 Works（当前只拉进行中 Works 的账本，避免一次搬全部历史）。
 */
export function hashRefCandidatesOf(works: readonly Chat[], boards: WorkBoards): MentionCandidate[] {
    return [...workRefCandidatesOf(works), ...workItemRefCandidatesOf(works, boards)];
}
