// workitem-rename-migration.test.ts —— 147 号迁移：requirement → WorkItem 改名（批 11 / u41）。
//
// 钉：表 / 列 / 索引 / 游标前缀一并改名，值原样保留；幂等（再跑一次什么都不改）。
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

const m147 = migrations.find((migration) => migration.id === 'workitem-rename');

function runtimeOf(db: DatabaseSync): MigrationRuntime {
    return {
        db,
        log: () => undefined,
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
        hasTable: (name: string) =>
            (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name) as { n: number })
                .n > 0,
        columns: (table: string) =>
            new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name)),
    } as unknown as MigrationRuntime;
}

function seedOldShape(db: DatabaseSync): void {
    db.exec(`
        CREATE TABLE work_requirements (
            task_id TEXT NOT NULL,
            id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'open',
            seq INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            requirement TEXT NOT NULL DEFAULT '',
            number INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (task_id, id)
        );
        CREATE UNIQUE INDEX work_requirements_number ON work_requirements(task_id, number);
        CREATE INDEX work_requirements_task ON work_requirements(task_id, seq);
        CREATE TABLE work_batches (task_id TEXT NOT NULL, id TEXT NOT NULL, requirements TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE work_artifacts (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, requirement_id TEXT NOT NULL DEFAULT '');
        CREATE INDEX work_artifacts_requirement ON work_artifacts(chat_id, requirement_id);
        CREATE TABLE work_journal (seq INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, requirement TEXT);
        CREATE TABLE work_delegations (id TEXT PRIMARY KEY, parent_requirement_id TEXT);
        CREATE TABLE work_counters (scope TEXT PRIMARY KEY, next INTEGER NOT NULL);
    `);
    db.prepare(
        "INSERT INTO work_requirements (task_id, id, status, seq, created_at, updated_at, requirement, number) VALUES ('task:a','u1','open',1,1,2,'一条需求',3)",
    ).run();
    db.prepare("INSERT INTO work_batches (task_id, id, requirements) VALUES ('task:a','1','[\"u1\"]')").run();
    db.prepare("INSERT INTO work_artifacts (id, chat_id, requirement_id) VALUES ('a1','task:a','u1')").run();
    db.prepare("INSERT INTO work_journal (seq, chat_id, requirement) VALUES (1,'task:a','u1')").run();
    db.prepare("INSERT INTO work_delegations (id, parent_requirement_id) VALUES ('d1','u1')").run();
    db.prepare("INSERT INTO work_counters (scope, next) VALUES ('requirementnum:task:a', 5)").run();
    db.prepare("INSERT INTO work_counters (scope, next) VALUES ('requirement:task:a', 7)").run();
}

function indexNames(db: DatabaseSync): Set<string> {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
}

describe('147 workitem-rename', () => {
    it('表 / 列 / 索引 / 游标前缀一并改，值原样', () => {
        const db = new DatabaseSync(':memory:');
        seedOldShape(db);
        m147!.up(runtimeOf(db));

        const names = (
            db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(names).toContain('work_items');
        expect(names).not.toContain('work_requirements');

        const cols = new Set(
            (db.prepare('PRAGMA table_info(work_items)').all() as Array<{ name: string }>).map((r) => r.name),
        );
        expect(cols.has('workitem')).toBe(true);
        expect(cols.has('requirement')).toBe(false);

        const row = db.prepare("SELECT workitem, status, number FROM work_items WHERE id = 'u1'").get() as {
            workitem: string;
            status: string;
            number: number;
        };
        expect(row).toEqual({ workitem: '一条需求', status: 'open', number: 3 });

        const idx = indexNames(db);
        expect(idx.has('work_items_number')).toBe(true);
        expect(idx.has('work_items_task')).toBe(true);
        expect(idx.has('work_requirements_number')).toBe(false);
        expect(idx.has('work_artifacts_workitem')).toBe(true);
        expect(idx.has('work_artifacts_requirement')).toBe(false);

        const batch = db.prepare("SELECT work_items FROM work_batches WHERE id = '1'").get() as { work_items: string };
        expect(batch.work_items).toBe('["u1"]');
        const artifact = db.prepare("SELECT workitem_id FROM work_artifacts WHERE id = 'a1'").get() as {
            workitem_id: string;
        };
        expect(artifact.workitem_id).toBe('u1');
        const journal = db.prepare('SELECT workitem_id FROM work_journal WHERE seq = 1').get() as {
            workitem_id: string;
        };
        expect(journal.workitem_id).toBe('u1');
        const delegation = db.prepare("SELECT parent_workitem_id FROM work_delegations WHERE id = 'd1'").get() as {
            parent_workitem_id: string;
        };
        expect(delegation.parent_workitem_id).toBe('u1');

        const counters = db.prepare('SELECT scope, next FROM work_counters ORDER BY scope').all() as Array<{
            scope: string;
            next: number;
        }>;
        expect(counters).toEqual([
            { scope: 'workitem:task:a', next: 7 },
            { scope: 'workitemnum:task:a', next: 5 },
        ]);

        expect(m147!.done(runtimeOf(db))).toBe(true);
        db.close();
    });

    it('幂等：再跑一次什么都不改', () => {
        const db = new DatabaseSync(':memory:');
        seedOldShape(db);
        m147!.up(runtimeOf(db));
        const before = db.prepare('SELECT workitem FROM work_items').all();
        m147!.up(runtimeOf(db));
        expect(db.prepare('SELECT workitem FROM work_items').all()).toEqual(before);
        expect(m147!.done(runtimeOf(db))).toBe(true);
        db.close();
    });
});
