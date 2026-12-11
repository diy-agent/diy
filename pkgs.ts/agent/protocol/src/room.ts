// room.ts —— 房间的**纯函数**：成员解析、模型/人格继承、@ 解析。
//
// 这里是唯一的实现点：后端路由、前端补全、UI 文案都从这里取，不再各写一份。

import type { Bot, Room, RoomLike, RoomMember } from './types';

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
 * 会议（meeting-room）以后要多成员，那时应该走成员名单显式覆盖，不是把这里改回去。
 */
/**
 * 实例 id → profile：**botId 语义切换期的唯一反查口**。
 *
 * 现在 `room.members[].botId` 仍是 profile id，直接从 profiles 里就能找到；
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
        ...(row.domainId === undefined ? {} : { homeRoomId: row.domainId }),
    };
}

// ── 成员 ──────────────────────────────────────────────────────

export function membersOf(room: RoomLike): readonly RoomMember[] {
    return room.members;
}

export function memberOf(room: RoomLike, botId: string): RoomMember | undefined {
    return room.members.find((member) => member.botId === botId);
}

/**
 * 默认应答者：**房间里唯一的那个 bot**。
 *
 * 2026-11-30 删掉 `primary_flag` 之后不再有「主/次」—— 一个房间只有自己的 bot，
 * 没人被 @ 时就是它答。会议等多成员场景属于 `meeting-room`，那时应答由 @ 决定，
 * 不靠「谁被标成主」。
 */
export function answeringMemberOf(room: RoomLike): RoomMember | undefined {
    return room.members[0];
}

/** 成员 id 列表（保持声明顺序） */
export function botIdsOf(room: RoomLike): string[] {
    return room.members.map((member) => member.botId);
}

/** 房间里的 bot（过滤掉已被删除的身份） */
export function botsOf(room: RoomLike, bots: Record<string, Bot>): Bot[] {
    return room.members.map((member) => bots[member.botId]).filter((bot): bot is Bot => bot !== undefined);
}

// ── 继承：成员 > 房间 > bot 自己 ────────────────────────────────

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

export function effectivePersonaOf(room: RoomLike, bot: Bot): string {
    return memberOf(room, bot.id)?.persona ?? bot.persona;
}

/** 把成员的人格覆盖套到身份上，得到一个"在这个房间里"的 bot（模型不再按房间覆盖） */
export function inRoom(room: RoomLike, bot: Bot): Bot {
    return {
        ...bot,
        persona: effectivePersonaOf(room, bot),
    };
}

// ── @ 解析（唯一实现）──────────────────────────────────────────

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
