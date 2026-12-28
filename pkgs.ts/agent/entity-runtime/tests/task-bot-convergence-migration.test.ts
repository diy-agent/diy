// task-bot-convergence-migration.test.ts —— 迁移 150（批 11 / u43）：
//
// 钉：work_tasks +model_key/reasoning_effort/instructions（从原 task bot 粘性回填；instructions 不回填）；
//     work_tasks.owner_bot_id → 所属 project 的 dir bot（entity_kind='dir'）；
//     task bots 软删（deleted_at 打戳，不物理删）；新表 chat_focus_work；幂等。

import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { openTestStore, seedBot } from './test-store';

function runtimeOf(store: ReturnType<typeof openTestStore>): MigrationRuntime {
    const hasTable = (name: string): boolean =>
        store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const columns = (table: string): Set<string> =>
        new Set(
            (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
        );
    return {
        db: store.db,
        transaction: <T>(fn: () => T): T => {
            store.db.exec('BEGIN IMMEDIATE');
            try {
                const result = fn();
                store.db.exec('COMMIT');
                return result;
            } catch (error) {
                store.db.exec('ROLLBACK');
                throw error;
            }
        },
        hasTable,
        columns,
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

describe('task-bot-convergence 迁移 150', () => {
    it('owner_bot_id → dir bot；+model_key/reasoning_effort（不回填 instructions）；task bots 软删；幂等', () => {
        const store = openTestStore();
        const migration = migrations.find((item) => item.id === 'task-bot-convergence');
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        store.saveProject({ id: 'proj-diy', name: 'diy', dir: '~/git/diy/diy', createdAt: 100 });
        store.saveProject({ id: 'proj-nob', name: '没 dir bot 的项目', dir: null, createdAt: 101 });
        const baseTask = {
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        } as const;
        // 迁移前状态：owner_bot_id = 自己的 task bot；三列空
        store.saveTask({ ...baseTask, id: 'task-1', title: '任务一', projectId: 'proj-diy', ownerBotId: 'bot-task-1' });
        store.saveTask({ ...baseTask, id: 'task-2', title: '任务二', projectId: 'proj-diy', ownerBotId: 'bot-task-2' });
        store.saveTask({ ...baseTask, id: 'task-noproj-bot', title: '无 dir bot', projectId: 'proj-nob' });

        seedBot(store, { id: 'bot-dir-diy', type: 'project', domainId: 'proj-diy' });
        store.db.prepare("UPDATE agent_bots SET entity_kind = 'dir', origin = 'entity' WHERE id = 'bot-dir-diy'").run();
        seedBot(store, { id: 'bot-task-1', type: 'task', domainId: 'task-1', modelKey: 'm-1', reasoningEffort: 'high' });
        seedBot(store, { id: 'bot-task-2', type: 'task', domainId: 'task-2', modelKey: 'm-2', reasoningEffort: null });

        const rt = runtimeOf(store);
        expect(migration.done(rt)).toBe(true);

        // 表先删掉：验 up 会 CREATE TABLE IF NOT EXISTS
        store.db.exec('DROP TABLE IF EXISTS chat_focus_work');
        migration.up(rt);

        expect(rt.hasTable('chat_focus_work')).toBe(true);
        const rowOf = (id: string): Record<string, unknown> =>
            store.db
                .prepare(
                    'SELECT owner_bot_id, model_key, reasoning_effort, instructions FROM work_tasks WHERE id = ?',
                )
                .get(id) as Record<string, unknown>;
        expect(rowOf('task-1')).toEqual({
            owner_bot_id: 'bot-dir-diy',
            model_key: 'm-1',
            reasoning_effort: 'high',
            instructions: null,
        });
        expect(rowOf('task-2')).toEqual({
            owner_bot_id: 'bot-dir-diy',
            model_key: 'm-2',
            reasoning_effort: null,
            instructions: null,
        });
        // 没 dir bot 的项目 → owner_bot_id 不动（不填 NULL）
        expect(rowOf('task-noproj-bot')['owner_bot_id']).toBeNull();

        // task bots 软删（不物理删）
        const bots = store.db
            .prepare("SELECT id, deleted_at FROM agent_bots WHERE type = 'task' ORDER BY id")
            .all() as Array<{ id: string; deleted_at: number | null }>;
        expect(bots.map((row) => row.id)).toEqual(['bot-task-1', 'bot-task-2']);
        expect(bots.every((row) => row.deleted_at !== null)).toBe(true);
        // dir bot 不被软删
        const dirBot = store.db.prepare("SELECT deleted_at FROM agent_bots WHERE id = 'bot-dir-diy'").get() as {
            deleted_at: number | null;
        };
        expect(dirBot.deleted_at).toBeNull();

        // 幂等：再跑一遍，软删时间戳不重写、回填值不变
        const firstDeletedAt = bots[0]?.deleted_at;
        migration.up(rt);
        const again = store.db
            .prepare("SELECT deleted_at FROM agent_bots WHERE id = 'bot-task-1'")
            .get() as { deleted_at: number | null };
        expect(again.deleted_at).toBe(firstDeletedAt);
        expect(rowOf('task-1')['owner_bot_id']).toBe('bot-dir-diy');
    });
});
