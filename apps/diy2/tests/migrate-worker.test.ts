// migrate-worker.test.ts —— 迁移子进程的「周边动作」（2026-11-28）。
//
// 迁移页点一下之后，真正兜底的不是那几个 `up()`，而是子进程这一圈：
//   ① 迁前自动备份（没有退路就不动库）；
//   ② 跑迁移（含存量工具输出外置）；
//   ③ 迁后校验（没有漏搬、引用的文件真的在且字节数一致）；
//   ④ 关库后 VACUUM（小库跳过）；
//   ⑤ 把 summary 报给页面（体积 / 校验 / 备份路径）。
// 这里用真库文件跑一遍，锁住「备份存在 + 校验通过 + 结果能报出去」。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openStore } from '@diy-agent/entity-runtime';
import type { Item } from '@diy-agent/protocol';

import { runMigrationWorker } from '../server/migrate-worker';

let roots: string[] = [];

function tmpRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy2-worker-'));
    roots.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
    roots = [];
    process.exitCode = 0;
});

const big = 'z'.repeat(200 * 1024);

function bigToolItem(): Item {
    return {
        id: 'tool-call_big',
        seq: 1,
        turn: 1,
        at: 1_700_000_000_000,
        status: 'done',
        author: { id: 'bot-a', name: 'a', color: '#000', role: 'bot' },
        type: 'tool',
        data: { name: 'bash', args: { command: 'x' }, result: big, state: 'ok' },
    } as unknown as Item;
}

/** 造一个「存量库」：有条目、但外置迁移还没记账 */
function staleDb(dir: string): string {
    const file = join(dir, 'diy2.db');
    const store = openStore(file);
    store.appendItem('task-a', bigToolItem());
    store.db.prepare("DELETE FROM schema_migrations WHERE id = 'offload-tool-outputs'").run();
    store.db.close();
    return file;
}

/** 造一个「有旧会话」的库：表内一行 + 同会话的旧 .json */
function legacySessionDb(dir: string): string {
    const file = join(dir, 'diy2.db');
    const store = openStore(file);
    // 024 已在 setup 时跑过；把表建回来并删掉记账，模拟老库
    store.db.exec(`
        CREATE TABLE session_state (
            entity_id TEXT NOT NULL,
            bot_profile_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            collapsed INTEGER NOT NULL,
            entries TEXT NOT NULL,
            usage TEXT,
            log_seq INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (entity_id, bot_profile_id)
        )
    `);
    store.db.prepare('INSERT INTO session_state VALUES (?,?,?,?,?,?,?,?)').run(
        'room:1',
        'bot:1',
        3,
        0,
        JSON.stringify([{ message: { role: 'user', content: '表里的' }, origin: 'public' }]),
        null,
        2,
        Date.now(),
    );
    store.db.prepare("DELETE FROM schema_migrations WHERE id = 'session-storage'").run();
    store.db.close();
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    writeFileSync(
        join(dir, 'sessions', 'room_1__bot_1.json'),
        JSON.stringify([{ message: { role: 'user', content: '文件里的' }, origin: 'public' }]),
        'utf8',
    );
    return file;
}

