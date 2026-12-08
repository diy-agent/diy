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
