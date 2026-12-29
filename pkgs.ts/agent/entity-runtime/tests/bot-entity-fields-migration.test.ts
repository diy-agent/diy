// bot-entity-fields-migration.test.ts —— Bot 第一模型数据层地基（批 11 / u40）：
//
// 钉：agent_bots 加 origin / entity_kind / entity_ref / parent_bot_id；
//     project bot 回填成 dir bot（origin=entity · entity_kind=dir · entity_ref=目录）；
//     work_tasks.owner_bot_id 回填 = 该 task 的活 bot（软删的不算）；
//     幂等（重跑只补 NULL，不覆盖已有值）。
//
// ⚠️ 迁移 156（agent-bots-root-dir）删掉了 origin / entity_kind、把 entity_ref 改成 root_dir ——
// 所以老用例不能拿最新 schema 的库来跑 146，这里自建 146 之前的裸库形态（同 model-account-id-migration）。

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

function makeRuntime(db: DatabaseSync): MigrationRuntime {
    return {
        db,
        transaction: <T>(fn: () => T): T => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const result = fn();
                db.exec('COMMIT');
                return result;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        },
        hasTable: (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
        columns: (table: string): Set<string> =>
            new Set(
                (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map((row) =>
                    String(row.name ?? ''),
                ),
            ),
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

describe('bot-entity-fields 迁移', () => {
    it('project bot 回填成 dir bot；work_tasks.owner_bot_id = 该 task 的活 bot', () => {
        const migration = migrations.find((item) => item.id === 'bot-entity-fields');
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        const db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE agent_bots (id TEXT PRIMARY KEY, type TEXT NOT NULL, domain_id TEXT, deleted_at INTEGER, model_key TEXT, reasoning_effort TEXT);
            CREATE TABLE work_projects (id TEXT PRIMARY KEY, dir TEXT);
            CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT);
            INSERT INTO work_projects (id, dir) VALUES ('proj-diy', '~/git/diy/diy');
            INSERT INTO work_projects (id, dir) VALUES ('proj-nodir', NULL);
            INSERT INTO work_tasks (id, project_id) VALUES ('task-1', 'proj-diy');
            INSERT INTO work_tasks (id, project_id) VALUES ('task-2', 'proj-diy');
            INSERT INTO work_tasks (id, project_id) VALUES ('task-3', 'proj-diy');
        `);
        const bot = db.prepare(
            'INSERT INTO agent_bots (id, type, domain_id, deleted_at, model_key, reasoning_effort) VALUES (?,?,?,?,?,?)',
        );
        bot.run('bot-diy', 'project', 'proj-diy', null, null, null);
        bot.run('bot-nodir', 'project', 'proj-nodir', null, null, null);
        bot.run('bot-task-1', 'task', 'task-1', null, null, null);
        // 软删的 bot（死行）不算 owner
        bot.run('bot-task-3-dead', 'task', 'task-3', 1, null, null);

        const rt = makeRuntime(db);
        expect(rt.columns('agent_bots').has('origin')).toBe(false);
        expect(migration.done(rt)).toBe(false);

        migration.up(rt);

        expect(rt.columns('agent_bots').has('origin')).toBe(true);
        expect(rt.columns('agent_bots').has('entity_kind')).toBe(true);
        expect(rt.columns('agent_bots').has('entity_ref')).toBe(true);
        expect(rt.columns('agent_bots').has('parent_bot_id')).toBe(true);
        expect(rt.columns('work_tasks').has('owner_bot_id')).toBe(true);
        expect(migration.done(rt)).toBe(true);

        const rowOf = (id: string): Record<string, unknown> =>
            db.prepare('SELECT origin, entity_kind, entity_ref, parent_bot_id FROM agent_bots WHERE id = ?').get(id) as Record<
                string,
                unknown
            >;

        expect(rowOf('bot-diy')).toEqual({
            origin: 'entity',
            entity_kind: 'dir',
            entity_ref: '~/git/diy/diy',
            parent_bot_id: null,
        });
        // 没目录也能标「dir bot」（ref = NULL；156 才要求 project 必绑目录）
        expect(rowOf('bot-nodir')).toEqual({
            origin: 'entity',
            entity_kind: 'dir',
            entity_ref: null,
            parent_bot_id: null,
        });
        // task bot 过渡保留：不动（origin 留 NULL）
        expect(rowOf('bot-task-1')).toEqual({
            origin: null,
            entity_kind: null,
            entity_ref: null,
            parent_bot_id: null,
        });

        const ownerOf = (id: string): unknown =>
            (db.prepare('SELECT owner_bot_id FROM work_tasks WHERE id = ?').get(id) as { owner_bot_id: unknown })
                .owner_bot_id;
        expect(ownerOf('task-1')).toBe('bot-task-1');
        expect(ownerOf('task-2')).toBeNull(); // 没有 bot
        expect(ownerOf('task-3')).toBeNull(); // 只有软删 bot

        // 幂等 + 不覆盖已有值：改过的 entity_ref 再跑一次不被项目目录冲掉
        db.prepare("UPDATE agent_bots SET entity_ref = '/custom/ref' WHERE id = 'bot-diy'").run();
        migration.up(rt);
        expect((rowOf('bot-diy') as { entity_ref: string }).entity_ref).toBe('/custom/ref');
    });
});
