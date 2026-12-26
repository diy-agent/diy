// async.ts —— `@diy-agent/sqlite` 的**异步端口**（Phase 2）：调用方 `await`，装配点决定
// 是 in-process（inline）还是独立子进程（isolated，tinypool child_process）执行。
//
// 为什么要有它（用户 2026-12-21）：「不是快慢的问题，是卡住后整个 app 卡死的问题」——
//   任何一条 SQL 都可能意外变慢（全表扫 / 缺索引 / 锁等待），只要它在主线程同步跑，
//   事件循环就被占住、UI 与探活一起没反应。所以 DB 访问要能**按装配配置**放到独立进程里，
//   并且接口是 Promise —— 调用点 `await`，不阻塞主线程。
//
// 两种模式（`openAsyncDb(file, { isolated })`）：
//   · `isolated: false`（缺省）—— inline：包一层 `openDb` 的同步端口，方法返回 Promise
//     （接口一致，但仍在主线程同步执行；等价于今天的行为，零额外进程）。
//   · `isolated: true` —— worker：tinypool（runtime: 'child_process'）里跑同一个
//     `openDb`，主线程只剩 IPC；单条超时（缺省 5000ms）`AbortSignal` → tinypool 杀 worker
//     并自动补新的；worker 里带父进程存活看门狗（父被 SIGKILL 不留孤儿）。
//
// 接口分权与同步端口一致：`AsyncDbReader`（prepare 的语句没有 run） / `AsyncDbWriter`（+exec）。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';

import Tinypool from 'tinypool';

import { nodeChildEnv } from '@diy-agent/os';

import {
    openDb,
    type DbReadStatement,
    type DbReader,
    type DbWriter,
    type DbWriteStatement,
    type OpenDbOptions,
} from './index';

/** 异步读语句（get / all） */
export interface AsyncDbStatement {
    get(...params: SQLInputValue[]): Promise<unknown>;
    all(...params: SQLInputValue[]): Promise<unknown[]>;
}

/** 异步写语句（+ run） */
export interface AsyncDbWriteStatement extends AsyncDbStatement {
    run(...params: SQLInputValue[]): Promise<{ changes: number | bigint; lastInsertRowid: number | bigint }>;
}

/** 异步只读端口 */
export interface AsyncDbReader {
    prepare(sql: string): AsyncDbStatement;
    close(): Promise<void>;
}

/** 异步读写端口（AsyncDbReader 的超集） */
export interface AsyncDbWriter extends AsyncDbReader {
    prepare(sql: string): AsyncDbWriteStatement;
    exec(sql: string): Promise<void>;
}

export interface OpenAsyncDbOptions extends OpenDbOptions {
    /**
     * 是否放到独立子进程执行（缺省 false = inline，主线程同步执行，只是接口是 Promise）。
     * 装配点按配置决定 —— 例如生产服务器开 isolated，测试 / CLI 用 inline。
     */
    isolated?: boolean;
    /** isolated 时单条语句超时（毫秒，缺省 5000；0 = 不设超时）。超时 → 杀 worker 并 reject */
    timeoutMs?: number;
}

/** worker 模块位置：源码态 `worker-entry.ts`（`--import tsx` 加载）；产物态同目录 `sqlite-worker.mjs` */
const WORKER_TS = join(import.meta.dirname, 'worker-entry.ts');
const WORKER_MJS = join(import.meta.dirname, 'sqlite-worker.mjs');

const ENV = {
    dbPath: 'DIY2_ASYNC_DB_PATH',
    readOnly: 'DIY2_ASYNC_DB_READONLY',
    busyTimeout: 'DIY2_ASYNC_DB_BUSY_TIMEOUT',
    wal: 'DIY2_ASYNC_DB_WAL',
    parentPid: 'DIY2_ASYNC_DB_PARENT_PID',
} as const;

/**
 * 把同步端口包成异步端口（inline 模式；仍在主线程执行）。
 * 只读连接**不包 run**（与同步端口 `DbReader` 同口径：读口拿不到写语句）。
 */
function inlineAsync(db: DbWriter, readOnly: boolean): AsyncDbReader | AsyncDbWriter {
    const prepare = (sql: string): AsyncDbStatement | AsyncDbWriteStatement => {
        const stmt = db.prepare(sql) as DbReadStatement | DbWriteStatement;
        const base: AsyncDbStatement = {
            get: async (...params: SQLInputValue[]) => stmt.get(...params),
            all: async (...params: SQLInputValue[]) => stmt.all(...params) as unknown[],
        };
        if (readOnly) return base;
        const write = stmt as DbWriteStatement;
        return {
            ...base,
            run: async (...params: SQLInputValue[]) => write.run(...params),
        };
    };
    return {
        prepare,
        close: async () => db.close(),
        ...(readOnly ? {} : { exec: async (sql: string) => db.exec(sql) }),
    } as unknown as AsyncDbReader | AsyncDbWriter;
}

/**
 * 把一条**已经开好的**同步端口包成异步端口（inline；共用同一连接，不重新开库）。
 *
 * 与 `openAsyncDb` 的区别：后者自己开库；这里给「已经握着同步端口」的调用方用
 * （如 Store 的 `store.db` 对外暴露异步端口时 —— 连接仍归 Store 的 sync 实现所有）。
 *
 * 缺省按端口形状判断读写（有 `exec` = 写口）；读口不包 `run` / `exec`。
 */
