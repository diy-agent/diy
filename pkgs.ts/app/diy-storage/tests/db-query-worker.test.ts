// db-query-worker.test.ts —— `api.db.query` 的常驻 tinypool worker（runtime: child_process）：
// 隔离 + 超时 + 生命周期 + 自愈 + 看门狗（2026-12-21 事故）。
//
// 事故：主线程里同步跑 SQLite 的 `search_text LIKE '%…%'` 全表扫（2.3GB 库）卡死事件循环
// 13 分钟，`/api/info` 探活超时。现在查询跑在 tinypool 的常驻子进程里（一个只读连接跨任务复用）：
// 主线程不等 SQLite；单条超时 abort → tinypool 杀 worker 并自动重起；父进程被 kill 时
// worker 的看门狗线程自行退出（tinypool 管不到父被 SIGKILL 的孤儿）。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import Tinypool from 'tinypool';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DB_QUERY_ENV } from '../src/db-query-env';
import { createDbQueryRunner, resolveWorkerEntry, type DbQueryRunner } from '../src/db-query-runner';

const WORKER_TS = fileURLToPath(new URL('../src/db-query-worker.ts', import.meta.url));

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

function baseEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
    }
    return env;
}

/** 绕过 runner 直接建一个 tinypool（看门狗测试要换 env 的 parentPid / timeoutMs） */
function rawPool(dbPath: string, opts: { timeoutMs: number; parentPid: number }): Tinypool {
    const env = baseEnv();
    env[DB_QUERY_ENV.dbPath] = dbPath;
    env[DB_QUERY_ENV.timeoutMs] = String(opts.timeoutMs);
    env[DB_QUERY_ENV.parentPid] = String(opts.parentPid);
    const pool = new Tinypool({
        runtime: 'child_process',
        filename: WORKER_TS,
        minThreads: 1,
        maxThreads: 1,
        env,
        // 源码态 worker 是 TS：fork 时用同进程加载器（不用 tsx CLI 的 wrapper）
        execArgv: ['--import', 'tsx'],
    });
    // worker 意外退出时 tinypool 会在池上发 error；不挂监听器会变未捕获异常
    pool.on('error', () => {});
    return pool;
}

describe('api.db.query —— tinypool 常驻 worker：隔离 + 超时 + 自愈', () => {
    let dir: string;
    let dbPath: string;
    const runners: DbQueryRunner[] = [];
    const makeRunner = (opts?: { timeoutMs?: number }): DbQueryRunner => {
        const runner = createDbQueryRunner(dbPath, opts);
        runners.push(runner);
        return runner;
    };
    afterEach(async () => {
        for (const runner of runners.splice(0)) runner.dispose();
        await sleep(20);
    });
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy-db-query-worker-'));
        dbPath = join(dir, 'diy.db');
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

    it('写语句被拒（只读护栏在 worker 里照常生效，错误文案原样带回）', async () => {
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
        // warm() 幂等：已在跑就什么都不做（同一个 pid）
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

    it('单条超时后 tinypool 自动补新 worker，后续查询可用', async () => {
        const runner = makeRunner({ timeoutMs: 600 });
        await expect(runner.query({ sql: SLOW_SQL })).rejects.toThrow(/超时/);
        // 新 worker 起好前查询会被排队（也占超时 600ms）—— 重试到成功
        let ok = false;
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
            try {
                const out = await runner.query({ sql: 'SELECT COUNT(*) AS n FROM t' });
                expect(out.rows).toEqual([{ n: 3 }]);
                ok = true;
                break;
            } catch {
                await sleep(150);
            }
        }
        expect(ok).toBe(true);
    }, 20_000);

    it('worker 意外退出后自动重起（health pid 换新、查询可用）', async () => {
        const runner = makeRunner();
        await runner.query({ sql: 'SELECT 1 AS x' });
        const oldPid = runner.health().pid;
        expect(typeof oldPid).toBe('number');
        process.kill(oldPid as number, 'SIGKILL');
        const replaced = await waitFor(() => {
            const h = runner.health();
            return h.alive && h.pid !== oldPid;
        }, 6_000);
        expect(replaced).toBe(true);
        let ok = false;
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
            try {
                const out = await runner.query({ sql: 'SELECT 2 AS y' });
                expect(out.rows).toEqual([{ y: 2 }]);
                ok = true;
                break;
            } catch {
                await sleep(150);
            }
        }
        expect(ok).toBe(true);
    }, 20_000);
});

