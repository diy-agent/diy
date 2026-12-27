// bot-entity-fields-migration.test.ts —— Bot 第一模型数据层地基（批 11 / u40）：
//
// 钉：agent_bots 加 origin / entity_kind / entity_ref / parent_bot_id；
//     project bot 回填成 dir bot（origin=entity · entity_kind=dir · entity_ref=目录）；
//     work_tasks.owner_bot_id 回填 = 该 task 的活 bot（软删的不算）；
//     幂等（重跑只补 NULL，不覆盖已有值）。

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

describe('bot-entity-fields 迁移', () => {
    it('project bot 回填成 dir bot；work_tasks.owner_bot_id = 该 task 的活 bot', () => {
        const store = openTestStore();
        const migration = migrations.find((item) => item.id === 'bot-entity-fields');
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        store.saveProject({ id: 'proj-diy', name: 'diy', dir: '~/git/diy/diy', createdAt: 100 });
        store.saveProject({ id: 'proj-nodir', name: '无目录项目', dir: null, createdAt: 101 });
        store.saveTask({
            id: 'task-1',
            title: '任务一',
            projectId: 'proj-diy',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        store.saveTask({
            id: 'task-2',
            title: '没 bot 的任务',
            projectId: 'proj-diy',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        store.saveTask({
            id: 'task-3',
            title: '只有软删 bot 的任务',
            projectId: 'proj-diy',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });

        seedBot(store, { id: 'bot-diy', type: 'project', domainId: 'proj-diy' });
        seedBot(store, { id: 'bot-nodir', type: 'project', domainId: 'proj-nodir' });
        seedBot(store, { id: 'bot-task-1', type: 'task', domainId: 'task-1' });
        // 软删的 bot（死行）不算 owner（bots_domain 唯一：一 task 只能有一只 bot，所以另拿一个 task 试）
        seedBot(store, { id: 'bot-task-3-dead', type: 'task', domainId: 'task-3', deletedAt: 1 });

        const rt = runtimeOf(store);
        expect(rt.columns('agent_bots').has('origin')).toBe(true);
        expect(rt.columns('agent_bots').has('entity_kind')).toBe(true);
        expect(rt.columns('agent_bots').has('entity_ref')).toBe(true);
        expect(rt.columns('agent_bots').has('parent_bot_id')).toBe(true);
        expect(rt.columns('work_tasks').has('owner_bot_id')).toBe(true);
        expect(migration.done(rt)).toBe(true);

        migration.up(rt);

        const rowOf = (id: string): Record<string, unknown> =>
            store.db
                .prepare('SELECT origin, entity_kind, entity_ref, parent_bot_id FROM agent_bots WHERE id = ?')
                .get(id) as Record<string, unknown>;

        expect(rowOf('bot-diy')).toEqual({
            origin: 'entity',
            entity_kind: 'dir',
            entity_ref: '~/git/diy/diy',
            parent_bot_id: null,
        });
        // 没目录也能标「dir bot」（ref = NULL）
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
            (store.db.prepare('SELECT owner_bot_id FROM work_tasks WHERE id = ?').get(id) as { owner_bot_id: unknown })
                .owner_bot_id;
        expect(ownerOf('task-1')).toBe('bot-task-1');
        expect(ownerOf('task-2')).toBeNull(); // 没 bot → 不填
        expect(ownerOf('task-3')).toBeNull(); // 只有软删的 bot → 不算

        // 幂等：再跑一遍不变
        migration.up(rt);
        expect(ownerOf('task-1')).toBe('bot-task-1');
        expect(rowOf('bot-diy')['origin']).toBe('entity');
    });

    it('重跑只补 NULL，不覆盖已有值', () => {
        const store = openTestStore();
        const migration = migrations.find((item) => item.id === 'bot-entity-fields');
        if (migration === undefined) return;

        store.saveProject({ id: 'proj-diy', name: 'diy', dir: '~/git/diy/diy', createdAt: 100 });
        seedBot(store, { id: 'bot-diy', type: 'project', domainId: 'proj-diy' });
        store.db.prepare("UPDATE agent_bots SET origin = 'worker', entity_kind = 'stock' WHERE id = 'bot-diy'").run();

        migration.up(runtimeOf(store));

        const row = store.db
            .prepare("SELECT origin, entity_kind, entity_ref FROM agent_bots WHERE id = 'bot-diy'")
            .get() as Record<string, unknown>;
        expect(row['origin']).toBe('worker');
        expect(row['entity_kind']).toBe('stock');
        expect(row['entity_ref']).toBe('~/git/diy/diy'); // NULL 的照补
    });
});
