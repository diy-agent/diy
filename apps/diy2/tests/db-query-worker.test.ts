// db-query-worker.test.ts —— `api.db.query` 的**常驻子进程**：隔离 + 超时 + 生命周期 + 自愈
// （2026-12-21 事故）。
//
// 事故：主线程里同步跑 SQLite 的 `search_text LIKE '%…%'` 全表扫（2.3GB 库）卡死事件循环
// 13 分钟，`/api/info` 探活超时。现在查询跑在一个**常驻**子进程里（连接跨查询复用，
// 不再每次摊启动成本）：主线程不等 SQLite；单条超时 SIGKILL worker 并报错；
// 父进程被 kill 时子进程靠看门狗线程自行退出；worker 意外退出自动重起。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
    createDbQueryRunner,
    spawnDbQueryWorkerProcess,
    type DbQueryRunner,
} from '../server/db-query-worker';

const SLOW_SQL =
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000) SELECT count(*) AS n FROM c';

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等条件成立（最多 ms 毫秒） */
async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (check()) return true;
        await sleep(50);
    }
    return check();
}

describe('api.db.query —— 常驻子进程隔离 + 超时强杀', () => {
    let dir: string;
    let dbPath: string;
    const runners: DbQueryRunner[] = [];
    const makeRunner = (opts?: { timeoutMs?: number }): DbQueryRunner => {
        const runner = createDbQueryRunner(dbPath, opts);
        runners.push(runner);
        return runner;
    };
    afterEach(() => {
        for (const runner of runners.splice(0)) runner.dispose();
    });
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
        const runner = makeRunner();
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
        const runner = makeRunner();
        await expect(runner.query({ sql: "INSERT INTO t (name) VALUES ('z')" })).rejects.toThrow(/只允许只读查询/);
        const out = await runner.query({ sql: 'SELECT COUNT(*) AS n FROM t' });
        expect(out.rows).toEqual([{ n: 3 }]);
    }, 15_000);

    it('常驻复用：连续两次查询同一个 worker（第二次毫秒级，不再摊启动成本）', async () => {
        const runner = makeRunner();
        await runner.query({ sql: 'SELECT COUNT(*) AS n FROM t' });
        const first = runner.health();
        expect(first.alive).toBe(true);
        expect(first.ready).toBe(true);
        expect(typeof first.pid).toBe('number');
        const started = Date.now();
        const out = await runner.query({ sql: 'SELECT id FROM t WHERE id = ?', params: [2] });
        expect(out.rows).toEqual([{ id: 2 }]);
        expect(Date.now() - started).toBeLessThan(200);
        expect(runner.health().pid).toBe(first.pid);
        // warm() 幂等：已在跑就什么都不做
        runner.warm();
        expect(runner.health().pid).toBe(first.pid);
    }, 15_000);

    it('慢查询超时被杀：主线程不被阻塞（timer 照常转）', async () => {
        const runner = makeRunner({ timeoutMs: 500 });
        let ticks = 0;
        const interval = setInterval(() => {
            ticks += 1;
        }, 25);
        const started = Date.now();
        await expect(runner.query({ sql: SLOW_SQL })).rejects.toThrow(/超时/);
        clearInterval(interval);
        // 主线程没被同步 SQLite 占住：等待期间 timer 应该照常触发（事件循环活着）
        expect(ticks).toBeGreaterThanOrEqual(5);
        expect(Date.now() - started).toBeLessThan(5_000);
    }, 15_000);

    it('dispose 杀掉常驻 worker 并拒绝在途查询（app 关停清理）', async () => {
        const runner = makeRunner({ timeoutMs: 60_000 });
        const pending = runner.query({ sql: SLOW_SQL });
        await sleep(400);
        expect(runner.health().alive).toBe(true);
        runner.dispose();
        await expect(pending).rejects.toThrow(/已取消/);
        expect(runner.health().alive).toBe(false);
    }, 15_000);

    it('单条超时后自动重起新 worker，后续查询可用', async () => {
        const runner = makeRunner({ timeoutMs: 900 });
        await expect(runner.query({ sql: SLOW_SQL })).rejects.toThrow(/超时/);
        // 退避 300ms + tsx 加载 → 等新 worker ready
        const up = await waitFor(() => {
            const h = runner.health();
            return h.alive && h.ready;
        }, 6_000);
        expect(up).toBe(true);
        const out = await runner.query({ sql: 'SELECT COUNT(*) AS n FROM t' });
        expect(out.rows).toEqual([{ n: 3 }]);
    }, 20_000);

    it('worker 意外退出后自动重起（health 恢复、pid 换新、查询可用）', async () => {
        const runner = makeRunner();
        await runner.query({ sql: 'SELECT 1 AS x' });
        const oldPid = runner.health().pid;
        expect(typeof oldPid).toBe('number');
        process.kill(oldPid as number, 'SIGKILL');
        const up = await waitFor(() => {
            const h = runner.health();
            return h.alive && h.ready && h.pid !== oldPid;
        }, 6_000);
        expect(up).toBe(true);
        const out = await runner.query({ sql: 'SELECT 2 AS y' });
        expect(out.rows).toEqual([{ y: 2 }]);
    }, 20_000);
});

describe('api.db.query —— 子进程生命周期兜底（父进程死了不留孤儿）', () => {
    let dir: string;
    let dbPath: string;
    const children: Array<ReturnType<typeof spawnDbQueryWorkerProcess>> = [];
    afterEach(() => {
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    });
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-db-query-orphan-'));
        dbPath = join(dir, 'diy2.db');
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        db.close();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('父进程被 SIGKILL 后常驻子进程自行退出（看门狗探 parentPid）', async () => {
        // 造一个「父进程」：它死了之后子进程的 parentPid 探活会 ESRCH
        const fakeParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        const fakePid = fakeParent.pid;
        if (fakePid === undefined) throw new Error('fake parent 没起来');
        try {
            const child = spawnDbQueryWorkerProcess(dbPath, 60_000, fakePid);
            children.push(child);
            const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
            child.stdin?.write(`${JSON.stringify({ id: 1, input: { sql: SLOW_SQL } })}\n`);
            await sleep(500);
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
        children.push(child);
        const closed = new Promise<NodeJS.Signals | null>((resolve) =>
            child.once('close', (_code, signal) => resolve(signal)),
        );
        child.stdin?.write(`${JSON.stringify({ id: 1, input: { sql: SLOW_SQL } })}\n`);
        const started = Date.now();
        const signal = await closed;
        expect(signal).toBe('SIGKILL');
        expect(Date.now() - started).toBeLessThan(5_000);
    }, 20_000);
});