describe('api.db.query —— worker 看门狗（父进程死了不留孤儿 / 自超时）', () => {
    let dir: string;
    let dbPath: string;
    const pools: Tinypool[] = [];
    afterEach(async () => {
        for (const pool of pools.splice(0)) {
            await pool.destroy().catch(() => {});
        }
    });
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy-db-query-orphan-'));
        dbPath = join(dir, 'diy.db');
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        db.close();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('父进程被 SIGKILL 后 worker 自行退出（看门狗探 parentPid）', async () => {
        // 造一个「父进程」：它死了之后 worker 的 parentPid 探活会 ESRCH
        const fakeParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        const fakePid = fakeParent.pid;
        if (fakePid === undefined) throw new Error('fake parent 没起来');
        const pool = rawPool(dbPath, { timeoutMs: 60_000, parentPid: fakePid });
        pools.push(pool);
        try {
            const pending = pool.run({ sql: SLOW_SQL }, { signal: AbortSignal.timeout(60_000) });
            await sleep(600);
            const pid = pool.threads[0]?.threadId;
            expect(typeof pid).toBe('number');
            let settled = false;
            void pending.then(
                () => {
                    settled = true;
                },
                () => {
                    settled = true;
                },
            );
            expect(settled).toBe(false);
            fakeParent.kill('SIGKILL');
            // worker 自 SIGKILL → tinypool 把它当「意外退出」拒掉在途任务
            await expect(pending).rejects.toThrow();
            const dead = await waitFor(() => {
                try {
                    process.kill(pid as number, 0);
                    return false;
                } catch {
                    return true;
                }
            }, 2_000);
            expect(dead).toBe(true);
        } finally {
            fakeParent.kill('SIGKILL');
        }
    }, 20_000);

    it('worker 自带看门狗也会按时自超时（不依赖父进程的 AbortSignal）', async () => {
        const pool = rawPool(dbPath, { timeoutMs: 400, parentPid: process.pid });
        pools.push(pool);
        const started = Date.now();
        await expect(pool.run({ sql: SLOW_SQL })).rejects.toThrow(/exit/i);
        expect(Date.now() - started).toBeLessThan(5_000);
    }, 20_000);
});

describe('db-query-runner 入口选择（源码态 / tsc 产物 / 打包产物）', () => {
    it('只有 .js（dev 经 node_modules 解析到 dist）→ 选 .js，不加 tsx', () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-worker-entry-'));
        try {
            writeFileSync(join(dir, 'db-query-worker.js'), '// compiled');
            const entry = resolveWorkerEntry(dir);
            expect(entry.filename).toBe(join(dir, 'db-query-worker.js'));
            expect(entry.needsTsx).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('.ts 与 .js 都在（源码仓）→ 优先 .ts 并带 tsx', () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-worker-entry-'));
        try {
            writeFileSync(join(dir, 'db-query-worker.ts'), '// src');
            writeFileSync(join(dir, 'db-query-worker.js'), '// compiled');
            const entry = resolveWorkerEntry(dir);
            expect(entry.filename).toBe(join(dir, 'db-query-worker.ts'));
            expect(entry.needsTsx).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('只有 .mjs（打包产物目录）→ 选 .mjs，不加 tsx', () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-worker-entry-'));
        try {
            writeFileSync(join(dir, 'db-query-worker.mjs'), '// bundle');
            const entry = resolveWorkerEntry(dir);
            expect(entry.filename).toBe(join(dir, 'db-query-worker.mjs'));
            expect(entry.needsTsx).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
