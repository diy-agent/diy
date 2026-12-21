// db-query-worker.test.ts —— `api.db.query` 的**子进程隔离 + 超时 + 生命周期**（2026-12-21 事故）。
//
// 事故：主线程里同步跑 SQLite 的 `search_text LIKE '%…%'` 全表扫（2.3GB 库）卡死事件循环
// 13 分钟，`/api/info` 探活超时。现在每次查询起独立子进程：主线程不等 SQLite；
// 超过超时时间 SIGKILL 子进程并报错；父进程被 kill 时子进程靠看门狗线程自行退出。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDbQueryRunner, spawnDbQueryWorkerProcess } from '../server/db-query-worker';

const SLOW_SQL =
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000) SELECT count(*) AS n FROM c';

describe('api.db.query —— 子进程隔离 + 超时强杀', () => {
    let dir: string;
    let dbPath: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-db-query-worker-'));
        dbPath = join(dir, 'diy2.db');
        const db = new DatabaseSync(dbPath);
        db.exec(`
            CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);
            INSERT INTO t (name) VALUES ('a'), ('b'), ('c');
        `);
        db.close();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('子进程里返回列与行', async () => {
        const runner = createDbQueryRunner(dbPath);
        const out = await runner.query({ sql: 'SELECT id, name FROM t ORDER BY id' });
        expect(out.columns).toEqual(['id', 'name']);
        expect(out.rows).toEqual([
            { id: 1, name: 'a' },
            { id: 2, name: 'b' },
            { id: 3, name: 'c' },
        ]);
        expect(out.count).toBe(3);
    }, 15_000);

    it('写语句被拒（只读护栏在子进程里照常生效，错误原样带回）', async () => {
        const runner = createDbQueryRunner(dbPath);
        await expect(runner.query({ sql: "INSERT INTO t (name) VALUES ('z')" })).rejects.toThrow(/只允许只读查询/);
        const out = await runner.query({ sql: 'SELECT COUNT(*) AS n FROM t' });
        expect(out.rows).toEqual([{ n: 3 }]);
    }, 15_000);

    it('慢查询超时被杀：主线程不被阻塞（timer 照常转），挂起后下一次查询仍可用', async () => {
        const runner = createDbQueryRunner(dbPath, { timeoutMs: 400 });
        let ticks = 0;
        const interval = setInterval(() => {
            ticks += 1;
        }, 25);
        const started = Date.now();
        await expect(runner.query({ sql: SLOW_SQL })).rejects.toThrow(/超时/);
        clearInterval(interval);
        const elapsed = Date.now() - started;
        // 主线程没被同步 SQLite 占住：等待期间 timer 应该照常触发（事件循环活着）
        expect(ticks).toBeGreaterThanOrEqual(5);
        expect(elapsed).toBeLessThan(5_000);
        // 子进程被杀掉之后：新查询起新子进程，仍能正常答（用缺省 2s 超时 —— 400ms 的测试超时
        // 在并行负载下会把 tsx 冷启动也掐掉）
        const out = await createDbQueryRunner(dbPath).query({ sql: 'SELECT COUNT(*) AS n FROM t' });
        expect(out.rows).toEqual([{ n: 3 }]);
    }, 15_000);

    it('dispose 杀掉还在跑的查询子进程（app 关停清理）', async () => {
        const runner = createDbQueryRunner(dbPath, { timeoutMs: 60_000 });
        const pending = runner.query({ sql: SLOW_SQL });
        await new Promise((resolve) => setTimeout(resolve, 400));
        runner.dispose();
        await expect(pending).rejects.toThrow(/已取消/);
    }, 15_000);
});

describe('api.db.query —— 子进程生命周期兜底（父进程死了不留孤儿）', () => {
    let dir: string;
    let dbPath: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-db-query-orphan-'));
        dbPath = join(dir, 'diy2.db');
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        db.close();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('父进程被 SIGKILL 后查询子进程自行退出（看门狗探 parentPid + 自超时）', async () => {
        // 造一个「父进程」：它死了之后子进程的 parentPid 探活会 ESRCH
        const fakeParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        const fakePid = fakeParent.pid;
        if (fakePid === undefined) throw new Error('fake parent 没起来');
        try {
            const child = spawnDbQueryWorkerProcess(dbPath, 60_000, fakePid);
            const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
            child.stdin?.end(JSON.stringify({ sql: SLOW_SQL }));
            await new Promise((resolve) => setTimeout(resolve, 500));
            let exited = false;
            void closed.then(() => {
                exited = true;
            });
            expect(exited).toBe(false);
            fakeParent.kill('SIGKILL');
            await Promise.race([
                closed,
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('父进程没了但查询子进程还活着（孤儿）')), 4_000),
                ),
            ]);
        } finally {
            fakeParent.kill('SIGKILL');
        }
    }, 20_000);

    it('子进程自带看门狗也会按时自超时（不依赖父进程的 timer）', async () => {
        const child = spawnDbQueryWorkerProcess(dbPath, 400, process.pid);
        const closed = new Promise<NodeJS.Signals | null>((resolve) =>
            child.once('close', (_code, signal) => resolve(signal)),
        );
        child.stdin?.end(JSON.stringify({ sql: SLOW_SQL }));
        const started = Date.now();
        const signal = await closed;
        expect(signal).toBe('SIGKILL');
        expect(Date.now() - started).toBeLessThan(5_000);
    }, 20_000);
});
