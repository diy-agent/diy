import type { Migration } from './types.js';

/**
 * 新表：`task_batches` —— **当前工作包**（2026-12-12 用户定：批次升级成独立实体）。
 *
 * 为什么改（方案见 `docs/plans/2026-12-12-batch-workpack.md`）：`task_units.batch` 只是
 * 一个 TEXT 标签，而批级内容（这批怎么做 / 统一的 todo / 一次验完的 accept / 跨条不变量 /
 * 用哪个 worktree 与 PR）没有落脚处 —— 只能塞进某一条 unit，同一句话在多条里各写一份，
 * 改一处忘一处就漂；模型每轮还要把 plan/todos 读两遍。
 *
 * 两条地基（写死在这里，代码与检查都靠它）：
 *   1. **同一任务最多一条 active**：`task_batches_one_active` 这个部分唯一索引兜底。
 *   2. **引用单向**：批次持有 `requirements`（unit id，有序 = 做的顺序），unit 不存 batch。
 *      踢出 = 从 `requirements` 移走，不搞双向第二处真相。
 *
 * 这一版**只建表**（用户 2026-12-12：「先弄出来数据结构和 UI，数据迁移等不急做」）：
 *   · 老数据里同一 batch 标签的几条**不**自动拼成一批 —— 合成规则一定猜错（谁的 plan 当
 *     批级的？todos 怎么并？）。老 `task_units.plan / accept / todos / batch` 原样留在表里，
 *     代码先不读；删列是后面单独一步。
 */
export const migration: Migration = {
    id: 'batch-workpack',
    title: '新表：task_batches（当前工作包：这批做什么 / 怎么做 / 统一的勾）',
    plan: {
        from: 'task_units.batch 只有标签，批级内容散在各条 requirement 里',
        to: 'task_batches（一任务最多一条 active）+ requirements[] 有序引用 unit',
        note: '只建表与索引：不合成老批次、不删 task_units 的 plan/accept/todos/batch',
        rows: () => 0,
    },
    done: (rt) => rt.hasTable('task_batches'),
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS task_batches (
                task_id      TEXT NOT NULL,
                id           TEXT NOT NULL,
                title        TEXT NOT NULL DEFAULT '',
                -- 这一批是哪几条 unit（JSON 数组，有序 = 做的顺序）
                requirements TEXT NOT NULL DEFAULT '[]',
                -- 批级的做法 / 统一的勾 / 一次验完的场景 / 跨条不变量
                plan         TEXT NOT NULL DEFAULT '',
                todos        TEXT NOT NULL DEFAULT '[]',
                accept       TEXT NOT NULL DEFAULT '',
                invariant    TEXT NOT NULL DEFAULT '',
                -- { worktree, branch, pr }（可空，边做边填）
                git          TEXT NOT NULL DEFAULT '{}',
                status       TEXT NOT NULL DEFAULT 'active',
                created_at   INTEGER NOT NULL,
                closed_at    INTEGER,
                PRIMARY KEY (task_id, id)
            );
            CREATE INDEX IF NOT EXISTS task_batches_task ON task_batches(task_id, created_at);
        `);
        // 一个任务同时只有一批：部分唯一索引是最后一道闸（代码里另有一处友好报错）
        rt.db.exec(
            "CREATE UNIQUE INDEX IF NOT EXISTS task_batches_one_active ON task_batches(task_id) WHERE status = 'active'",
        );
        rt.log('task_batches：新表 + 唯一索引（一任务最多一条 active）已就位');
    },
};
