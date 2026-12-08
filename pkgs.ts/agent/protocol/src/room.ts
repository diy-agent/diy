// room.ts —— 房间的**纯函数**：成员解析、模型/人格继承、@ 解析。
//
// 这里是唯一的实现点：后端路由、前端补全、UI 文案都从这里取，不再各写一份。

import type { Bot, BotProfile, BotProfileDefaults, Room, RoomMember } from './types';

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
export function profileOfBot(
    bots: readonly { readonly id: string; readonly profileId: string }[],
    profiles: readonly BotProfile[],
    botId: string,
): BotProfile | undefined {
    const direct = profiles.find((profile) => profile.id === botId);
    if (direct !== undefined) return direct;
    const bot = bots.find((item) => item.id === botId);
    return bot === undefined ? undefined : profiles.find((profile) => profile.id === bot.profileId);
}

export function membersOfType(roles: readonly BotProfile[], type: string): RoomMember[] {
    const ofType = roles
        .filter((role) => role.type === type)
        // 没有「主/次」了（2026-11-30 删 primary_flag）：同类型取建得最早的那个当模板
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    const main = ofType[0];
    return main === undefined ? [] : [{ botId: main.id, profileId: main.id }];
}

/** 角色 → 房间里的化身（`persona` / `modelKey` 的落点，唯一转换处） */
export function botOfProfile(role: BotProfile, config?: BotProfileDefaults): Bot {
    return {
        id: role.id,
        name: role.name,
        color: role.color,
        persona: role.instructions,
        // 空串与 null 同义（没填）：先走 bot 的 override，再走类型默认，房间侧靠 `||` 继续往下继承
        modelKey: role.modelKey || config?.modelKey || '',
    };
}

/**
 * 领域实例（`bots` 表一行）→ 房间里的化身：**身份换实例 id，其余照抄出生模板**。
 *
 * 2026-11-29 起房间成员默认是实例 id（`bot-<领域>`），而名字 / 颜色 / 人格 / 模型
 * 仍然只有 profile 上有。少了这一步，`members()` 拿实例 id 去身份表里反查就一个都找不到
 * （症状：`room has no bot`）。老库还没跑 028 时实例为空，退回纯 profile 口径。
 */
export function botOfInstance(
    role: BotProfile,
    instanceId: string,
    config?: BotProfileDefaults,
    /** 归属领域（= 它那个房间的 id）；有了它 UI 才能显示成「任务图标 + 任务名」 */
    domainId?: string,
): Bot {
    return { ...botOfProfile(role, config), id: instanceId, ...(domainId === undefined ? {} : { homeRoomId: domainId }) };
}

/**
 * 实例 bot 的显示名：**从依附对象派生**，不来自出生模板（2026-12-02 用户：
 * 「bot 本身不应该有 name 字段，name 属于依附的对象 —— 任务 bot 依附任务名，
 * 工作流 bot 依附工作流和步骤」）。
 *
 * 为什么必须派生而不是存一份：存了就永远是出生那一刻的快照 —— 任务改名之后 bot 还叫旧名字，
 * 历史消息与 session 里的自称跟着一起错。
 *
 * ## 为什么放在 protocol（2026-12-08 修「发言人名字不断切换」）
 *
 * 这条规则原来**在服务端有、前端没有**：`apps/diy2/server/bot-identities.ts` 用
 * 「依附对象标题」派生，而前端 `store.tsx::botsOf` 用 `profile.name`（出生模板名）。
 * 于是同一个 bot 同一时刻有两个名字 ——
 *
 *   服务端（`derivedName`）→ 任务标题「workflow接续工作」
 *   前端（`botsOf`）      → 模板名「任务树与多会话」
 *
 * 界面 `AuthorName` 优先读前端那份、取不到再回落消息里的 `author.name` 快照，
 * 三套来源混着用，看起来就是「发言人名字不断切换」。
 *
 * 收敛到 protocol 之后两边只剩一份规则：谁要展示 bot 名，就调这个函数。
 *
 * 派生规则：
 *   · task / project → 容器自己的名字（任务标题 / 项目名）
 *   · 拿不到容器    → 返回 `''`（**调用方回落到 `profile.name`**：全局助手 / 老数据兜底）
 *
 * ⚠️ 工作流阶段 bot **不要**走这里：它的名字是节点名（`实现` / `评审`），
 * 来自它自己的 profile（每个阶段一个 profile）。它没有 domainId 指向的房间，
 * 或者指向的是 run 房间 —— 拿房间标题当名字会变成「<工作流标题> · dev」那种长串
 * （2026-12-03 用户裁过：太长了，消息作者 / @ 补全全被撑满）。
 */
export function derivedBotNameOf(
    bot: { readonly domainType: string; readonly domainId?: string },
    rooms: readonly { readonly id: string; readonly data: Record<string, unknown> }[],
): string {
    // 阶段 bot（`domain_type = 'flow-stage'`）：名字由它自己的 profile 说了算
    if (bot.domainType === 'flow-stage') return '';
    const own = rooms.find((room) => room.id === bot.domainId);
    if (own === undefined) return '';
    const title = own.data['title'];
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    const name = own.data['name'];
    if (typeof name === 'string' && name.trim() !== '') return name.trim();
    return '';
}

// ── 成员 ──────────────────────────────────────────────────────

export function membersOf(room: Room): readonly RoomMember[] {
    return room.members;
}

export function memberOf(room: Room, botId: string): RoomMember | undefined {
    return room.members.find((member) => member.botId === botId);
}

/**
 * 默认应答者：**房间里唯一的那个 bot**。
 *
 * 2026-11-30 删掉 `primary_flag` 之后不再有「主/次」—— 一个房间只有自己的 bot，
 * 没人被 @ 时就是它答。会议等多成员场景属于 `meeting-room`，那时应答由 @ 决定，
 * 不靠「谁被标成主」。
 */
export function answeringMemberOf(room: Room): RoomMember | undefined {
    return room.members[0];
}

/** 成员 id 列表（保持声明顺序） */
export function botIdsOf(room: Room): string[] {
    return room.members.map((member) => member.botId);
}

/** 房间里的 bot（过滤掉已被删除的身份） */
export function botsOf(room: Room, bots: Record<string, Bot>): Bot[] {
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

export function effectivePersonaOf(room: Room, bot: Bot): string {
    return memberOf(room, bot.id)?.persona ?? bot.persona;
}

/** 把成员的人格覆盖套到身份上，得到一个"在这个房间里"的 bot（模型不再按房间覆盖） */
export function inRoom(room: Room, bot: Bot): Bot {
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
