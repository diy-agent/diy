// retire-batches-migration.test.ts —— 迁移 151（2026-12-28，批退役）：
//   · 删 work_batches；删 work_works 三列覆盖（model_key / reasoning_effort / instructions）；
//   · work_works +flow_current（从批 flow 游标回填）；
//   · work_flow_events 去 batch_id（保留历史）。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { applyWorkNaming, openTestStore, rewindWorkNaming } from './test-store';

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

describe('retire-batches 迁移 151', () => {
    it('最终 schema（含 162）：work_batches 不在；work_works 有 flow_current、无三列覆盖；flow 事件统一进 work_events', () => {
        const store = openTestStore(':memory:');
        const tables = new Set(
            (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
                (row) => row.name,
            ),
        );
        expect(tables.has('work_batches')).toBe(false);
        const taskCols = new Set(
            (store.db.prepare('PRAGMA table_info(work_works)').all() as Array<{ name: string }>).map((r) => r.name),
        );
        expect(taskCols.has('flow_current')).toBe(true);
        for (const gone of ['model_key', 'reasoning_effort', 'instructions']) expect(taskCols.has(gone)).toBe(false);
        // 162 起 work_flow_events 已并进 work_events（flow.* 事件，带 work_id）
        expect(tables.has('work_flow_events')).toBe(false);
        const eventCols = new Set(
            (store.db.prepare('PRAGMA table_info(work_events)').all() as Array<{ name: string }>).map((r) => r.name),
        );
        expect(eventCols.has('work_id')).toBe(true);
        expect(eventCols.has('kind')).toBe(true);
        store.db.close();
    });

    it('up：从批 flow 游标回填 flow_current（优先未收批）；拷事件；幂等', () => {
        const store = openTestStore(':memory:');
        const migration = migrations.find((item) => item.id === 'retire-batches');
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        // 造「迁移前」形状（在同一库上加回旧结构）
        store.saveProject({ id: 'proj-1', name: 'p', dir: null, createdAt: 1 });
        // 151 的历史形态（157 改名之前）：先摆回 156 形态再种旧表/旧列
        rewindWorkNaming(store);
        store.db
            .prepare("INSERT INTO work_tasks (id, number, title, project_id, status, created_at, updated_at, flow_id) VALUES ('w1', 1, 'Work', 'proj-1', 'open', 1, 1, 'dev')")
            .run();
        store.db.exec(`
            CREATE TABLE work_batches (task_id TEXT NOT NULL, id TEXT NOT NULL, flow TEXT, created_at INTEGER, closed_at INTEGER);
            INSERT INTO work_batches (task_id, id, flow, created_at, closed_at) VALUES ('w1', '1', '{"current":"dev"}', 1, 5);
            INSERT INTO work_batches (task_id, id, flow, created_at, closed_at) VALUES ('w1', '2', '{"current":"verify"}', 2, NULL);
            ALTER TABLE work_tasks ADD COLUMN model_key TEXT;
            ALTER TABLE work_tasks ADD COLUMN reasoning_effort TEXT;
            ALTER TABLE work_tasks ADD COLUMN instructions TEXT;
            DROP TABLE IF EXISTS work_flow_events;
            CREATE TABLE work_flow_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, batch_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, from_stage TEXT, to_stage TEXT, flow_id TEXT NOT NULL, "by" TEXT NOT NULL, reason TEXT);
            INSERT INTO work_flow_events (task_id, batch_id, at, kind, from_stage, to_stage, flow_id, "by") VALUES ('w1', '2', 10, 'advance', 'dev', 'verify', 'dev', 'human');
        `);
        const rt = runtimeOf(store);
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);
        applyWorkNaming(store);

        const work = store.workOf('w1');
        expect(work?.flowCurrent).toBe('verify'); // 取最近的未收批（id 2, closed_at NULL）
        expect(rt.hasTable('work_batches')).toBe(false);
        const events = store.db.prepare('SELECT * FROM work_flow_events WHERE work_id = ?').all('w1') as Array<
            Record<string, unknown>
        >;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ work_id: 'w1', kind: 'advance', from_stage: 'dev', to_stage: 'verify' });
        expect(events[0]).not.toHaveProperty('batch_id');

        // 幂等：再跑一遍不炸
        migration.up(rt);
        store.db.close();
    });
});
