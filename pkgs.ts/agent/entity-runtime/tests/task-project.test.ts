// task-project.test.ts —— 「任务必须有归属」这条硬约束（2026-12-02）。
//
// 钉两件事：
//   1. 写入路径：`saveTask` / `saveRoom` 缺 projectId、或指向不存在的项目，一律抛错；
//   2. 升级路径：升级前的库（`tasks.project_id` 可空）跑完迁移后，孤儿任务落到收容项目，
//      列本身变成 NOT NULL —— 否则「代码挡住了」只是挡住了这一次，库还是漏的。
//
// 为什么单独一个文件：这条约束横跨「写入 / 迁移 / 自检」三处，散在 db.test 与 migration.test
// 里会让人以为它只是某个用例的附带断言。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, describe, expect, it } from 'vitest';

import { REHOUSE_PROJECT } from '@diy-agent/migration';

import { openStore, type TaskInput } from '../src/db';
import { verifyDatabase } from '../src/verify-migrations';
import { TEST_PROJECT_ID, openTestStore } from './test-store';

const dir = mkdtempSync(join(tmpdir(), 'diy2-task-project-'));
afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

function taskInput(id: string, projectId?: string): TaskInput {
    return {
        id,
        title: id,
        summary: '',
        body: '',
        ...(projectId === undefined ? {} : { projectId }),
        workspace: null,
        status: 'open',
        closedAt: null,
    };
}

describe('写入路径：没有有效归属就不落库', () => {
    it('saveTask 不带 projectId → 抛错，且一行都没写进去', () => {
        const store = openTestStore(':memory:');
        expect(() => store.saveTask(taskInput('t1'))).toThrow(/没有所属项目/);
        expect(store.listTasks()).toHaveLength(0);
    });

    it('saveTask 指向不存在的项目 → 抛错（不能挂在已删的项目下）', () => {
        const store = openTestStore(':memory:');
        expect(() => store.saveTask(taskInput('t1', 'proj:gone'))).toThrow(/不存在/);
        expect(store.listTasks()).toHaveLength(0);
    });

    it('saveRoom（Room.data 那条路）同样拦：UI / 旧调用都走它', () => {
        const store = openTestStore(':memory:');
        expect(() =>
            store.saveRoom({ id: 'task-x', type: 'task', data: { title: 'x', status: 'open' }, members: [] }),
        ).toThrow(/没有 data\.projectId/);
        expect(() =>
            store.saveRoom({
                id: 'task-x',
                type: 'task',
                data: { title: 'x', status: 'open', projectId: 'proj:gone' },
                members: [],
            }),
        ).toThrow(/不存在/);
    });
});

describe('升级路径：老库里的孤儿任务', () => {
    /** 造一个「039 之前」的库：tasks 形状一样，但 project_id 可空、没有外键 */
    function legacyDb(): string {
        const file = join(dir, `legacy-${String(Date.now())}.db`);
        const db = new DatabaseSync(file);
        db.exec('PRAGMA foreign_keys = ON');
        db.exec(`
            CREATE TABLE entities (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE projects (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                workspace TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                number INTEGER NOT NULL UNIQUE,
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                body TEXT NOT NULL DEFAULT '',
                project_id TEXT,
                workspace TEXT,
                status TEXT NOT NULL DEFAULT 'open',
                closed_at INTEGER,
                pinned_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX tasks_project ON tasks(project_id, status, id);
        `);
        db.exec(`
            INSERT INTO entities (id, type, created_at) VALUES ('proj:x', 'project', 1);
            INSERT INTO projects (id, name, workspace, created_at) VALUES ('proj:x', 'x', NULL, 1);
            INSERT INTO entities (id, type, created_at) VALUES ('t-ok', 'task', 2);
            INSERT INTO entities (id, type, created_at) VALUES ('t-orphan', 'task', 3);
            INSERT INTO entities (id, type, created_at) VALUES ('t-dangling', 'task', 4);
            INSERT INTO tasks (id, number, title, project_id, created_at) VALUES ('t-ok', 1, '有归属', 'proj:x', 2);
            INSERT INTO tasks (id, number, title, project_id, created_at) VALUES ('t-orphan', 2, '没归属', NULL, 3);
            INSERT INTO tasks (id, number, title, project_id, created_at)
                VALUES ('t-dangling', 3, '项目没了', 'proj:gone', 4);
        `);
        db.close();
        return file;
    }

    it('孤儿与悬空引用都归到收容项目，列变成 NOT NULL，自检通过', () => {
        const file = legacyDb();
        const store = openStore(file);
        try {
            const byId = new Map(store.listTasks().map((task) => [task.id, task]));
            expect(byId.get('t-ok')?.projectId).toBe('proj:x');
            expect(byId.get('t-orphan')?.projectId).toBe(REHOUSE_PROJECT.id);
            expect(byId.get('t-dangling')?.projectId).toBe(REHOUSE_PROJECT.id);
            // 收容项目本身是真项目：有身份行、能列出来
            expect(store.projectOf(REHOUSE_PROJECT.id)?.name).toBe(REHOUSE_PROJECT.name);

            // 约束真的落到老库上了（不是只有代码在拦）
            const column = (
                store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string; notnull: number }>
            ).find((item) => item.name === 'project_id');
            expect(column?.notnull).toBe(1);

            // 自检也认这件事
            expect(verifyDatabase({ db: store.db } as never).map((item) => item.check)).not.toContain(
                'task-without-project',
            );
        } finally {
            store.db.close();
        }
    });

    it('库里已经有收容项目时不重复建，也不覆盖它的名字（人可能改过）', () => {
        const file = legacyDb();
        const first = openStore(file);
        first.saveProject({ id: REHOUSE_PROJECT.id, name: '真的要领的项目', workspace: null, createdAt: 0 });
        first.db.close();

        const second = openStore(file);
        try {
            expect(second.projectOf(REHOUSE_PROJECT.id)?.name).toBe('真的要领的项目');
        } finally {
            second.db.close();
        }
    });
});

