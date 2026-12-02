// bot-identities.ts —— 房间身份表：profile + 领域实例（`bots` 表）。
//
// 为什么要两段并存（2026-11-29）：
//   · profile id —— 老库还没跑 028、或角色页直接拿 profile 当成员时用
//   · 实例 id `bot-<领域>` —— 028 之后房间成员的默认口径
//
// `RoomActor.members()` 拿 `spec.members[].botId` 在这张表里反查；少了实例那一半，
// 所有成员都会被过滤掉（症状：`room has no bot`）。实例只换 identity：名字 / 颜色 /
// 人格 / 模型仍从它的出生模板继承（`botOfInstance`）。

import { botOfInstance, botOfProfile } from '@diy-agent/protocol';
import type { Bot, Store } from '@diy-agent/entity-runtime';

/**
 * 现算身份表（不做缓存）：角色改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（角色十几个、实例几十个），每次成员解析多一条小查询可以接受。
 */
export function botIdentitiesOf(store: Store): Bot[] {
    const profiles = store.listBotProfiles();
    const identities = profiles.map((role) => botOfProfile(role, store.getBotProfileDefaults(role.type)));
    const byProfile = new Map(profiles.map((role) => [role.id, role]));
    for (const bot of store.listBots()) {
        const profile = byProfile.get(bot.profileId);
        if (profile === undefined) continue;
        const identity = botOfInstance(profile, bot.id, store.getBotProfileDefaults(profile.type), bot.domainId);
        // 工作流步骤 bot（2026-12-02 用户：「botname 应该和节点名同步，而不是都叫任务助手」——
        // 而且**上下文也要一致**，否则模型会自称任务助手、把别人喊成任务助手）：
        // 它的 domain 是 `<runId>:<stepId>`，名字取步骤名；人格换成「这一步的职责」，
        // 不再沿用任务那个「任务视角：…」的 persona。
        if (bot.domainType === 'workflow-step') {
            const [runId = '', stepId = ''] = (bot.domainId ?? '').split(':');
            if (stepId !== '') {
                const run = store.workflowRunOf(runId);
                const step = run?.steps.find((item) => item.id === stepId);
                const duty = step?.instruction.trim() ?? '';
                identities.push({
                    ...identity,
                    name: stepId,
                    persona:
                        `你是工作流运行 ${runId} 里的第 ${stepId} 步，只负责这一步。` +
                        (duty === '' ? '' : `\n本步职责：${duty}`),
                });
                continue;
            }
        }
        identities.push(identity);
    }
    return identities;
}
