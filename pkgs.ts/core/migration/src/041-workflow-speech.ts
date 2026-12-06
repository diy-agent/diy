import type { Migration } from './types.js';

/**
 * 工作流与目标解耦（2026-12-02 用户口径）：
 *   · 启动输入是**一段话语**（`/workflow/<模板> 给这三个文档写摘要`），不再是某个 goal；
 *   · `goal_id` 变可空（历史 run 仍能查到它当初绑的目标，新 run 不绑）；
 *   · 新增 `speech`：启动时人写的那段需求原文，首节点（挖掘 / plan）据此开工。
 *
 * SQLite 不能把 NOT NULL 改成可空，只能重建表；`work_set`（040 加的列）一起带过来。
 */
export const migration: Migration = {
    id: 'workflow-speech',
    title: 'workflow_runs：goal_id 可空 + speech 列（与目标解耦）',
    plan: {
        from: 'workflow_runs.goal_id NOT NULL，没有 speech',
        to: 'goal_id 可空 + speech（启动时的需求原文）',
        note: '重建表（SQLite 改不了可空约束）；幂等：已有 speech 列就跳过',
    },
    done: (rt) => rt.columns('workflow_runs').has('speech'),
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE workflow_runs_new (
                id                TEXT PRIMARY KEY,
                task_id           TEXT NOT NULL,
                goal_id           TEXT,
                speech            TEXT,
                template_id       TEXT NOT NULL,
                template_snapshot TEXT NOT NULL,
                step_bots         TEXT NOT NULL,
                cursor            TEXT,
                round             INTEGER NOT NULL DEFAULT 0,
                status            TEXT NOT NULL DEFAULT 'running',
                room_id           TEXT,
                work_set          TEXT,
                started_at        INTEGER NOT NULL,
                updated_at        INTEGER NOT NULL
            );
            INSERT INTO workflow_runs_new
                (id, task_id, goal_id, speech, template_id, template_snapshot, step_bots,
                 cursor, round, status, room_id, work_set, started_at, updated_at)
                SELECT id, task_id, NULLIF(goal_id, ''), NULL, template_id, template_snapshot, step_bots,
                       cursor, round, status, room_id, work_set, started_at, updated_at
                FROM workflow_runs;
            DROP TABLE workflow_runs;
            ALTER TABLE workflow_runs_new RENAME TO workflow_runs;
            CREATE INDEX IF NOT EXISTS workflow_runs_goal ON workflow_runs(goal_id, status);
            CREATE INDEX IF NOT EXISTS workflow_runs_task ON workflow_runs(task_id, started_at DESC);
        `);
    },
};
