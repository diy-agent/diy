// bot-identities.ts —— 房间身份表（2026-12-09 重写）。
//
// ## 现在只有一层
//
// 以前是「profile（出生模板）+ 领域实例」两层，房间成员拿实例 id 去模板里反查名字 / 颜色 /
// 人格 / 模型。`bot_profiles` 删掉之后只剩 `bots` 一行：颜色 / 人格 / 模型都在行上，
// 名字现算，不存。
//
// ## 名字：**本 room 里就叫 bot**
//
// 用户 2026-12-09：「名字在本 room 统一为 bot，相对其他 room 就是实体名比如任务名，
// 当前只有 dm 私聊，本质上已经不需要 botname」。
//
// 所以这里返回的 `name` 是**从外面看**的那个名字（任务名 / 项目名），用来在侧栏、跨房间
// 引用里认人；房间里只有一个 bot，读起来就是「bot」。没有可依附的对象时（阶段 bot、
// 老数据）退成 `bot` —— 不再有「阶段助手 / 全局助手」这类为区分而生的假名字。
//
// 为什么不存：存了就永远是创建那一刻的快照 —— 任务改名、工作流换标题，bot 还叫旧名，
// 历史消息与 session 里的自称跟着一起错（用户 2026-12-02 的原话：「name 属于依附的对象」）。

import { botOf } from '@diy-agent/protocol';
import { defaultBotTraitsOf } from '@diy-agent/entity-runtime';
import type { Store } from '@diy-agent/entity-runtime';
import type { Bot, Chat } from '@diy-agent/protocol';

/** 容器自己持有的名字（Chat 没有 name：任务在 `data.title`、项目在 `data.name`） */
function roomLabel(room: Chat | undefined): string {
    if (room === undefined) return '';
    const title = room.data['title'];
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    const name = room.data['name'];
    if (typeof name === 'string' && name.trim() !== '') return name.trim();
    return '';
}

/**
 * 现算身份表（不做缓存）：改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（实例几十个），每次成员解析多一条小查询可以接受。
 */
export function botIdentitiesOf(store: Store): Bot[] {
    const chats = new Map(store.listChats().map((room) => [room.id, room] as const));
    return store.listBots().map((row) => {
        const fallback = defaultBotTraitsOf(row.domainType);
        // 阶段 bot 的 domainId 是 `${runId}:${stageId}`，不是一个房间 ⇒ 取不到名字，退成 `bot`
        const name = roomLabel(chats.get(row.domainId ?? '')) || 'bot';
        return botOf(row, name, fallback);
    });
}
