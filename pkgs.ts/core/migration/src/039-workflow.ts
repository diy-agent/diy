import type { Migration } from './types.js';

/**
 * 建工作流两张表：`workflow_templates`（定义，共享）+ `workflow_runs`（实例，绑目标）。
 *
 * 口径来自用户 2026-12-01：
 *   · **定义是共享的**：一串步骤，每步 = `id`（即 bot 名）+ `instruction`；改它只影响之后启动的实例；
 *   · **实例绑一个目标**：启动时把模板快照下来（`template_snapshot`），并把每步的 bot id 记在
 *     `step_bots` 里 —— 步骤即 bot（建步骤 = 建同名 bot，各自 session 1:1），所以实例必须记下
 *     「这一步当时用的是哪个 bot」，否则删/重建同名步骤会把历史指向错人；
 *   · **游标 + 轮次**：`cursor` 指向当前步骤 id，`round` 记打回次数（**不设上限**，用户定的）。
 *
 * 为什么不复用 `task_units`：账本是「要做成什么」（给人核对），工作流是「按什么顺序做」
 * （执行面）。混一张表会重演 2026-11-27 那次（步骤味标题占工程类任务 43~67%）。
 *
 * 为什么不复用老的 flow 包：用户明确「老 flow 只做概念参考，不做实现依据」——
 * 这里没有边、没有 guard 表达式、没有参数层，只有「谁先执行、谁后执行、可打回」。
 */
export const migration: Migration = {
    id: 'workflow',
    title: '建表：workflow_templates（定义）+ workflow_runs（实例）',
    plan: {
        from: '（库结构）',
        to: '新表 workflow_templates / workflow_runs + 内置模板 dev-review',
        note: '幂等：表已存在就跳过；内置模板只在空表时插入',
    },
    done: (rt) => rt.hasTable('workflow_runs'),
    up: (rt) => {
        rt.db.exec(`
            -- 工作流定义（共享模板）：steps 是 JSON 数组，每项 { id, instruction }
            -- id 同时是步骤名与 bot 名 —— 「步骤即 bot」的唯一标识
            CREATE TABLE IF NOT EXISTS workflow_templates (
                id         TEXT PRIMARY KEY,
                name       TEXT NOT NULL,
                steps      TEXT NOT NULL,
                builtin    INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            -- 工作流实例：绑定一个目标、一份模板快照、每步的 bot
            CREATE TABLE IF NOT EXISTS workflow_runs (
                id                TEXT PRIMARY KEY,
                task_id           TEXT NOT NULL,
                goal_id           TEXT NOT NULL,
                template_id       TEXT NOT NULL,
                template_snapshot TEXT NOT NULL,
                step_bots         TEXT NOT NULL,
                cursor            TEXT,
                round             INTEGER NOT NULL DEFAULT 0,
                status            TEXT NOT NULL DEFAULT 'running',
                room_id           TEXT,
                started_at        INTEGER NOT NULL,
                updated_at        INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS workflow_runs_goal ON workflow_runs(goal_id, status);
            CREATE INDEX IF NOT EXISTS workflow_runs_task ON workflow_runs(task_id, started_at DESC);
        `);

        // 内置模板：两步开发（dev → review）。用户口径「先做一个满足开发/review 2 个步骤的作为起始模版蓝本」。
        const count = rt.db.prepare('SELECT COUNT(*) AS n FROM workflow_templates').get() as { n: number };
        if (count.n === 0) {
            rt.db
                .prepare('INSERT INTO workflow_templates (id, name, steps, builtin, created_at) VALUES (?, ?, ?, 1, ?)')
                .run(
                    'dev-review',
                    '两步开发',
                    JSON.stringify([
                        {
                            id: 'dev',
                            instruction:
                                '按目标的验收口径实现。做完在最后一行写：结论：改完（一句话说清改了什么）。' +
                                '如果这是被打回后的修复，先看打回原因，逐条修完再写结论。',
                        },
                        {
                            id: 'review',
                            instruction:
                                '你是评审，对照目标的验收口径审这次改动（看 diff、跑测试）。' +
                                '通过就在最后一行写：结论：通过；否则写：结论：打回（原因，一条一行）。' +
                                '不要自己动手改代码。',
                        },
                    ]),
                    Date.now(),
                );
        }
    },
};
