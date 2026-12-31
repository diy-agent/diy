// db-query-runner.ts —— `api.db.query` 的**常驻 worker 管理器**（tinypool，`runtime: 'child_process'`）。
//
// 为什么是 tinypool（2026-12-21 调研）：隔离必须是**独立进程** + SIGKILL —— worker_threads
// 的 `terminate()` 会被同步 SQLite 调用卡住（实测 30M 递归 CTE 等了 11.8s 才返回）。tinypool 2.x
// 有 `runtime: 'child_process'`（fork 子进程 + IPC）：任务超时用 `AbortSignal` abort →
// 它 SIGTERM 杀 worker（1s 后 SIGKILL 兜底）→ 自动补新 worker；池/队列/回收都是现成的。
//
// 仍然由我们兜的四件事（tinypool 不管）：
//   · **父进程被 SIGKILL 的孤儿**：实测 tinypool 的 fork 子进程不随父死 → worker 里的
//     看门狗线程自己退出（见 ./db-query-worker 文件头）；
//   · `pool.on('error')`：worker 意外退出时 tinypool 在池上发 `error`（没监听器 = 未捕获异常
//     崩掉父进程）；池自己会移除死 worker 并按 `minThreads` 补新的，这里只兜住事件；
//   · 错误语义：超时 → `db/timeout` 文案；`dispose()` 期间在途任务 → `db/disposed`；
//   · 生命周期：`warm()`（提前起 worker，首条查询不吃加载成本）/ `dispose()`（app.close 调）/
//     `health()`（alive + pid + ready）。
//
// 源码态（dev 测试走 src）worker 是 `db-query-worker.ts`，fork 时靠 `execArgv: ['--import', 'tsx']`
// 直接加载 TS；dev 经 node_modules 解析到包时，import.meta.dirname 落在 `dist/`（tsc 产物
// `db-query-worker.js`，不是 .ts / .mjs）；打包产物态是 bundle 同目录的 `db-query-worker.mjs`。
// 所以入口按**实际存在的文件**探测（resolveWorkerEntry），不能只看 .ts / .mjs 两种。
// **tinypool 自己不能被 vite 打进 bundle**：它按 `import.meta.url` 找自己的
// `dist/entry/process.js`（fork 的入口）——更新 `vite.server.config.ts` 里放 external，
// 靠 `apps/diy/package.json` 的 dependencies 在运行时装上。

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import Tinypool from 'tinypool';

import { nodeChildEnv } from '@diy-agent/os';

import { DB_QUERY_ENV } from './db-query-env';
import type { DbQueryInput, DbQueryResult } from './db-read';

/** `api.db.query` 单条查询超时（毫秒）：超了 abort 任务 → 杀 worker → 下次查询用新 worker */
export const DB_QUERY_TIMEOUT_MS = 2000;

/** worker 入口：filename + 是否需要 tsx 加载 TS（dev 经 node_modules 解析到 dist 时是 tsc 产物 .js） */
export interface WorkerEntry {
    filename: string;
    needsTsx: boolean;
}

/**
 * 按优先级探测 worker 入口：源码态 `db-query-worker.ts`（带 tsx）
 * → dev 经包解析到 `dist/` 的 tsc 产物 `db-query-worker.js`
 * → 打包产物 `db-query-worker.mjs`（缺省幂底：都不存在时仍报 .mjs，错误信息能看出预期文件名）。
 */
export function resolveWorkerEntry(dir: string): WorkerEntry {
    const ts = join(dir, 'db-query-worker.ts');
    if (existsSync(ts)) return { filename: ts, needsTsx: true };
    const js = join(dir, 'db-query-worker.js');
    if (existsSync(js)) return { filename: js, needsTsx: false };
    return { filename: join(dir, 'db-query-worker.mjs'), needsTsx: false };
}

/** 常驻 worker 的健康快照（`DbQueryRunner.health()`） */
export interface DbQueryHealth {
    /** 池里有没有活着的 worker */
    alive: boolean;
    /** worker 进程 pid（child_process 运行时的 `threadId` 就是 pid） */
    pid?: number;
    /** 有 worker 承接任务（tinypool 会在它就绪前排队，这里表示池里 worker 句柄已在） */
    ready: boolean;
}

export interface DbQueryRunner {
    /** 跑一条只读查询（复用常驻 worker）；单条超时（缺省 `DB_QUERY_TIMEOUT_MS`）→ 杀 worker 并 reject */
    query(input: DbQueryInput): Promise<DbQueryResult>;
    /** 预热：提前把常驻 worker 起起来（幂等；app 监听成功后调，首条查询不吃加载成本） */
    warm(): void;
    /** 杀掉常驻 worker（app 关停时调；之后查询一律拒绝） */
    dispose(): void;
    /** 健康快照：worker 活着 / pid / ready */
    health(): DbQueryHealth;
}

