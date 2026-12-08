// bot-identities.ts —— 房间身份表：profile + 领域实例（`bots` 表）。
//
// 为什么要两段并存（2026-11-29）：
//   · profile id —— 老库还没跑 028、或角色页直接拿 profile 当成员时用
//   · 实例 id `bot-<领域>` —— 028 之后房间成员的默认口径
//
// `RoomActor.members()` 拿 `spec.members[].botId` 在这张表里反查；少了实例那一半，
// 所有成员都会被过滤掉（症状：`room has no bot`）。实例只换 identity：名字 / 颜色 /
// 人格 / 模型仍从它的出生模板继承（`botOfInstance`）。

import { botOfInstance, botOfProfile, derivedBotNameOf } from '@diy-agent/protocol';
import type { Bot, Room, Store } from '@diy-agent/entity-runtime';





/**
 * 现算身份表（不做缓存）：角色改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（角色十几个、实例几十个），每次成员解析多一条小查询可以接受。
 */
export function botIdentitiesOf(store: Store): Bot[] {
    const profiles = store.listBotProfiles();
    const identities = profiles.map((role) => botOfProfile(role, store.getBotProfileDefaults(role.type)));
    const byProfile = new Map(profiles.map((role) => [role.id, role]));
    const rooms = store.listRooms();
    for (const bot of store.listBots()) {
        const profile = byProfile.get(bot.profileId);
        if (profile === undefined) continue;
        const identity = botOfInstance(profile, bot.id, store.getBotProfileDefaults(profile.type), bot.domainId);
        // 实例级模型覆盖（2026-12-04）：工作流步骤 bot 可以各用各的模型，不跟着 profile 走
        const overridden =
            bot.modelKey === undefined ? identity : { ...identity, modelKey: bot.modelKey };
        /*
         * 名字规则**只有一份**（protocol 的 `derivedBotNameOf`）：前端 `botsOf` 用的是同一个，
         * 两边各写一套就是 2026-12-08「发言人名字不断切换」那个 bug。
         * 空串 = 拿不到依附对象 ⇒ 回落出生模板名。
         */
        const name = derivedBotNameOf(bot, rooms) || profile.name;
        // 工作流步骤 bot：人格也换成「这一步的职责」，不沿用任务那个「任务视角：…」
        // （2026-12-02 用户：「上下文也需要一致，不然 bot 会无法识别或称呼混乱」）
        // 旧模型（workflow-step）的 persona 定制随旧表一起下线（迁移 051）：
        // 老库里可能还留着这类 bot 行，按普通 bot 处理即可。
        identities.push({ ...overridden, name });
    }
    return identities;
}
