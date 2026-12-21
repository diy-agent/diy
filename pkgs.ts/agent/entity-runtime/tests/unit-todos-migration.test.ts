// unit-todos-migration.test.ts —— 073 号迁移：`checks` 列改名 `todos`，条目收成一个勾。
//
// 为什么单独测它：这是**改列名 + 改每条形状**的迁移，两条硬要求：
//   1. 列名换成 `todos` 之后，老代码读 `checks` 会炸 —— 所以必须一次改到位（含条目内键）；
//   2. 不丢信息：`botDone` 搬给 `done`（**真的做完的那些不能翻转成没做完**），
//      `humanDone` 丢掉（全库都是 false，留着只会让人以为人还能逐条勾）；
//   3. 幂等：再跑一次什么都不做。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

const m73 = migrations.find((migration) => migration.id === 'unit-todos');

let dir = '';
let db: DatabaseSync;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-unit-todos-'));
    db = new DatabaseSync(join(dir, 'diy2.db'));
    db.exec(`
        CREATE TABLE task_units (
            task_id TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            requirement TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open',
            number INTEGER NOT NULL DEFAULT 0,
            checks TEXT NOT NULL DEFAULT '[]',
            plan TEXT NOT NULL DEFAULT '',
            owner TEXT NOT NULL DEFAULT '',
            seq INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (task_id, id)
        );
    `);
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

function runtime(): MigrationRuntime {
    return {
        db,
        log: () => undefined,
        hasTable: (name: string) =>
            (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name) as { n: number })
                .n > 0,
        columns: (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name)),
    } as unknown as MigrationRuntime;
}

function seed(checks: unknown[]): void {
    db.prepare(
        'INSERT INTO task_units (task_id, id, title, requirement, checks) VALUES (?, ?, ?, ?, ?)',
    ).run('t1', 'u1', '导出能用', '用户原话：导出得能用', JSON.stringify(checks));
}

describe('073 unit-todos', () => {
    it('列改名 + 条目收成一个勾：botDone 搬 done、humanDone 丢掉', async () => {
        seed([
            { id: 'c1', text: '点一下真落文件', botDone: true, humanDone: false, note: '人工备注' },
            { id: 'c2', text: '首末轮都在', botDone: false, humanDone: true, note: '' },
        ]);
        m73!.up(runtime());

        const cols = new Set((db.prepare('PRAGMA table_info(task_units)').all() as { name: string }[]).map((r) => r.name));
        expect(cols.has('todos')).toBe(true);
        expect(cols.has('checks')).toBe(false);

        const raw = db.prepare("SELECT todos FROM task_units WHERE id = 'u1'").get() as { todos: string };
        const todos = JSON.parse(raw.todos) as Array<Record<string, unknown>>;
        expect(todos.map((todo) => todo['text'])).toEqual(['点一下真落文件', '首末轮都在']);
        // 做完的那条仍是做完的；没做完的仍是没做完（humanDone 不参与）
        expect(todos.map((todo) => todo['done'])).toEqual([true, false]);
        expect(todos[0]!['note']).toBe('人工备注');
        // 老键一个都不留
        for (const todo of todos) {
            expect(todo['botDone']).toBeUndefined();
            expect(todo['humanDone']).toBeUndefined();
        }
    });

    it('幂等：再跑一次什么都不改', async () => {
        seed([{ id: 'c1', text: '一', botDone: true, humanDone: false, note: '' }]);
        m73!.up(runtime());
        const first = (db.prepare("SELECT todos FROM task_units WHERE id = 'u1'").get() as { todos: string }).todos;
        m73!.up(runtime());
        const second = (db.prepare("SELECT todos FROM task_units WHERE id = 'u1'").get() as { todos: string }).todos;
        expect(second).toBe(first);
        expect(m73!.done(runtime())).toBe(true);
    });
});
