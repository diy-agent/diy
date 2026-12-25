// chat.ts —— 房间的**纯函数**：成员解析、模型/人格继承、@ 解析。
//
// 这里是唯一的实现点：后端路由、前端补全、UI 文案都从这里取，不再各写一份。

import type { Bot } from './types';

// ── 角色 → 成员（派生的唯一实现）─────────────────────────────────

/**
 * 一种类型的成员名单：**单聊 —— 只有该类型的主 bot 一个**。
 *
 * 2026-11-27 用户：「不是 3 个模型，是 3 个 bot，为啥这么多？全部去掉只留任务项目主 bot」。
 * 从前这里返回 `type` 相同的**全部**角色，而角色是迁移时从 45 个老 bot 按 type 折出来的
 * （project 4 个 / task 3 个），于是每个项目房间都带 4 个 bot —— 老数据里那些是
 * 「每个房间自己的 bot」，折成类型级角色就串味了。
 *
 * 没有标 primary 的类型兜底取建得最早的：不能因为没标就一个 bot 都没有。
 * 会议（meeting-chat）以后要多成员，那时应该走成员名单显式覆盖，不是把这里改回去。
 */
/**
 * 实例 id → profile：**botId 语义切换期的唯一反查口**。
 *
 * 现在 `chat.members[].botId` 仍是 profile id，直接从 profiles 里就能找到；
 * 一旦切成 `bots.id`（`bot-<领域>`），这里再走 bots 表反查它的出生模板。
 * 两段并存是故意的：切语义那天，只要这个函数不变，UI / session / 投递都不用跟着改。
 */
/**
 * `bots` 表一行 → 房间里的化身（**唯一转换处**，2026-12-09 起没有出生模板了）。
 *
 * 之后的一切（名字 / 颜色 / 人格 / 模型）都直接来自这一行 —— 不再有「按类型找模板再继承」
 * 那一层。名字仍然**不存**：它从依附对象派生（用户 2026-12-02：「name 属于依附的对象」），
 * 由 `bot-identities.ts::derivedName` 算好后传进来。
 *
 * `fallback` 只给老数据用：迁移之前建的 bot 行可能没有 color / instructions。
 */
export function botOf(
    row: {
        readonly id: string;
        readonly domainId?: string;
        readonly modelKey?: string;
        readonly color?: string;
        readonly instructions?: string;
        readonly reasoningEffort?: string;
    },
    name: string,
    fallback?: { readonly color?: string; readonly instructions?: string },
): Bot {
    return {
        id: row.id,
        name,
        color: row.color ?? fallback?.color ?? '',
        persona: row.instructions ?? fallback?.instructions ?? '',
        modelKey: row.modelKey ?? '',
        ...(row.reasoningEffort === undefined || row.reasoningEffort.trim() === ''
            ? {}
            : { reasoningEffort: row.reasoningEffort.trim() }),
        ...(row.domainId === undefined ? {} : { homeChatId: row.domainId }),
    };
}

// ── 成员（2026-12-14 #73 已删）─────────────────────────────────
//
// 一房一 bot ⇒「成员」恒为一项：`membersOf` / `botIdsOf` / `answeringMemberOf` 全在算自己。
// 那个 bot 现在直接读 `chat.botId`。











// ── 会话内的模型 ──────────────────────────────────────────────

/**
 * 成员 > 房间 > bot 三级覆盖；**空串 = 继续往下继承**（再没有就是「用目录的 defaultModel」）。
 *
 * 不能只靠 `??`：空串是真值语义上的「没填」，而 `??` 只跳过 null/undefined —— 于是
 * 一行 `modelKey: ''` 会把后面的真实值挡掉，最后拿空 key 去发请求。
 */
/**
 * 模型真源 = 人设（角色）。房间 / 成员不再持有模型配置（2026-11-27 用户裁：
 * 「bot 只是 session，model 配置由人设确定，bot 目前并没有单独的 model 配置」）。
 * 空串 = 没填，由目录的 defaultModel 兜底（见 providers.ts `modelOf`）。
 */
export function effectiveModelOf(bot: Bot): string {
    return bot.modelKey || '';
}





// ── @ 解析（唯一实现）──────────────────────────────────────────

/**
 * 提及的实体类型（2026-12-20 用户裁：`<type>` 用实体口径 `task` / `project`）。
 */
export type MentionKind = 'task' | 'project';