/**
 * 子进程环境：tinypool 的 `env` 是**整份替换**（fork 时 `env: options.env`）——先把 process.env
 * 抄全，再带三个查询 worker 变量。Electron 下加 `ELECTRON_RUN_AS_NODE=1`（fork 用同一 execPath）。
 */
function workerEnv(dbPath: string, timeoutMs: number): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
    }
    env[DB_QUERY_ENV.dbPath] = dbPath;
    env[DB_QUERY_ENV.timeoutMs] = String(timeoutMs);
    env[DB_QUERY_ENV.parentPid] = String(process.pid);
    // Electron 里 fork 的 Node 子进程要带 ELECTRON_RUN_AS_NODE=1（环境事实在 @diy-agent/os）
    return nodeChildEnv(env);
}

/**
 * 父进程侧查询器：一个常驻 tinypool worker（`minThreads=maxThreads=1`，懒起 / warm 预热）。
 *
 * - 单条超时 → `AbortSignal.timeout` abort → tinypool 杀 worker 并自动补新的；
 * - worker 意外退出 → 在途任务报错、池里补新 worker（`pool.on('error')` 兜住事件不崩进程）；
 * - `dispose()`（app.close）→ destroy 池（杀 worker）+ 拒绝在途任务。
 */
export function createDbQueryRunner(dbPath: string, options?: { timeoutMs?: number }): DbQueryRunner {
    const timeoutMs = options?.timeoutMs ?? DB_QUERY_TIMEOUT_MS;
    let pool: Tinypool | undefined;
    let disposed = false;

    const ensurePool = (): Tinypool => {
        if (pool !== undefined) return pool;
        // sync-io-ok: 只在第一次起池时探一次入口（之后走缓存 pool）
        const entry = resolveWorkerEntry(import.meta.dirname);
        const created = new Tinypool({
            runtime: 'child_process',
            filename: entry.filename,
            minThreads: 1,
            maxThreads: 1,
            env: workerEnv(dbPath, timeoutMs),
            ...(entry.needsTsx ? { execArgv: ['--import', 'tsx'] } : {}),
        });
        // worker 意外退出时 tinypool 会在池上 emit('error')；不挂监听器 = 未捕获异常崩父进程
        created.on('error', () => {
            /* 池自己会移除死 worker 并按 minThreads 补新的，这里只兜住事件 */
        });
        pool = created;
        return created;
    };

    return {
        query(input: DbQueryInput): Promise<DbQueryResult> {
            if (disposed) {
                return Promise.reject(
                    new Error('db.query 已取消（服务已关停：runner 已 dispose）', {
                        cause: { code: 'db/disposed' },
                    }),
                );
            }
            const active = ensurePool();
            const signal = AbortSignal.timeout(timeoutMs);
            return active.run(input, { signal }).then(
                (result: unknown) => result as DbQueryResult,
                (error: unknown) => {
                    if (disposed) {
                        throw new Error('db.query 已取消（服务关停：runner 已 dispose）', {
                            cause: { code: 'db/disposed' },
                        });
                    }
                    if (signal.aborted) {
                        throw new Error(
                            `db.query 超时（>${String(timeoutMs)}ms），已强杀查询子进程。慢 SQL 不会阻塞主进程；` +
                                '请加索引 / 过滤条件，大表全文搜索走对应 *_fts 表（FTS trigram）',
                            { cause: { code: 'db/timeout' } },
                        );
                    }
                    // tinypool 把 worker 里抛的错序列化成 `{ name, stack, message }`（不是 Error 实例）——
                    // 不还原成 Error 的话文案会变成 `[object Object]`（只读护栏等错误得原样给模型看）
                    if (
                        typeof error === 'object' &&
                        error !== null &&
                        typeof (error as { message?: unknown }).message === 'string'
                    ) {
                        const serialized = error as { message: string; stack?: unknown };
                        const restored = new Error(serialized.message);
                        if (typeof serialized.stack === 'string') restored.stack = serialized.stack;
                        throw restored;
                    }
                    throw error instanceof Error ? error : new Error(String(error));
                },
            );
        },
        warm(): void {
            if (disposed) return;
            ensurePool();
        },
        dispose(): void {
            disposed = true;
            const active = pool;
            pool = undefined;
            if (active !== undefined) {
                // destroy 是异步的：内部先同步对 worker 发 SIGTERM（进程随即退出也能带走它）
                void active.destroy().catch(() => {});
            }
        },
        health(): DbQueryHealth {
            const worker = pool?.threads[0];
            if (worker === undefined) return { alive: false, ready: false };
            return {
                alive: true,
                ready: true,
                ...(worker.threadId === undefined ? {} : { pid: worker.threadId }),
            };
        },
    };
}
