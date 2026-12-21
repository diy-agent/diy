// task-dir.test.ts —— 任务目录：`<数据根>/tasks/2026-11-21/<id>/`
//
// 钉四件事：
//   1. 日期取**本地时区**的创建日（晚上建的任务不能跑到「昨天」）。
//   2. 路径只由 (createdAt, id) 决定 —— 改标题 / 状态 / workspace 都不换目录。
//   3. DB 是唯一真源：目录里只留 journal.jsonl（日志）与 artifacts/（产物），不再导 task.md
//      （2026-12-21 用户裁）；删任务只把目录挪进 _trash。
//   4. 存量 task.md 由 `sweepTaskDocs` 一次性清掉（留记号后不再扫）。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { dayOf, sweepTaskDocs } from '../src/task-dir';

let root = '';
let store: Store;

function input(id: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        title: id,
        projectId: TEST_PROJECT_ID,
        workspace: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
        ...extra,
    };
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'diy2-taskdir-'));
    store = openTestStore(join(root, 'diy2.db'));
});

afterEach(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
});

describe('dayOf', () => {
    it('用本地时区：晚上 23:30 仍算当天', async () => {
        expect(dayOf(new Date(2026, 10, 21, 23, 30).getTime())).toBe('2026-11-21');
        expect(dayOf(new Date(2026, 0, 1, 0, 5).getTime())).toBe('2026-01-01');
    });
});

describe('任务目录', () => {
    it('保存任务不写磁盘；写日志才建目录（路径按创建日）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        const task = store.saveTask(input('t-1', { createdAt }));
        const dir = join(root, 'tasks', '2026-11-21', 't-1');

        expect(store.taskDirOf(task.id)).toBe(dir);
        // 2026-12-21：不再导 task.md —— 保存任务本身不碰文件系统
        expect(existsSync(join(dir, 'task.md'))).toBe(false);

        store.appendJournal('t-1', { kind: 'decision', text: '选了 A' });
        expect(existsSync(join(dir, 'journal.jsonl'))).toBe(true);
        expect(existsSync(join(dir, 'task.md'))).toBe(false);
    });

    it('改标题 / 状态 / workspace 不换目录（日期只认 createdAt）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveTask(input('t-1', { createdAt }));
        const before = store.taskDirOf('t-1');

        store.saveTask(input('t-1', { createdAt, title: '改名', status: 'closed', workspace: '~/w' }));
        expect(store.taskDirOf('t-1')).toBe(before);
    });

    it('历史 id 里的 ":" 换成分隔符（Windows 上非法）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        const task = store.saveTask(input('task:t-001', { createdAt }));
        expect(store.taskDirOf(task.id)).toBe(join(root, 'tasks', '2026-11-21', 'task-t-001'));
    });

    it('journal 追加到 journal.jsonl（一行一条，append-only）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveTask(input('t-1', { createdAt }));
        const a = store.appendJournal('t-1', { kind: 'decision', text: '选了 A' });
        const b = store.appendJournal('t-1', { kind: 'pitfall', text: 'B 会炸' });

        const lines = readFileSync(join(root, 'tasks', '2026-11-21', 't-1', 'journal.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { seq: number; kind: string; text: string });
        expect(lines).toEqual([
            { seq: a.seq, at: a.at, kind: 'decision', text: '选了 A' },
            { seq: b.seq, at: b.at, kind: 'pitfall', text: 'B 会炸' },
        ]);
    });

    it('删任务把目录挪进 _trash（产物不跟着消失）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveTask(input('t-1', { createdAt }));
        store.appendJournal('t-1', { kind: 'progress', text: '干了点活' });
        expect(existsSync(join(root, 'tasks', '2026-11-21', 't-1'))).toBe(true);

        store.deleteChat('t-1');
        expect(existsSync(join(root, 'tasks', '2026-11-21', 't-1'))).toBe(false);
        expect(existsSync(join(root, 'tasks', '_trash', '2026-11-21-t-1', 'journal.jsonl'))).toBe(true);
    });

    it('sweepTaskDocs：清掉存量 task.md（留着记号、下次不再扫），不碰 _trash 与别的产物', async () => {
        const dir = join(root, 'tasks', '2026-11-21', 't-1');
        mkdirSync(join(dir, 'artifacts'), { recursive: true });
        writeFileSync(join(dir, 'task.md'), '---\nid: "t-1"\n---\n', 'utf8');
        writeFileSync(join(dir, 'journal.jsonl'), '{}\n', 'utf8');
        const trash = join(root, 'tasks', '_trash', '2026-11-20-t-0');
        mkdirSync(trash, { recursive: true });
        writeFileSync(join(trash, 'task.md'), 'x', 'utf8');

        sweepTaskDocs(root);
        expect(existsSync(join(dir, 'task.md'))).toBe(false);
        expect(existsSync(join(dir, 'journal.jsonl'))).toBe(true);
        expect(existsSync(join(dir, 'artifacts'))).toBe(true);
        expect(existsSync(join(trash, 'task.md'))).toBe(true); // _trash 归归档，不动
        expect(existsSync(join(root, 'tasks', '.task-md-swept'))).toBe(true);

        // 记号在：新放一份也不再扫（只做一次性清理）
        writeFileSync(join(dir, 'task.md'), 'again', 'utf8');
        sweepTaskDocs(root);
        expect(existsSync(join(dir, 'task.md'))).toBe(true);
    });

    it('没写过文件的任务删除时不报错（没有目录可挪）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        // 身份表 2026-12-11（u249）删了：任务行本身就是身份
        store.db
            .prepare(
                'INSERT INTO work_tasks (id, number, title, project_id, workspace, status, closed_at, created_at) ' +
                    'VALUES (?,?,?,?,?,?,?,?)',
            )
            .run('ghost', 99, 'ghost', TEST_PROJECT_ID, null, 'open', null, createdAt);
        expect(() => store.deleteChat('ghost')).not.toThrow();
    });

    it(':memory: 没有磁盘产物，也不去碰文件系统', async () => {
        const memory = openTestStore(':memory:');
        try {
            const task = memory.saveTask(input('t-1'));
            expect(memory.taskDirOf(task.id)).toBeUndefined();
            expect(memory.taskOf(task.id)?.title).toBe('t-1');
        } finally {
            memory.db.close();
        }
    });

    it('Chat 投影带只读的 number 与 taskDir；回写不会把它们存回 DB', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveTask(input('t-1', { createdAt }));
        const chat = store.listChats().find((item) => item.id === 't-1')!;
        expect(chat.data['number']).toBe(1);
        expect(chat.data['taskDir']).toBe(join(root, 'tasks', '2026-11-21', 't-1'));

        store.saveChat(chat);
        // 派生字段不落库：再取一次仍然由 store 算（而不是被当成 data 存下来）
        expect(store.taskOf('t-1')?.title).toBe('t-1');
        expect(store.listChats().find((item) => item.id === 't-1')?.data['number']).toBe(1);
    });
});
