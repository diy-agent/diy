// test-store.ts —— 测试用的 `openStore`：多一个已经建好的项目。
//
// 2026-12-02 起 `tasks.project_id` 是硬约束（没有项目就不成一个任务，见
// `039-task-project-required`）—— 测试里那些「随手建个任务」的用例也得有个项目挂。
// 与其在 130 多处用例里各写一遍建项目，不如把这份前置收进一个 helper：
//   · 测试真正关心的东西（会话 / 投递 / 账本）不以项目为变量；
//   · 需要测「没归属会怎样」的用例，自己传一个别的 id 或直接调 store。

import { openStore } from '../src/db';
import type { OpenStoreOptions, Store } from '../src/db';

/** 测试里的默认项目：所有用例共用同一个 id，断言时能直接引用 */
export const TEST_PROJECT_ID = 'proj:test';

export function openTestStore(file = ':memory:', options: OpenStoreOptions = {}): Store {
    const store = openStore(file, options);
    if (store.projectOf(TEST_PROJECT_ID) === undefined) {
        store.saveProject({ id: TEST_PROJECT_ID, name: '测试项目', dir: '/tmp/test-project', createdAt: 0 });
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
        /** project bot 必填非空（迁移 156）；缺省给测试目录 */
        rootDir?: string | null;
    },
): void {
    // 身份表 2026-12-11（u249）删了：不再先插 `entities`，`bots` 一行既说「它是 bot」
    // 也说「它的领域类型是什么」（`bots.type`）
    const type = bot.type ?? 'project';
    const rootDir = bot.rootDir !== undefined ? bot.rootDir : type === 'project' ? '/tmp/test-project' : null;
    store.db
        .prepare(
            'INSERT OR REPLACE INTO agent_bots (id, type, domain_id, model_key, deleted_at, color, instructions, reasoning_effort, root_dir) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(
            bot.id,
            type,
            bot.domainId ?? null,
            bot.modelKey === undefined || bot.modelKey === '' ? null : bot.modelKey,
            bot.deletedAt ?? null,
            bot.color ?? '#000',
            bot.instructions ?? '',
            bot.reasoningEffort ?? null,
            rootDir,
        );
}

/**
 * 事件流的行数：2026-12-12（u254）起**停写**，迁移 101（u271）起**表也删了**。
 *
 * 所以「一条都没有」的最强判据是表不存在 —— 老库重放场景下表可能还在，那时按行数算。
 * 守卫用例（`events-frozen` / `db.test`）本就只想钉「别再往事件流里写」。
 */
export function eventsRowCount(store: Store): number {
    const exists = store.db
        .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = 'events'")
        .get();
    if (exists === undefined) return 0;
    return Number((store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n);
}
