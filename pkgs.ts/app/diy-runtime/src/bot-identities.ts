// bot-identities.ts —— 房间身份表（2026-12-09 重写）。
//
// ## 现在只有一层
//
// 以前是「profile（出生模板）+ 领域实例」两层，房间成员拿实例 id 去模板里反查名字 / 颜色 /
// 人格 / 模型。`bot_profiles` 删掉之后只剩 `bots` 一行：颜色 / 人格 / 模型都在行上，
// 名字现算，不存。
//
// ## 名字：**本 chat 里就叫 bot**
//
// 用户 2026-12-09：「名字在本 chat 统一为 bot，相对其他 chat 就是实体名比如任务名，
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
import type { Bot, Chat } from '@diy-agent/protocol';

/** 容器自己持有的名字（Chat 没有 name：任务在 `data.title`、项目在 `data.name`） */
function chatLabel(chat: Chat | undefined): string {
    if (chat === undefined) return '';
    const title = chat.data['title'];
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    const name = chat.data['name'];
    if (typeof name === 'string' && name.trim() !== '') return name.trim();
    return '';
}

/**
 * 现算身份表（不做缓存）：改名 / 新建实例都该立刻可见，缓存反而要维护失效点。
 * 行数很少（实例几十个），每次成员解析多一条小查询可以接受。
 */
/** bot 行里身份表要读的字段（与 entity-runtime 的 `BotRow` 同形；不引包类型免得多开出口） */
export interface BotSourceRow {
    readonly id: string;
    readonly domainType: string;
    readonly domainId?: string;
    readonly modelKey?: string;
    readonly color?: string;
    readonly instructions?: string;
    readonly reasoningEffort?: string;
}

/** 租约里名字要用的两列（worker bot → 它领的 Work） */
export interface WorkerLeaseLite {
    readonly workerBotId: string;
    readonly workId: string;
}

/** Work 名册里名字要用的两列 */
export interface WorkNumberLite {
    readonly id: string;
    readonly number: number;
}

/**
 * 只需要「列房间 / 列 bot / 租约与 Work 名册」（同步 Store 与异步 AsyncStore 都吃；u11）。
 * 后两个可选：老测试 / 最小桩可以不给 —— 那时 worker bot 的名字退回出厂简称 `worker`。
 */
export interface BotIdentityStore {
    listChats(): Chat[] | Promise<Chat[]>;
    listBots(): readonly BotSourceRow[] | Promise<readonly BotSourceRow[]>;
    listWorkerLeases?(): readonly WorkerLeaseLite[] | Promise<readonly WorkerLeaseLite[]>;
    listWorks?(): readonly WorkNumberLite[] | Promise<readonly WorkNumberLite[]>;
}

export async function botIdentitiesOf(store: BotIdentityStore): Promise<Bot[]> {
    const [chatRows, botRows, leaseRows, taskRows] = await Promise.all([
        store.listChats(),
        store.listBots(),
        store.listWorkerLeases?.() ?? Promise.resolve([]),
        store.listWorks?.() ?? Promise.resolve([]),
    ]);
    const chats = new Map(chatRows.map((chat) => [chat.id, chat] as const));
    // worker bot 的名字 = `#<Work 编号>`（用户 2026-12-29：子 bot 全叫 `bot` 分不清谁是谁，把 number 加上）。
    // 名字现算不存：Work 改名 / 换号都该立刻可见。
    const taskNumbers = new Map(taskRows.map((task) => [task.id, task.number] as const));
    const workNumberOfBot = new Map<string, number>();
    for (const lease of leaseRows) {
        const number = taskNumbers.get(lease.workId);
        if (number !== undefined) workNumberOfBot.set(lease.workerBotId, number);
    }
    return botRows.map((row) => {
        const fallback = defaultBotTraitsOf(row.domainType);
        // 阶段 bot 的 domainId 是 `${runId}:${stageId}`，不是一个房间 ⇒ 取不到名字，退成 `bot`；
        // 内置 / 插件房间（如「页面助手」）没有域表、 Chat.data 为空 ⇒ 退到该类型的出厂简称；
        // 全局助手（domainId 空）没有房间可依附，用该类型的出厂简称（「助手」）而不是 `bot`；
        // worker bot 依附的 worker 会话不进 listChats ⇒ 名字取它领的 Work 编号（`#247`），没有租约退回 `worker`。
        const chat = row.domainId === undefined ? undefined : chats.get(row.domainId);
        const fromChat = chatLabel(chat);
        const workerNumber = row.domainType === 'worker' ? workNumberOfBot.get(row.id) : undefined;
        const name =
            fromChat !== ''
                ? fromChat
                : workerNumber !== undefined
                  ? `#${String(workerNumber)}`
                  : row.domainType === 'worker'
                    ? fallback.label
                    : chat === undefined
                      ? row.domainType === 'global'
                          ? fallback.label
                          : 'bot'
                      : fallback.label;
        return botOf(row, name, fallback);
    });
}