/**
 * 稳定的富文本提及记号（u41，2026-12-20 用户）：`[显示](mention:<type>:<id>)`。
 *
 * 为什么不是纯文本 `@1`（用户原话）：「通过 @ 后选择的是一个菜单选项确定下来的，所以
 * 插入的并不是纯文本，应该是一个富文本符号 …… 以后做数据重构、改 id、改类型，都可以从
 * 这个符号里全文替换重构」。所以 id 用**实体 id**（不是名字 / 号），显示文本只是快照。
 *
 * URL 部分对 id 做 encodeURIComponent（旧 id 带 `:` 如 `task:t-001` / `proj:diy`）；
 * 解析时还原。`[]` 里的显示文本只供人阅读，渲染 / 悬停 / 导航 / 结构化都以 type+id 现查。
 */
export interface MentionLinkToken {
    readonly kind: MentionKind;
    /** 实体 id（已解码：`task:xxx` / `proj:diy` / UUIDv7） */
    readonly id: string;
    /** `[]` 里的显示文本（`@12` / `@diy`） */
    readonly label: string;
    /** 整段记号文本（`[@12](mention:task:task%3At-001)`） */
    readonly text: string;
    /** 在原文里的起始下标 */
    readonly index: number;
}

/** 构造一条提及记号（显示文本里的 `]` / 换行剥掉，避免把 markdown 链接破坏掉） */
export function mentionLinkOf(kind: MentionKind, id: string, label: string): string {
    const safeLabel = label.replace(/[\]\n]/g, ' ').trim() || id;
    return `[${safeLabel}](mention:${kind}:${encodeURIComponent(id)})`;
}

const MENTION_LINK_RE = /\[([^\]\n]*)\]\(mention:(task|project):([^)\s]+)\)/g;

/** 扫出正文里的 `[显示](mention:<type>:<id>)` 记号（按出现顺序） */
export function mentionLinkTokensOf(text: string): MentionLinkToken[] {
    const out: MentionLinkToken[] = [];
    for (const match of text.matchAll(MENTION_LINK_RE)) {
        const label = match[1] ?? '';
        const kind = match[2];
        const rawId = match[3] ?? '';
        if (kind !== 'task' && kind !== 'project') continue;
        let id = rawId;
        try {
            id = decodeURIComponent(rawId);
        } catch {
            /* 坏的百分号编码：按原文当 id（查不到自然退回纯文本） */
        }
        out.push({ kind, id, label, text: match[0], index: match.index ?? 0 });
    }
    return out;
}

/**
 * 把提及记号整段丢掉（给只认纯文本的旧逻辑用，如 @ 路由：chip 不唤醒对方）。
 *
 * 不能只留显示文本（`@diy` / `@1`）：chip 的显示文本恰好带 `@`，留着会被 `mentionsOf` /
 * `includes('@名字')` 当成人说的点名（项目 chip `@diy` 会把同名 bot 唤醒 —— 2026-12-21 复审发现）。
 */
export function stripMentionLinks(text: string): string {
    return text.replace(MENTION_LINK_RE, '');
}

/**
 * 任务提及记号 `@<n>`（2026-12-20 u35）：扫描用的唯一口径（服务端解析 / 前端展示同一套）。
 *
 * 边界：`@` 前面不能紧贴字母数字（避免 `foo@1` / 邮箱），后面必须是 1~6 位数字且
 * 不紧跟字母数字下划线（`@1a` 不算）。`文本 @1 看下` / 行首 `@1` 都算。
 */
export interface TaskMentionToken {
    readonly number: number;
    /** 整段记号文本（`@1`） */
    readonly text: string;
    /** 在原文里的起始下标 */
    readonly index: number;
}

export function taskMentionTokensOf(text: string): TaskMentionToken[] {
    const out: TaskMentionToken[] = [];
    for (const match of text.matchAll(/(^|[^A-Za-z0-9_.@])@(\d{1,6})(?![0-9A-Za-z_])/g)) {
        const raw = match[2] ?? '';
        const number = Number(raw);
        if (!Number.isFinite(number)) continue;
        const index = (match.index ?? 0) + (match[1] ?? '').length;
        out.push({ number, text: `@${raw}`, index });
    }
    return out;
}

/**
 * 找出文本里被 @ 的名字。
 *   · `@all` 原样返回，由调用方决定怎么解释（人 → 全员；bot → 忽略）
 *   · 只取一段不含空白和 @ 的连续字符；两端常见标点自动剥掉
 */
export function mentionsOf(text: string): string[] {
    const out: string[] = [];
    for (const match of text.matchAll(/@([^\s@]+)/g)) {
        const raw = match[1] ?? '';
        const name = raw.replace(/[，。！？、；：,.!?;:）)】\]]+$/u, '');
        if (name !== '') out.push(name);
    }
    return out;
}