export function wrapAsyncDb(
    db: DbReader | DbWriter,
    options: { readOnly?: boolean } = {},
): AsyncDbReader | AsyncDbWriter {
    const readOnly = options.readOnly ?? !('exec' in db);
    return inlineAsync(db as DbWriter, readOnly);
}

/** tinypool 把 worker 里抛的错序列化成 `{ message, stack }` —— 还原成 Error 以保留文案 */
function restoreError(error: unknown): Error {
    if (
        typeof error === 'object' &&
        error !== null &&
        typeof (error as { message?: unknown }).message === 'string'
    ) {
        const serialized = error as { message: string; stack?: unknown };
        const restored = new Error(serialized.message);
        if (typeof serialized.stack === 'string') restored.stack = serialized.stack;
        return restored;
    }
    return error instanceof Error ? error : new Error(String(error));
}

function workerEnv(file: string, options: OpenAsyncDbOptions): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
    }
    env[ENV.dbPath] = file;
    env[ENV.readOnly] = options.readOnly === true ? '1' : '0';
    env[ENV.busyTimeout] = String(options.busyTimeout ?? 5000);
    env[ENV.wal] = options.wal === false ? '0' : '1';
    env[ENV.parentPid] = String(process.pid);
    // Electron 里 fork 的 Node 子进程要带 ELECTRON_RUN_AS_NODE=1（环境事实在 @diy-agent/os）
    return nodeChildEnv(env);
}

interface WorkerTask {
    op: 'get' | 'all' | 'run' | 'exec';
    sql: string;
    params?: SQLInputValue[];
}

/** 独立子进程执行（tinypool child_process）：主线程只有 IPC，SQL 卡住不阻塞事件循环 */
function workerAsync(file: string, options: OpenAsyncDbOptions): AsyncDbReader | AsyncDbWriter {
    const timeoutMs = options.timeoutMs ?? 5000;
    const source = existsSync(WORKER_TS);
    const env = workerEnv(file, options);
    let pool: Tinypool | undefined;
    let closed = false;

    const ensurePool = (): Tinypool => {
        if (pool !== undefined) return pool;
        const created = new Tinypool({
            runtime: 'child_process',
            filename: source ? WORKER_TS : WORKER_MJS,
            minThreads: 1,
            maxThreads: 1,
            // advanced 序列化：结构化克隆（支持 bigint / TypedArray 等 SQLite 返回类型）
            serialization: 'advanced',
            env,
            ...(source ? { execArgv: ['--import', 'tsx'] } : {}),
        });
        // worker 意外退出时 tinypool 会在池上 emit('error')（不挂监听器 = 未捕获异常崩父进程）
        created.on('error', () => {});
        pool = created;
        return created;
    };

    const run = async (task: WorkerTask): Promise<unknown> => {
        if (closed) throw new Error('async db 已关闭', { cause: { code: 'db/closed' } });
        const active = ensurePool();
        const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
        try {
            return await active.run(task, signal === undefined ? undefined : { signal });
        } catch (error) {
            if (signal?.aborted === true) {
                throw new Error(`db 查询超时（>${String(timeoutMs)}ms），已强杀 worker`, {
                    cause: { code: 'db/timeout' },
                });
            }
            throw restoreError(error);
        }
    };

    const prepare = (sql: string): AsyncDbStatement | AsyncDbWriteStatement => {
        const base: AsyncDbStatement = {
            get: (...params: SQLInputValue[]) => run({ op: 'get', sql, params }) as Promise<unknown>,
            all: (...params: SQLInputValue[]) => run({ op: 'all', sql, params }) as Promise<unknown[]>,
        };
        if (options.readOnly === true) return base;
        return {
            ...base,
            run: (...params: SQLInputValue[]) =>
                run({ op: 'run', sql, params }) as Promise<{
                    changes: number | bigint;
                    lastInsertRowid: number | bigint;
                }>,
        };
    };
    return {
        prepare,
        close(): Promise<void> {
            closed = true;
            const active = pool;
            pool = undefined;
            if (active === undefined) return Promise.resolve();
            return active.destroy().catch(() => undefined);
        },
        ...(options.readOnly === true
            ? {}
            : { exec: (sql: string) => run({ op: 'exec', sql }) as Promise<void> }),
    } as unknown as AsyncDbReader | AsyncDbWriter;
}

/**
 * 开一个**异步 DB 端口**（Phase 2）。`isolated` 决定是否跨进程执行（装配点配置决定）。
 *
 * 其它选项（readOnly / busyTimeout / wal / onQuery）与 `openDb` 同口径：
 *   · inline 模式：`onQuery` 照常生效；
 *   · worker 模式：`onQuery` 在 worker 进程里没有 OTel context，暂不生效（需要时后续把事件带回）。
 */
export function openAsyncDb(
    file: string,
    options: OpenAsyncDbOptions & { readOnly: true },
): AsyncDbReader;
export function openAsyncDb(file: string, options?: OpenAsyncDbOptions): AsyncDbWriter;
export function openAsyncDb(
    file: string,
    options: OpenAsyncDbOptions = {},
): AsyncDbReader | AsyncDbWriter {
    if (options.isolated === true) return workerAsync(file, options);
    const db = options.readOnly === true ? openDb(file, { ...options, readOnly: true }) : openDb(file, options);
    return inlineAsync(db as DbWriter, options.readOnly === true);
}
