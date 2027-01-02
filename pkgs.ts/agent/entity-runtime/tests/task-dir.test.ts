// task-dir.test.ts —— 任务目录：`<数据根>/tasks/2026-11-21/<id>/`
//
// 钉四件事：
//   1. 日期取**本地时区**的创建日（晚上建的任务不能跑到「昨天」）。
//   2. 路径只由 (createdAt, id) 决定 —— 改标题 / 状态 / dir 都不换目录。
//   3. DB 是唯一真源：目录里只留 journal.jsonl（日志）与 artifacts/（产物），不再导 task.md
//      （2026-12-21 用户裁）；删任务只把目录挪进 _trash。
//   4. 存量 task.md 由 `sweepTaskDocs` 一次性清掉（留记号后不再扫）。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore } from './test-store';
import {
    WORK_BRIEF_EXCERPT_CHARS,
    WORK_DIR_LISTING_MAX,
    WORK_FILE_PREVIEW_MAX_BYTES,
    dayOf,
    readWorkDirFile,
    readWorkDirSnapshot,
    sweepTaskDocs,
    workDirDigest,
} from '../src/task-dir';

let root = '';
let store: Store;

function input(id: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        title: id,
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
        ...extra,
    };
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'diy-taskdir-'));
    store = openTestStore(join(root, 'diy.db'));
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
        const work = store.saveWork(input('t-1', { createdAt }));
        const dir = join(root, 'tasks', '2026-11-21', 't-1');

        expect(store.taskDirOf(work.id)).toBe(dir);
        // 2026-12-21：不再导 task.md —— 保存任务本身不碰文件系统
        expect(existsSync(join(dir, 'task.md'))).toBe(false);

        store.appendJournal('t-1', { kind: 'decision', text: '选了 A' });
        expect(existsSync(join(dir, 'journal.jsonl'))).toBe(true);
        expect(existsSync(join(dir, 'task.md'))).toBe(false);
    });

    it('改标题 / 状态 / dir 不换目录（日期只认 createdAt）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveWork(input('t-1', { createdAt }));
        const before = store.taskDirOf('t-1');

        store.saveWork(input('t-1', { createdAt, title: '改名', status: 'closed', dir: '~/w' }));
        expect(store.taskDirOf('t-1')).toBe(before);
    });

    it('历史 id 里的 ":" 换成分隔符（Windows 上非法）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        const work = store.saveWork(input('task:t-001', { createdAt }));
        expect(store.taskDirOf(work.id)).toBe(join(root, 'tasks', '2026-11-21', 'task-t-001'));
    });

    it('journal 追加到 journal.jsonl（一行一条，append-only）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveWork(input('t-1', { createdAt }));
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
        store.saveWork(input('t-1', { createdAt }));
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
                'INSERT INTO work_works (id, number, title, project_id, dir, status, closed_at, created_at) ' +
                    'VALUES (?,?,?,?,?,?,?,?)',
            )
            .run('ghost', 99, 'ghost', TEST_PROJECT_ID, null, 'open', null, createdAt);
        expect(() => store.deleteChat('ghost')).not.toThrow();
    });

    it(':memory: 没有磁盘产物，也不去碰文件系统', async () => {
        const memory = openTestStore(':memory:');
        try {
            const work = memory.saveWork(input('t-1'));
            expect(memory.taskDirOf(work.id)).toBeUndefined();
            expect(memory.workOf(work.id)?.title).toBe('t-1');
        } finally {
            memory.db.close();
        }
    });

    it('工作目录 digest：目录不存在 → 空（不建目录）', () => {
        expect(workDirDigest(join(root, 'nope'))).toEqual({});
        expect(readWorkDirSnapshot(join(root, 'nope'))).toEqual({ exists: false, entries: [] });
    });

    it('工作目录 digest：brief.md 前 300 字截断摘要；短的 trim 后照原样', () => {
        const dir = join(root, 'wd');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'brief.md'), '  工作定义\n', 'utf8');
        expect(workDirDigest(dir).brief).toBe('工作定义');

        writeFileSync(join(dir, 'brief.md'), '甲'.repeat(350), 'utf8');
        const brief = workDirDigest(dir).brief ?? '';
        expect(brief.startsWith('甲'.repeat(WORK_BRIEF_EXCERPT_CHARS))).toBe(true);
        expect(brief).not.toContain('甲'.repeat(WORK_BRIEF_EXCERPT_CHARS + 1));
        expect(brief).toContain('共 350 字');
    });

    it('工作目录 digest：顶层小清单（目录带子项数、跳隐藏文件），超 12 项截断并注明总数', () => {
        const dir = join(root, 'wd');
        mkdirSync(join(dir, 'notes'), { recursive: true });
        mkdirSync(join(dir, 'files'), { recursive: true });
        writeFileSync(join(dir, 'brief.md'), 'x');
        writeFileSync(join(dir, 'journal.jsonl'), '');
        writeFileSync(join(dir, '.DS_Store'), 'x');
        writeFileSync(join(dir, 'notes', 'a.md'), 'x');
        expect(workDirDigest(dir).files).toEqual(['brief.md', 'files/ (0)', 'journal.jsonl', 'notes/ (1)']);

        for (let i = 0; i < 14; i += 1) {
            writeFileSync(join(dir, `f${String(i).padStart(2, '0')}.txt`), 'x');
        }
        const capped = workDirDigest(dir).files ?? [];
        expect(capped).toHaveLength(WORK_DIR_LISTING_MAX + 1);
        expect(capped.at(-1)).toBe('…（共 18 项）');
    });

    it('readWorkDirSnapshot：顶层条目带 kind/size/count；brief 返回全文', () => {
        const dir = join(root, 'wd');
        mkdirSync(join(dir, 'notes'), { recursive: true });
        writeFileSync(join(dir, 'brief.md'), '工作定义全文\n', 'utf8');
        writeFileSync(join(dir, 'notes', 'a.md'), 'x');
        expect(readWorkDirSnapshot(dir)).toEqual({
            exists: true,
            brief: '工作定义全文\n',
            entries: [
                { name: 'brief.md', kind: 'file', size: Buffer.byteLength('工作定义全文\n', 'utf8') },
                { name: 'notes', kind: 'dir', count: 1 },
            ],
        });
    });

    it('readWorkDirFile：文本文件给全文 + size；支持相对子路径', () => {
        const dir = join(root, 'wd');
        mkdirSync(join(dir, 'notes'), { recursive: true });
        writeFileSync(join(dir, 'brief.md'), '工作定义\n', 'utf8');
        writeFileSync(join(dir, 'notes', 'a.md'), '白板一条', 'utf8');
        expect(readWorkDirFile(dir, 'brief.md')).toEqual({
            path: 'brief.md',
            size: Buffer.byteLength('工作定义\n', 'utf8'),
            kind: 'text',
            content: '工作定义\n',
        });
        expect(readWorkDirFile(dir, 'notes/a.md').content).toBe('白板一条');
    });

    it('readWorkDirFile：路径穿越 / 绝对路径 / 越界符号链接 → 拒', () => {
        const dir = join(root, 'wd');
        mkdirSync(dir, { recursive: true });
        const outside = join(root, 'secret.txt');
        writeFileSync(outside, '不该看到的内容', 'utf8');
        expect(() => readWorkDirFile(dir, '../secret.txt')).toThrow('越界');
        expect(() => readWorkDirFile(dir, outside)).toThrow('相对路径');
        expect(() => readWorkDirFile(dir, '/etc/passwd')).toThrow('相对路径');
        symlinkSync(outside, join(dir, 'link.txt'));
        expect(() => readWorkDirFile(dir, 'link.txt')).toThrow('越界');
    });

    it('readWorkDirFile：不存在 / 不是普通文件 → 抛错', () => {
        const dir = join(root, 'wd');
        mkdirSync(join(dir, 'notes'), { recursive: true });
        expect(() => readWorkDirFile(dir, 'nope.md')).toThrow('文件不存在');
        expect(() => readWorkDirFile(dir, 'notes')).toThrow('不是普通文件');
    });

    it('readWorkDirFile：二进制（含 NUL）不预览；超过 256KB 不预览', () => {
        const dir = join(root, 'wd');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
        const bin = readWorkDirFile(dir, 'bin.dat');
        expect(bin.kind).toBe('binary');
        expect(bin.content).toBeUndefined();
        writeFileSync(join(dir, 'big.log'), Buffer.alloc(WORK_FILE_PREVIEW_MAX_BYTES + 1, 0x61));
        const big = readWorkDirFile(dir, 'big.log');
        expect(big.kind).toBe('too-large');
        expect(big.size).toBe(WORK_FILE_PREVIEW_MAX_BYTES + 1);
        expect(big.content).toBeUndefined();
    });

    it('taskDir 由 store 按创建日派生（批 11 / u43：Work 不在 listChats 里，直接读 workOf / taskDirOf）', async () => {
        const createdAt = new Date(2026, 10, 21, 10).getTime();
        store.saveWork(input('t-1', { createdAt }));
        expect(store.workOf('t-1')?.number).toBe(1);
        expect(store.taskDirOf('t-1')).toBe(join(root, 'tasks', '2026-11-21', 't-1'));
        expect(store.listChats().some((item) => item.id === 't-1')).toBe(false);
        // 派生字段不落库：再取一次仍然由 store 算
        expect(store.workOf('t-1')?.title).toBe('t-1');
    });
});
