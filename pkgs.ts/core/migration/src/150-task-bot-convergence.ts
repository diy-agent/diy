import type { Migration, MigrationRuntime } from './types.js';

/**
 * task bot 收敛（批 11 / u43；2026-12-27；设计 docs/plans/2026-12-27-task-bot-convergence.md §3.1）。
 *
 * Work（work_tasks）不再有自己的 bot / 聊天房：工作对话统一到 dir bot 房（原 project 房）。
 * 这一步（数据层）做四件事：
 *   1. `work_tasks.owner_bot_id` → 所属 project 的 dir bot（`agent_bots.entity_kind='dir'`
 *      AND `domain_id = work_tasks.project_id`）；全部回填。
 *   2. `work_tasks` 加三列（可空 = 继承 dir bot）：
 *        model_key TEXT        ← 回填自原 task bot 的 model_key（保留模型粘性）
 *        reasoning_effort TEXT ← 回填自原 task bot
 *        instructions TEXT     ← **不回填**（原值都是类型默认文案）
 *   3. task bots 归档：`agent_bots.type='task'` 且 `deleted_at IS NULL` → 软删（打 deleted_at）。
 *      保留 agent_bots 行 / 会话状态 / chat_entries（只读历史），不清数据。
 *   4. 新表 `chat_focus_work`：dir bot 房的「当前聚焦 Work」（chat_id PK → work_id + at）。
 *
 * 幂等：列已存在就跳过 ALTER；回填只补 NULL；task bots 只软删未删的；建表 IF NOT EXISTS。
 * 回滚：恢复 `agent_bots.deleted_at = NULL` 即可让旧 task 房（绝大多数）重新可对话；
 *      `owner_bot_id` 旧值按迁移前备份恢复。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'task-bot-convergence',
    title:
        'task bot 收敛：work_tasks.owner_bot_id → dir bot、+model_key/reasoning_effort/instructions、task bots 软删、chat_focus_work',
    plan: {
        from: 'work_tasks.owner_bot_id = 该 task 的 task bot；task bot 活着；没有 Work 级覆盖列 / 聚焦表',
        to: 'work_tasks.owner_bot_id = project 的 dir bot；+model_key/reasoning_effort/instructions；task bots 软删；chat_focus_work 表',
        note: '加法 + 回填（幂等）：只 ALTER 加列、UPDATE 只补 NULL、软删 task bots（不物理删数据）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('agent_bots')
                ? (rt.db.prepare("SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'task' AND deleted_at IS NULL").get() as {
                      n: number;
                  }).n
                : 0,
    },
    done: (rt) =>
        hasColumn(rt, 'work_tasks', 'model_key') &&
        hasColumn(rt, 'work_tasks', 'reasoning_effort') &&
        hasColumn(rt, 'work_tasks', 'instructions') &&
        rt.hasTable('chat_focus_work'),
    up: (rt) => {
        rt.transaction(() => {
            for (const column of ['model_key', 'reasoning_effort', 'instructions']) {
                if (rt.hasTable('work_tasks') && !rt.columns('work_tasks').has(column)) {
                    rt.db.exec(`ALTER TABLE work_tasks ADD COLUMN ${column} TEXT`);
                }
            }
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS chat_focus_work (
                    chat_id TEXT PRIMARY KEY,
                    work_id TEXT NOT NULL,
                    at      INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS chat_focus_work_work ON chat_focus_work(work_id);
            `);

            // 1. Work.owner_bot_id → 所属 project 的 dir bot
            if (rt.hasTable('work_tasks') && rt.hasTable('agent_bots')) {
                rt.db.exec(`
                    UPDATE work_tasks
                       SET owner_bot_id = (
                           SELECT b.id FROM agent_bots b
                            WHERE b.entity_kind = 'dir'
                              AND b.domain_id = work_tasks.project_id
                              AND b.deleted_at IS NULL
                            ORDER BY b.rowid LIMIT 1
                       )
                     WHERE EXISTS (
                           SELECT 1 FROM agent_bots b
                            WHERE b.entity_kind = 'dir'
                              AND b.domain_id = work_tasks.project_id
                              AND b.deleted_at IS NULL
                     )
                `);
            }

            // 2. Work 级覆盖：模型 / 推理强度从原 task bot 粘性回填（instructions 不回填）
            if (rt.hasTable('work_tasks') && rt.hasTable('agent_bots')) {
                for (const column of ['model_key', 'reasoning_effort']) {
                    if (!rt.columns('work_tasks').has(column)) continue;
                    rt.db.exec(`
                        UPDATE work_tasks
                           SET ${column} = COALESCE(${column}, (
                               SELECT b.${column} FROM agent_bots b
                                WHERE b.domain_id = work_tasks.id AND b.type = 'task'
                                ORDER BY b.rowid LIMIT 1
                           ))
                         WHERE ${column} IS NULL
                           AND EXISTS (
                               SELECT 1 FROM agent_bots b
                                WHERE b.domain_id = work_tasks.id AND b.type = 'task' AND b.${column} IS NOT NULL
                           )
                    `);
                }
            }

            // 3. task bots 归档（软删，不物理删）
            if (rt.hasTable('agent_bots')) {
                rt.db
                    .prepare("UPDATE agent_bots SET deleted_at = ? WHERE type = 'task' AND deleted_at IS NULL")
                    .run(Date.now());
            }

            rt.log(
                'task-bot-convergence：owner_bot_id → dir bot；+model_key/reasoning_effort/instructions；task bots 软删；chat_focus_work',
            );
        });
    },
};
