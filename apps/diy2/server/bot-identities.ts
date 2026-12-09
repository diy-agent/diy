// bot-identities.ts —— 房间身份表：profile + 领域实例（`bots` 表）。
//
// 为什么要两段并存（2026-11-29）：
//   · profile id —— 老库还没跑 028、或角色页直接拿 profile 当成员时用
//   · 实例 id `bot-<领域>` —— 028 之后房间成员的默认口径
//
// `RoomActor.members()` 拿 `spec.members[].botId` 在这张表里反查；少了实例那一半，
// 所有成员都会被过滤掉（症状：`room has no bot`）。实例只换 identity：名字 / 颜色 /
// 人格 / 模型仍从它的出生模板继承（`botOfInstance`）。

import { botOf } from '@diy-agent/protocol';
import { defaultBotTraitsOf } from '@diy-agent/entity-runtime';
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
 *   · workflow-step→ **只取步骤名**（`dev` / `review`：2026-12-03 用户裁 ——
 *     之前是「<工作流标题> · dev」，标题一长就成了 `修改输入框和标题栏的'后台任务'… · dev`，
 *     消息作者、@ 补全、回执全被这串字撑满。区分哪次运行靠消息上的工作流归属标签）
 *   · 无归属       → 出生模板名（全局助手 / 老数据兜底）
 */
function derivedName(
    bot: { readonly domainType: string; readonly domainId?: string },
    rooms: readonly Room[],
): string {
    /*
     * 阶段 bot 的名字**不能**在这里派生（2026-12-05 用户：「@ 需要的是 bot 的名字，即 node 名字，
     * 要和节点显示的名字一样」）。原来这里返回 domainId 的后半段（`dev`/`review`），于是
     * @ 列表里是英文 id、节点上是「实现」—— 两套名字，@ 永远匹配不上。
     * 现在走 fallback：`profile.name`，而每个阶段一个 profile，名字就是节点名。
     */
    const own = rooms.find((room) => room.id === bot.domainId);
    return roomLabel(own);
}

/**
 * 现算身份表（不做缓存）：改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（实例几十个），每次成员解析多一条小查询可以接受。
 *
 * **2026-12-09 起没有出生模板了**：身份直接从 `bots` 那一行来（颜色 / 人格 / 模型都在行上），
 * 名字仍然现算 —— 任务 / 项目 bot 从依附对象取，阶段 bot 从它那次 run 的 `stages` 取。
 */
export function botIdentitiesOf(store: Store): Bot[] {
    const rooms = store.listRooms();
    return store.listBots().map((row) => {
        const fallback = defaultBotTraitsOf(row.domainType);
        if (row.domainType === 'flow-stage') {
            // 阶段 bot 的 domainId 是 `${runId}:${stageId}`，不是房间 —— 名字与人设得从
            // 那次 run 的 stages 快照里取（见 `Store.flowStageTraitsOf` 的说明）
            const stage = store.flowStageTraitsOf(row.domainId ?? '');
            return botOf(
                row,
                stage?.name ?? row.domainId ?? row.id,
                { color: fallback.color, instructions: stage?.instruction ?? fallback.instructions },
            );
        }
        const name = derivedName(row, rooms) || fallback.label;
        return botOf(row, name, fallback);
    });
}
