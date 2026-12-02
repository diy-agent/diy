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
import type { Bot, Room, Store } from '@diy-agent/entity-runtime';

/** 容器自己持有的名字（Room 没有 name：任务在 `data.title`、项目在 `data.name`） */
function roomLabel(room: Room | undefined): string {
    if (room === undefined) return '';
    const title = room.data['title'];
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    const name = room.data['name'];
    if (typeof name === 'string' && name.trim() !== '') return name.trim();
    return '';
}

/**
 * 实例 bot 的显示名：**从依附对象派生**，不来自模板（用户 2026-12-02：
 * 「bot 本身不应该有 name 字段，name 属于依附的对象 —— 任务 bot 依附任务名，
 * 工作流 bot 依附工作流和步骤」）。
 *
 * 为什么必须派生而不是存一份：存了就永远是出生那一刻的快照 —— 任务改名、工作流换标题，
 * bot 还叫旧名字，历史消息与 session 里的自称跟着一起错。
 *
 * 派生规则：
 *   · task         → 任务标题
 *   · project      → 项目名
 *   · workflow-step→ `<工作流标题> · <步骤名>`
 *   · 无归属       → 出生模板名（全局助手 / 老数据兜底）
 */
function derivedName(
    bot: { readonly domainType: string; readonly domainId?: string },
    rooms: readonly Room[],
    runRoomLabel: (runId: string) => string,
): string {
    const steps = (bot.domainId ?? '').split(':');
    if (bot.domainType === 'workflow-step') {
        const stepId = steps.slice(1).join(':');
        if (stepId !== '') {
            const title = runRoomLabel(steps[0] ?? '');
            return title === '' ? stepId : `${title} · ${stepId}`;
        }
    }
    const own = rooms.find((room) => room.id === bot.domainId);
    return roomLabel(own);
}

/**
 * 现算身份表（不做缓存）：角色改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（角色十几个、实例几十个），每次成员解析多一条小查询可以接受。
 */
export function botIdentitiesOf(store: Store): Bot[] {
    const profiles = store.listBotProfiles();
    const identities = profiles.map((role) => botOfProfile(role, store.getBotProfileDefaults(role.type)));
    const byProfile = new Map(profiles.map((role) => [role.id, role]));
    const rooms = store.listRooms();
    /**
     * 步骤 bot 名字的前缀：这段工作流**是什么事**（启动时那句话 / 从目标起时的目标名）。
     *
     * 不用 room 的 title（它已经带 `· 模板名`，再拼步骤会变成三段长名）；
     * 也不要"工作流 · 步骤"里的字面「工作流」——界面上一排都叫「工作流 · dev」就分不出谁是谁。
     */
    const runRoomLabel = (runId: string): string => {
        const run = store.workflowRunOf(runId);
        if (run === undefined) return '';
        const speech = (run.speech ?? '').trim();
        const label =
            speech !== ''
                ? speech
                : run.goalId === null
                  ? ''
                  : (store.unitOf(run.taskId, run.goalId)?.title ?? '');
        return label.length > 16 ? `${label.slice(0, 16)}…` : label;
    };
    for (const bot of store.listBots()) {
        const profile = byProfile.get(bot.profileId);
        if (profile === undefined) continue;
        const identity = botOfInstance(profile, bot.id, store.getBotProfileDefaults(profile.type), bot.domainId);
        const name = derivedName(bot, rooms, runRoomLabel) || profile.name;
        // 工作流步骤 bot：人格也换成「这一步的职责」，不沿用任务那个「任务视角：…」
        // （2026-12-02 用户：「上下文也需要一致，不然 bot 会无法识别或称呼混乱」）
        if (bot.domainType === 'workflow-step') {
            const [runId = '', stepId = ''] = (bot.domainId ?? '').split(':');
            const run = store.workflowRunOf(runId);
            const step = run?.steps.find((item) => item.id === stepId);
            const duty = step?.instruction.trim() ?? '';
            identities.push({
                ...identity,
                name,
                persona:
                    `你是工作流运行 ${runId} 里的第 ${stepId} 步，只负责这一步。` +
                    (duty === '' ? '' : `\n本步职责：${duty}`),
            });
            continue;
        }
        identities.push({ ...identity, name });
    }
    return identities;
}