describe('migrate-worker', () => {    it('备份 → 外置迁移 → 校验 → 报 summary（VACUUM 小库跳过）', () => {
        const dir = tmpRoot();
        const file = staleDb(dir);

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        expect(process.exitCode ?? 0).toBe(0);
        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);

        // 迁移步骤报出去了（页面靠它画进度），而且外置那步有进度分母
        const steps = events.filter((event) => event['kind'] === 'step').map((event) => event['event']);
        expect(steps.some((event) => (event as { id: string }).id === 'offload-tool-outputs')).toBe(true);

        const summary = events.find((event) => event['kind'] === 'summary') as Record<string, unknown> | undefined;
        expect(summary).toBeDefined();
        expect(String(summary!['offloadCheck'])).toContain('字节数一致');
        // 2026-11-29：备份搬进 migration/run/<时间戳-批次>/，不再平铺在数据根
        expect(String(summary!['backup'])).toContain(join('migration', 'run'));
        const batchRoot = join(dir, 'migration', 'run');
        expect(readdirSync(batchRoot).length).toBeGreaterThan(0);
        // 批次目录里要有 DB 与批次记录
        const batch = readdirSync(batchRoot)[0]!;
        expect(existsSync(join(batchRoot, batch, 'diy2.db'))).toBe(true);
        expect(existsSync(join(batchRoot, batch, 'manifest.json'))).toBe(true);
    });

    /**
     * 真库形状的回归（2026-11-30 实测踩到，之前所有测试都是空库所以没测出来）：
     *
     * 会话日志的首行**不一定是 checkpoint** —— checkpoint 是「一轮收尾」才写的，所以一个刚建好、
     * 第一轮还没跑完（或被打断）的房间，首行就是 `turn.start`。老的校验把这种合法文件判成损坏，
     * 于是真库迁移**全部成功之后**被整库回滚，页面报「会话校验失败」。
     */
    it('会话首行是 turn.start（第一轮未收尾）时，不能被判成损坏', () => {
        const dir = tmpRoot();
        const file = join(dir, 'diy2.db');
        const store = openStore(file);
        // 制造一条待跑：删掉最近这条的记账（up 是幂等的，重跑安全）
        store.db.prepare("DELETE FROM schema_migrations WHERE id = 'drop-primary-and-persona-ref'").run();
        store.db.close();

        // 真库里那种「新房间 + 第一轮没收尾」的会话文件
        mkdirSync(join(dir, 'sessions'), { recursive: true });
        writeFileSync(
            join(dir, 'sessions', 'task-new__bot-task-new.jsonl'),
            `${JSON.stringify({ type: 'turn.start', at: '2026-11-30T13:04:14.878+0800', turn: 1, turnId: 'turn-1' })}\n` +
                `${JSON.stringify({
                    type: 'append',
                    at: '2026-11-30T13:04:14.889+0800',
                    entries: [{ message: { role: 'user', content: '还没跑完的一轮' }, origin: 'public', turn: 1 }],
                })}\n`,
            'utf8',
        );

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
        const summary = events.find((event) => event['kind'] === 'summary') as Record<string, unknown> | undefined;

        // 关键判据：没有回滚、退出码 0，且校验认得这份文件
        expect(events.some((event) => event['kind'] === 'error')).toBe(false);
        expect(process.exitCode ?? 0).toBe(0);
        expect(String(summary?.['sessionCheck'])).toContain('1 份 .jsonl 首行可读');
        // 会话文件没被动过（迁移只改库，不重写会话）
        expect(
            JSON.parse(readFileSync(join(dir, 'sessions', 'task-new__bot-task-new.jsonl'), 'utf8').split('\n', 1)[0]!)
                .type,
        ).toBe('turn.start');
    });

    /**
     * 2026-12-01 真库实测：重写日志时旁证记录（`compact` / `step`）排在 checkpoint 前面，
     * 所以首行也可能是 `compact`。手写的类型白名单漏了它，迁移又被整库回滚。
     */
    it('会话首行是 compact（旁证记录排在最前）时，不能被判成损坏', () => {
        const dir = tmpRoot();
        const file = join(dir, 'diy2.db');
        const store = openStore(file);
        store.db.prepare("DELETE FROM schema_migrations WHERE id = 'drop-primary-and-persona-ref'").run();
        store.db.close();

        mkdirSync(join(dir, 'sessions'), { recursive: true });
        const journal = join(dir, 'sessions', 'bot-compact.jsonl');
        writeFileSync(
            journal,
            `${JSON.stringify({
                type: 'compact',
                at: '2026-12-01T12:21:43.000+0800',
                turn: 3,
                turnId: 'turn-3',
                strategy: 'simple',
                dropped: 5,
                before: { entries: 40, chars: 120000 },
                after: { entries: 12, chars: 30000 },
                durationMs: 900,
                summarized: true,
            })}\n` +
                `${JSON.stringify({
                    type: 'checkpoint',
                    at: '2026-12-01T12:21:44.000+0800',
                    turn: 3,
                    collapsed: 5,
                    logSeq: 40,
                    entries: [],
                })}\n`,
            'utf8',
        );

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
        const summary = events.find((event) => event['kind'] === 'summary') as Record<string, unknown> | undefined;

        expect(events.some((event) => event['kind'] === 'error')).toBe(false);
        expect(process.exitCode ?? 0).toBe(0);
        expect(String(summary?.['sessionCheck'])).toContain('1 份 .jsonl 首行可读');
        expect(JSON.parse(readFileSync(journal, 'utf8').split('\n', 1)[0]!).type).toBe('compact');
    });

    it('迁移失败时置 exitCode=1 并报 error（页面不能停在「迁移中」）', () => {
        const dir = tmpRoot();
        const file = join(dir, 'diy2.db');
        // 不是 SQLite 文件：开库必炸
        writeFileSync(file, 'not a database');

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        expect(process.exitCode).toBe(1);
        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
        expect(events.some((event) => event['kind'] === 'error')).toBe(true);
    });

    it('会话迁移：表内正文 / .json 迁成 .jsonl，校验通过，备份含 sessions/', () => {
        const dir = tmpRoot();
        const file = legacySessionDb(dir);

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        expect(process.exitCode ?? 0).toBe(0);
        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
        const summary = events.find((event) => event['kind'] === 'summary') as Record<string, unknown>;
        expect(String(summary['sessionCheck'])).toContain('1 份 .jsonl');
        expect(String(summary['backup'])).toContain(join('migration', 'run'));

        const db = new DatabaseSync(file, { readOnly: true });
        try {
            expect(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name='session_state'").get()).toBeUndefined();
        } finally {
            db.close();
        }
        const sessions = readdirSync(join(dir, 'sessions'));
        expect(sessions).toContain('bot_1.jsonl'); // 2026-11-30 起会话按 bot 一个文件
        expect(sessions).not.toContain('room_1__bot_1.json');

        // 备份目录里必须有 sessions（否则失败回滚只能救 DB，救不了正文）
        const batchRoot = join(dir, 'migration', 'run');
        const backupDir = readdirSync(batchRoot)[0]!;
        expect(existsSync(join(batchRoot, backupDir, 'sessions', 'room_1__bot_1.json'))).toBe(true);
    });

    it('会话迁移失败 ⇒ 自动回滚 DB 与 sessions（页面拿到 rolledBack）', () => {
        const dir = tmpRoot();
        const file = legacySessionDb(dir);
        // 把 sessions 变成文件：迁移写 .jsonl 必失败；备份里也没有 sessions 可拷
        rmSync(join(dir, 'sessions'), { recursive: true, force: true });
        writeFileSync(join(dir, 'sessions'), 'block', 'utf8');

        const lines: string[] = [];
        const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
            lines.push(String(chunk));
            return true;
        });
        try {
            runMigrationWorker(file);
        } finally {
            spy.mockRestore();
        }

        expect(process.exitCode).toBe(1);
        const events = lines
            .filter((line) => line.startsWith('@@'))
            .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
        const error = events.find((event) => event['kind'] === 'error') as Record<string, unknown>;
        expect(error['rolledBack']).toBe(true);
        expect(String(error['message'])).toContain('已回滚到备份');

        // DB 回到迁移前：旧表还在，行还在；sessions 文件被清掉（备份里没有它）
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            expect(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name='session_state'").get()).toBeDefined();
            const count = (db.prepare('SELECT COUNT(*) AS n FROM session_state').get() as { n: number }).n;
            expect(count).toBe(1);
        } finally {
            db.close();
        }
        expect(existsSync(join(dir, 'sessions'))).toBe(false);
    });
});
