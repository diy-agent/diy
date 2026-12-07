import type { Migration } from './types.js';

/**
 * `flow_specs` —— 可编辑的流程定义（2026-12-06，u150/u151）。
 *
 * ## 为什么需要这张表，以及它和 `flow_runs.stages` 的关系
 *
 * 用户 2026-12-06 的区分：
 *   > 「不是模版，应该叫 spec，模版的意思是套出来就和模版没关系了」
 *
 * 所以：
 *   · **spec** = 可编辑的定义，改它**不影响任何已在跑的 run**；
 *   · **run.stages** = 启动那一刻的快照，引擎推进只认它。
 *
 * 快照要留着，理由不是「懒得改」，而是**给调试留空间**：
 * 改一下 spec、改错了，现有流程完全不受影响；改对了再显式「推送」给别人。
 * 如果改成引用语义，改 spec 会位移阶段下标 —— 而 `snapshotOf()` 判「这一阶段做完了吗」
 * 用的是「下标在 current 之前 或 已 passed」，位移会让已完成阶段显示成没做。
 *
 * ## 为什么不在代码常量上改
 *
 * `BUILTIN_FLOWS` 是代码常量，改流程 = 改代码 + 重构建。spec 要能被人改，
 * 就必须落在库里（这也是 051 删掉 `workflow_templates` 之后空出来的位置）。
 *
 * ## 两个内置 spec 仍然来自代码
 *
 * 表里只存**改过的/新建的** spec；读的时候先查表、查不到回落 `BUILTIN_FLOWS`。
 * 这样出厂就有 dev-review / dev-review-pr 可用，而改了之后以库里的为准。
 */
export const migration: Migration = {
    id: 'flow-specs',
    title: 'flow_specs（可编辑的流程定义）',
    plan: {
        from: '流程定义 = 代码常量 BUILTIN_FLOWS',
        to: '流程定义 = 库里可编辑的 spec（改它不影响在跑的 run，靠推送生效）',
        note: '表里只存改过的；查不到回落内置常量',
    },
    done: (rt) => {
        const row = rt.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='flow_specs'")
            .get() as { name?: string } | undefined;
        return row?.name === 'flow_specs';
    },
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS flow_specs (
                -- spec 的标识（起 run 时写进 flow_runs.template_id；沿用旧名以免再迁一次列）
                id TEXT PRIMARY KEY,
                -- 显示名（模板选择器上用）
                name TEXT NOT NULL,
                -- 阶段序列 JSON：[{ id, name, actor, advance, instruction? }]
                stages TEXT NOT NULL,
                -- 内置的不能改名/删（但可以改阶段：那是「以库里为准」的意义）
                builtin INTEGER NOT NULL DEFAULT 0,
                -- 版本号：每次保存 +1。推送时用它比对「别人是不是已经是最新的」
                version INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `);
    },
};
