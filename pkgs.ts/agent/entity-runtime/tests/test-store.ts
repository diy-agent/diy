// test-store.ts —— 测试用的 `openStore`：多一个已经建好的项目。
//
// 2026-12-02 起 `tasks.project_id` 是硬约束（没有项目就不成一个任务，见
// `039-task-project-required`）—— 测试里那些「随手建个任务」的用例也得有个项目挂。
// 与其在 130 多处用例里各写一遍建项目，不如把这份前置收进一个 helper：
//   · 测试真正关心的东西（会话 / 投递 / 账本）不以项目为变量；
//   · 需要测「没归属会怎样」的用例，自己传一个别的 id 或直接调 store。

import { openStore } from '../src/db';
import type { Store } from '../src/db';

/** 测试里的默认项目：所有用例共用同一个 id，断言时能直接引用 */
export const TEST_PROJECT_ID = 'proj:test';

export function openTestStore(file = ':memory:'): Store {
    const store = openStore(file);
    if (store.projectOf(TEST_PROJECT_ID) === undefined) {
        store.saveProject({ id: TEST_PROJECT_ID, name: '测试项目', workspace: null, createdAt: 0 });
    }
    return store;
}

/**
 * 往 `bots` 表塞一行（2026-12-09：出生模板 `bot_profiles` 已删，测试也不再需要先建模板）。
 *
 * 名字 / 颜色 / 人格 / 模型都是这一行的字段 —— 名字仍然「不存」（真源在依附对象上），
 * 但测试直接写死一个显示名更省事，`botIdentitiesOf` 那条路另有测试盯着。
 */
export function seedBot(
    store: Store,
    bot: {
        id: string;
        type?: string;
        domainId?: string;
        color?: string;
        instructions?: string;
        modelKey?: string | null;
        reasoningEffort?: string | null;
        deletedAt?: number | null;
    },
): void {
    // 身份行（2026-12-10，u235 步 E）：`bots.id` 是外键到 `entities` 的，先建它
    // u238：身份行的 type 取**领域类型**（与 `ensureBot` 同口径；「它是 bot」由 bots 表那一行表达）
    store.db
        .prepare('INSERT OR IGNORE INTO entities (id, type, created_at) VALUES (?,?,0)')
        .run(bot.id, bot.type ?? 'project');
    store.db
        .prepare(
            'INSERT OR REPLACE INTO bots (id, type, created_at, model_key, deleted_at, color, instructions, reasoning_effort) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
            bot.id,
            bot.type ?? 'project',
            0,
            bot.modelKey === undefined || bot.modelKey === '' ? null : bot.modelKey,
            bot.deletedAt ?? null,
            bot.color ?? '#000',
            bot.instructions ?? '',
            bot.reasoningEffort ?? null,
        );
}
