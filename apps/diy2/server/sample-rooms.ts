// server/sample-rooms.ts —— diy2 的**示例容器**定义 + 种入逻辑（一份实现，两处消费）。
//
// ⚠️ **启动路径不 import 这个文件**（2026-11-29 用户裁）。消费方只有两个：
//   1. `scripts/seed-diy2-sample.mts`（`./sha.sh seed`）—— 开发数据根
//   2. `apps/diy2/tests/rpc.test.ts` —— 测试要一个 task 房间当 fixture
// 它放在 server/ 只是因为类型检查要文件在 `tsconfig` 的 include 里（scripts/ 不在），
// 不代表它可以被 app.ts / index.ts / dev.ts 引用。
//
// 为什么不再由启动路径种：app.ts 的 seed() 原先写死这三个常量、并在**每次启动**把它们
// saveRoom 回去 —— 用户删掉的示例房间重启就复活。示例 / 测试数据只该是开发材料。
//
// 语义（与 diy-app 的 `diy seed run` 同口径）：
//   · 幂等：已存在的容器一律不动（不覆盖 data、不重置状态）—— 重复跑 = 无副作用
//   · 只碰这三个 id：不遍历、不改库里的真房间
//   · 缺角色时补一个默认角色：房间成员是「类型级角色派生」的（`membersOfType`），
//     没有该类型的角色 = 零成员 = 发消息没人应答

import { newEntityId, type Store } from '@diy-agent/entity-runtime';
import { membersOfType, type BotProfile, type Room } from '@diy-agent/protocol';

/** 三个示例容器：与删掉之前 `seed()` 里那三个常量逐字相同（id 固定，幂等靠它） */
export const SAMPLE_ROOMS: readonly Room[] = [
    {
        id: 'proj:diy',
        type: 'project',
        data: { name: 'diy', dir: '~/git/diy/diy' },
        members: [],
    },
    {
        id: 'proj:cops',
        type: 'project',
        data: { name: 'cops', dir: '~/git/cops' },
        members: [],
    },
    {
        id: 'task:t-001',
        type: 'task',
        data: { title: '任务树与多会话', dir: '~/git/diy/diy', projectId: 'proj:diy', status: 'open' },
        members: [],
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
function ensureTypeRole(store: Store, type: string, created: string[], modelKey: string | null): void {
    if (membersOfType(store.listBotProfiles(), type).length > 0) return;
    const now = Date.now();
    const role: BotProfile = {
        id: newEntityId(),
        type,
        name: `${type} 助手`,
        color: '#9ca3af',
        instructions: '',
        // 只加 modelKey；`primary` 在 main 上已被移出这个函数（角色主位由 role 表自己的规则决定）
        modelKey,
        reasoningEffort: null,
        createdAt: now,
        updatedAt: now,
    };
    store.upsertBotProfile(role);
    created.push(role.name);
}

/** 把示例容器种进 store（幂等；`force` = 已存在的也覆盖 data） */
export function seedSampleRooms(
    store: Store,
    /**
     * `modelKey`：新补出来的角色用什么模型。
     *
     * 为什么要有：以前写死 `null`，于是 `./sha.sh seed` 出来的数据根里**每个角色都没有模型**
     * —— UI 上「默认模型」是空的，看起来像「没配模型」（model.yaml 其实在，只是没人引用它）。
     * 由调用方从 model.yaml 里挑一个可用模型传进来（挑法见 `scripts/seed-diy2-sample.mts`）；
     * 不传 = 保持 null（测试不需要真模型）。
     */
    options: { force?: boolean; modelKey?: string | null } = {},
): SeedSampleResult {
    const modelKey = options.modelKey ?? null;
    const force = options.force === true;
    const result: SeedSampleResult = { created: [], replaced: [], kept: [], roles: [] };
    const existing = new Set(store.listRooms().map((room) => room.id));

    for (const sample of SAMPLE_ROOMS) {
        ensureTypeRole(store, sample.type, result.roles, modelKey);
        const members = membersOfType(store.listBotProfiles(), sample.type);
        const spec: Room = { ...sample, members };
        if (existing.has(sample.id) && !force) {
            // 已存在：成员表仍按派生结果对齐（老库里可能留着已合并掉的陈旧 bot 行）
            store.setMembers(spec.id, members);
            result.kept.push(sample.id);
            continue;
        }
        store.saveRoom(spec);
        store.setMembers(spec.id, members);
        (existing.has(sample.id) ? result.replaced : result.created).push(sample.id);
    }
    return result;
}