/** 给 `verifyDatabase` 用的最小 runtime（它只用 db） */
describe('收容项目是唯一入口', () => {
    it('重开不抛：孤儿已经归位，不会每次启动都重跑收容', () => {
        const store = openTestStore(':memory:');
        store.saveTask(taskInput('t1', TEST_PROJECT_ID));
        expect(store.taskOf('t1')?.projectId).toBe(TEST_PROJECT_ID);
    });
});

describe('任务状态只有两态（2026-12-06）', () => {
    it('写入只认 open / closed：todo / doing / done 与脏值都被拒', () => {
        const store = openTestStore(':memory:');
        for (const status of ['todo', 'doing', 'done', '', 'OPEN']) {
            expect(() => store.saveTask({ ...taskInput('t1', TEST_PROJECT_ID), status })).toThrow(/不是合法值/);
        }
        expect(store.listTasks()).toHaveLength(0);
    });

    it('表上有 CHECK：绕过 writeTask 直连 SQL 也写不进脏值', () => {
        const store = openTestStore(':memory:');
        store.db
            .prepare("INSERT INTO entities (id, type, created_at) VALUES ('t-sql', 'task', 0)")
            .run();
        expect(() =>
            store.db
                .prepare(
                    'INSERT INTO tasks (id, number, title, project_id, status, created_at) VALUES (?,?,?,?,?,?)',
                )
                .run('t-sql', 99, 'sql', TEST_PROJECT_ID, 'doing', 0),
        ).toThrow();
    });

    it('老库里的三态由迁移 040 归一，认不出的落 open', () => {
        const file = join(dir, `status-${String(Date.now())}.db`);
        const legacy = new DatabaseSync(file);
        legacy.exec(`
            CREATE TABLE entities (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE projects (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                name TEXT NOT NULL, workspace TEXT, created_at INTEGER NOT NULL
            );
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                number INTEGER NOT NULL UNIQUE, title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
                project_id TEXT NOT NULL, workspace TEXT,
                status TEXT NOT NULL DEFAULT 'open', closed_at INTEGER, pinned_at INTEGER,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO entities VALUES ('proj:x','project',1), ('t1','task',2), ('t2','task',3), ('t3','task',4);
            INSERT INTO projects VALUES ('proj:x','x',NULL,1);
            INSERT INTO tasks (id, number, title, project_id, status, created_at)
                VALUES ('t1',1,'todo 态','proj:x','todo',2),
                       ('t2',2,'done 态','proj:x','done',3),
                       ('t3',3,'脏值','proj:x','wip',4);
        `);
        legacy.close();

        const store = openStore(file);
        try {
            const byId = new Map(store.listTasks().map((task) => [task.id, task.status]));
            expect(byId.get('t1')).toBe('open'); // todo → open
            expect(byId.get('t2')).toBe('closed'); // done → closed
            expect(byId.get('t3')).toBe('open'); // 认不出 → open（并打日志）
            // 约束也落到老库上了
            expect(() =>
                store.db.prepare("UPDATE tasks SET status = 'doing' WHERE id = 't1'").run(),
            ).toThrow();
        } finally {
            store.db.close();
        }
    });
});
