// server/sample-chats.ts —— diy 的**示例容器**定义 + 种入逻辑（一份实现，两处消费）。
//
// ⚠️ **启动路径不 import 这个文件**（2026-11-29 用户裁）。消费方只有两个：
//   1. `scripts/seed-diy-sample.mts`（`./sha.sh seed`）—— 开发数据根
//   2. `apps/diy/tests/rpc.test.ts` —— 测试要一个 task 房间当 fixture
// 它放在 server/ 只是因为类型检查要文件在 `tsconfig` 的 include 里（scripts/ 不在），
// 不代表它可以被 app.ts / index.ts / dev.ts 引用。
//
// 为什么不再由启动路径种：app.ts 的 seed() 原先写死这三个常量、并在**每次启动**把它们
// saveChat 回去 —— 用户删掉的示例房间重启就复活。示例 / 测试数据只该是开发材料。
//
// 语义（沿用已删除的 `diy seed run` 口径）：
//   · 幂等：已存在的容器一律不动（不覆盖 data、不重置状态）—— 重复跑 = 无副作用
//   · 只碰这三个 id：不遍历、不改库里的真房间
//   · 缺角色时补一个默认角色：房间成员是「类型级角色派生」的（`membersOfType`），
//     没有该类型的角色 = 零成员 = 发消息没人应答

import { type Store } from '@diy-agent/entity-runtime';
import type { Chat } from '@diy-agent/protocol';

/** 三个示例容器：与删掉之前 `seed()` 里那三个常量逐字相同（id 固定，幂等靠它） */
export const SAMPLE_CHATS: readonly Chat[] = [
    {
        id: 'proj:diy',
        type: 'project',
        data: { name: 'diy', dir: '~/git/diy/diy' },
        botId: '',
    },
    {
        id: 'proj:notes',
        type: 'project',
        data: { name: 'notes', dir: '~/git/notes' },
        botId: '',
    },
    {
        id: 'task:t-001',
        type: 'task',
        data: { title: '任务树与多会话', dir: '~/git/diy/diy', projectId: 'proj:diy', status: 'open' },
        botId: '',
    },
];

export interface SeedSampleResult {
    /** 原本不存在、这次种进去的 */
    created: string[];
    /** 已存在、按 --force 覆盖了 data 的 */
    replaced: string[];
    /** 已存在、原样不动的 */
    kept: string[];
    /** 这次补出来的角色（`<type> 助手`） */
    roles: string[];
}

/**
 * 某类型没有角色 ⇒ 补一个（与 app.ts 启动装配里的「孤儿类型兜底」同口径）。
 *
 * 为什么必须有：成员 = `membersOfType(角色表, type)`，是**派生**的。空库里先种房间而不补角色，
 * 那三个房间就是零成员 —— 打开就有房间、发消息没人应答，比没有房间更难解释。
 */

/** 把示例容器种进 store（幂等；`force` = 已存在的也覆盖 data） */
export function seedSampleChats(store: Store, options: { force?: boolean } = {}): SeedSampleResult {
    const force = options.force === true;
    const result: SeedSampleResult = { created: [], replaced: [], kept: [], roles: [] };
    const existing = new Set([
        ...store.listChats().map((chat) => chat.id),
        ...store.listWorks().map((task) => task.id),
    ]);

    for (const sample of SAMPLE_CHATS) {
        // 批 11 / u43：Work（task）没有自己的 bot / 房间 —— dir bot 房 = 所属项目的 project 房；
        // 只有 project / 内置房才 ensureBot（task bot 已退场）
        if (existing.has(sample.id) && !force) {
            // 已存在：什么都不写 —— 成员是 `bots.domain_id` 派生的（2026-12-10 起没有成员表）
            if (sample.type !== 'task') store.ensureBot(sample.type, sample.id);
            result.kept.push(sample.id);
            continue;
        }
        if (sample.type === 'task') {
            store.saveChat(sample);
        } else {
            // project bot 必须绑定目录（迁移 156）：先落项目行（dir），ensureBot 才读得到 root_dir
            if (sample.type === 'project') store.saveChat({ ...sample, botId: '' });
            store.ensureBot(sample.type, sample.id);
        }
        if (sample.type === 'task') {
            // Work.owner_bot_id = 所属项目的 dir bot（与新 works.create 同一口径）
            const projectId = typeof sample.data['projectId'] === 'string' ? sample.data['projectId'] : '';
            const owner = store.listBots().find((bot) => bot.domainId === projectId);
            const task = store.workOf(sample.id);
            if (owner !== undefined && task !== undefined && (task.ownerBotId ?? null) !== owner.id) {
                store.saveWork({ ...task, ownerBotId: owner.id, updatedAt: Date.now() });
            }
        }
        (existing.has(sample.id) ? result.replaced : result.created).push(sample.id);
    }
    return result;
}
