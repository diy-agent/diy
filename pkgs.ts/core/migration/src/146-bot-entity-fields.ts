import type { Migration, MigrationRuntime } from './types.js';

/**
 * Bot 第一模型 —— 数据层地基（批 11 / u40；2026-12-27 用户拍板）。
 *
 * 拍板口径（docs/plans/2026-12-27-bot-first-architecture.md §11）：
 *   · project（work_projects + project bot）→ **dir bot**（entity bot：`origin=entity`、`entityKind=dir`、`ref=目录`）
 *   · task → **Work**（`work_tasks` 即 Work）；`owner_bot_id` 过渡期 = 该 task 自己的 bot
 *   · task bot / task session 过渡保留（先当 Work 的 owner bot / Session）
 *
 * 这一步只做**列 + 回填**（读写路径后面几条需求再切）：
 *   · `agent_bots` + `origin`（'entity' | 'worker'；过渡期只有 project bot 填 entity）
 *                + `entity_kind`（领域实体种类；短名 `dir`，不是 directory）
 *                + `entity_ref`（实体引用；dir 就是目录路径）
 *                + `parent_bot_id`（worker 的父 bot）
 *   · 回填：type='project' 的 bot → origin=entity · entity_kind=dir · entity_ref=work_projects.dir
 *   · `work_tasks.owner_bot_id`：回填 = 该 task 的活 bot
 *     （`agent_bots.domain_id = task.id AND type='task' AND deleted_at IS NULL`）
 *
 * 幂等：列已存在就跳过 ALTER；回填只补 NULL（COALESCE / WHERE ... IS NULL），重跑不覆盖。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'bot-entity-fields',
    title:
        'Bot 第一模型数据层：agent_bots 加 origin / entity_kind / entity_ref / parent_bot_id；project→dir bot 回填；work_tasks.owner_bot_id',
    plan: {
        from: 'agent_bots 只有 type + domain_id；work_tasks 没有 owner_bot_id',
        to: 'agent_bots.origin/entity_kind/entity_ref/parent_bot_id + project bot 回填成 dir bot（entityKind=dir）+ work_tasks.owner_bot_id 回填该 task 的 bot',
        note: '只 ALTER + UPDATE 回填（幂等）；不动 type / domain_id 旧列',
        rows: (rt) =>
            rt.hasTable('agent_bots')
                ? (rt.db.prepare("SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'project'").get() as { n: number }).n
                : -1,
    },
    done: (rt) =>
        hasColumn(rt, 'agent_bots', 'origin') &&
        hasColumn(rt, 'agent_bots', 'entity_kind') &&
        hasColumn(rt, 'agent_bots', 'entity_ref') &&
        hasColumn(rt, 'agent_bots', 'parent_bot_id') &&
        hasColumn(rt, 'work_tasks', 'owner_bot_id'),
    up: (rt) => {
        rt.transaction(() => {
            for (const column of ['origin', 'entity_kind', 'entity_ref', 'parent_bot_id']) {
                if (rt.hasTable('agent_bots') && !rt.columns('agent_bots').has(column)) {
                    rt.db.exec(`ALTER TABLE agent_bots ADD COLUMN ${column} TEXT`);
                }
            }
            if (rt.hasTable('work_tasks') && !rt.columns('work_tasks').has('owner_bot_id')) {
                rt.db.exec('ALTER TABLE work_tasks ADD COLUMN owner_bot_id TEXT');
            }
            // project bot → dir bot（entity bot：entityKind=dir，ref=目录）
            if (rt.hasTable('agent_bots') && rt.hasTable('work_projects')) {
                rt.db.exec(`
                    UPDATE agent_bots
                       SET origin = COALESCE(origin, 'entity'),
                           entity_kind = COALESCE(entity_kind, 'dir'),
                           entity_ref = COALESCE(entity_ref, (SELECT dir FROM work_projects WHERE id = agent_bots.domain_id))
                     WHERE type = 'project'
                `);
            }
            // Work.owner_bot_id（过渡期 = 该 task 自己的活 bot）
            if (rt.hasTable('work_tasks') && rt.hasTable('agent_bots')) {
                rt.db.exec(`
                    UPDATE work_tasks
                       SET owner_bot_id = (
                           SELECT b.id FROM agent_bots b
                            WHERE b.domain_id = work_tasks.id AND b.type = 'task' AND b.deleted_at IS NULL
                            ORDER BY b.rowid LIMIT 1
                       )
                     WHERE owner_bot_id IS NULL
                       AND EXISTS (SELECT 1 FROM agent_bots b WHERE b.domain_id = work_tasks.id AND b.type = 'task' AND b.deleted_at IS NULL)
                `);
            }
            rt.log(
                'bot-entity-fields：agent_bots +origin/entity_kind/entity_ref/parent_bot_id；project→dir bot 回填；work_tasks.owner_bot_id 回填',
            );
        });
    },
};
