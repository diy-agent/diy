// async.test.ts —— @diy-agent/sqlite 异步端口（Phase 2）：inline / isolated 两种模式、
// 只读分权、isolated 下慢查询不阻塞主线程 + 超时杀 worker + 自动重起。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openAsyncDb } from '../src/index';

let dir = '';
afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
});

describe('@diy-agent/sqlite 异步端口（inline / isolated）', () => {
    it('inline 模式：await 读写正常；只读连接拒写', async () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-async-inline-'));
        const file = join(dir, 'x.db');
        const db = openAsyncDb(file);
        await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        await db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        expect(await db.prepare('SELECT v FROM t WHERE id = 1').get()).toEqual({ v: 'a' });
        expect(await db.prepare('SELECT count(*) AS n FROM t').all()).toEqual([{ n: 1 }]);
        await db.close();
        const ro = openAsyncDb(file, { readOnly: true });
        expect(await ro.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
        // 读口的语句不暴露 run（与同步端口同口径；写由 SQLite 的只读连接自己拒）
        expect('run' in ro.prepare('SELECT 1')).toBe(false);
        await ro.close();
    });

    it('isolated 模式：tinypool child_process 里读写；只读拒写', async () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-async-worker-'));
        const file = join(dir, 'x.db');
        const db = openAsyncDb(file, { isolated: true });
        await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        await db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        expect(await db.prepare('SELECT v FROM t WHERE id = 1').get()).toEqual({ v: 'a' });
        expect(await db.prepare('SELECT count(*) AS n FROM t').all()).toEqual([{ n: 1 }]);
        await db.close();
        const ro = openAsyncDb(file, { readOnly: true, isolated: true });
        expect(await ro.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
        expect('run' in ro.prepare('SELECT 1')).toBe(false);
        await ro.close();
    }, 20_000);

    it('isolated 慢查询不阻塞主线程：timer 照常转；超时杀 worker；下一查询自动重起', async () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-async-slow-'));
        const file = join(dir, 'x.db');
        const db = openAsyncDb(file, { isolated: true, timeoutMs: 1200 });
        await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        await db.prepare('INSERT INTO t (id) VALUES (1)').run();
        let ticks = 0;
        const interval = setInterval(() => {
            ticks += 1;
        }, 20);
        const started = Date.now();
        await expect(
            db
                .prepare(
                    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000) SELECT count(*) AS n FROM c',
                )
                .get(),
        ).rejects.toThrow(/超时/);
        clearInterval(interval);
        expect(ticks).toBeGreaterThanOrEqual(5);
        expect(Date.now() - started).toBeLessThan(5_000);
        // worker 被杀后 tinypool 自动补新的；文件库数据还在
        expect(await db.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
        await db.close();
    }, 20_000);
});
