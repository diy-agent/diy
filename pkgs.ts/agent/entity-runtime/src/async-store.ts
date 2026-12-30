// async-store.ts —— Store 的**异步门面**（u11）：调用方 `await`，装配点按配置选 inline / isolated。
//
// 为什么是「Store 整进程托管」而不是逐语句异步端口（2026-12-22 用户选）：
//   · createStore 里的迁移是 sync 的，而且迁移文件一改 checksum 就漂移（动不得）；
//   · work/store（workStore）被迁移与运行时共用同一套 sync 实现；
//   · 所以把 sync Store 原样放进 worker（isolated）或同进程（inline），主进程只拿
//     方法级 RPC 的结果 —— 慢 SQL 卡住 worker，主线程事件循环（UI / 探活）照常转。
//
// 两种模式（`openAsyncStore(file, { isolated })`）：
//   · isolated: false（缺省）—— 同进程：`openStore(...)` 后包一层 Promise
//     （行为等价今天，只是接口是 async）；
//   · isolated: true —— fork `store-worker.ts` 子进程跑 sync Store：
//       · 方法调用 / `sessionJournal` 的 SessionLog / `store.db` 的裸 SQL 都走 IPC（协议见
//         store-worker-protocol.ts）；
//       · 账本写入事件（onLedgerChange）由 worker 推回来，在主进程回调；
//       · worker 意外退出 → 挂起的调用一律 reject；下一次调用**懒重启**（重新 fork + openStore）；
//       · 父进程没了 → worker 的 IPC 断开即自退（不留孤儿）。
//
// 接口分权不变：`store.db` 是 `AsyncDbWriter`（只读端口用 `wrapAsyncDb(db, { readOnly: true })`）。

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { SessionLog } from '@diy-agent/agent/session-journal';
import { nodeChildEnv } from '@diy-agent/os';
import {
    wrapAsyncDb,
    type AsyncDbStatement,
    type AsyncDbWriteStatement,
    type AsyncDbWriter,
} from '@diy-agent/sqlite';

import { openStore, type CoreStore, type OpenStoreOptions, type Store } from './db';
import { createStoreReads, type AsyncStoreReads, type StoreReads } from './store-reads';
import {
    decodeError,
    type StoreWorkerPayload,
    type StoreWorkerRequest,
    type StoreWorkerResponse,
} from './store-worker-protocol';

/** async 版的 SessionLog（每个方法返回 Promise） */
export type AsyncSessionLog = {
    [K in keyof SessionLog]: NonNullable<SessionLog[K]> extends (...args: infer A) => infer R
        ? (...args: A) => Promise<Awaited<R>>
        : SessionLog[K];
};

type AsyncMethod<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : F;

type AsyncStoreMethods = { [K in keyof Omit<Store, 'db' | 'sessionJournal'>]: AsyncMethod<Store[K]> };

/** Store 的异步门面：方法全部返回 Promise；`db` 是异步端口；`reads` 是只读查询口；多一个 `close()` */
export type AsyncStore = AsyncStoreMethods & {
    readonly db: AsyncDbWriter;
    /** 只读查询（history.* / usageSummary / turnRequests）：isolated 时在 worker 里整段跑完 */
    readonly reads: AsyncStoreReads;
    sessionJournal(botId: string): AsyncSessionLog;
    /** 关掉这个门面（inline：关连接；isolated：关 worker 的连接并退出子进程） */
    close(): Promise<void>;
};

/** 核心运行时（BotRuntime）看得见的那一份：`CoreStore` 的异步版 */
export type AsyncCoreStore = Omit<{ [K in keyof CoreStore]: AsyncMethod<CoreStore[K]> }, 'sessionJournal'> & {
    sessionJournal(botId: string): AsyncSessionLog;
};

export interface OpenAsyncStoreOptions extends OpenStoreOptions {
    /**
     * 是否把 sync Store 放进独立子进程（缺省 false = 同进程 inline）。
     * 装配点按配置决定（`--db-isolated`）。
     */
    isolated?: boolean;
}

/** 打开一个异步 Store（唯一入口；`isolated` 决定是否跨进程） */
export async function openAsyncStore(file: string, options: OpenAsyncStoreOptions = {}): Promise<AsyncStore> {
    if (options.isolated === true) return isolatedAsyncStore(file, options);
    return inlineAsyncStore(openStore(file, options));
}

// ─── inline（同进程）───────────────────────────────────────────────────────

function inlineAsyncStore(store: Store): AsyncStore {
    const db = wrapAsyncDb(store.db) as AsyncDbWriter;
    const inlineObject = <T extends object>(target: T): T =>
        new Proxy(target, {
            get(t, prop) {
                if (typeof prop !== 'string' || prop === 'then') return undefined;
                const value = (t as Record<string, unknown>)[prop];
                if (typeof value !== 'function') return value;
                return (...args: unknown[]) => {
                    try {
                        return Promise.resolve((value as (...a: unknown[]) => unknown).apply(t, args));
                    } catch (error) {
                        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
                    }
                };
            },
        }) as T;

    const journals = new Map<string, AsyncSessionLog>();
    const journalOf = (botId: string): AsyncSessionLog => {
        let cached = journals.get(botId);
        if (cached === undefined) {
            cached = inlineObject(store.sessionJournal(botId)) as unknown as AsyncSessionLog;
            journals.set(botId, cached);
        }
        return cached;
    };
    const close = async (): Promise<void> => {
        try {
            store.db.close();
        } catch {
            /* 已经关过 */
        }
    };
    const asyncReads = asyncReadsOf(createStoreReads(store.db));
    return new Proxy(store as unknown as Record<string, unknown>, {
        get(target, prop) {
            if (prop === 'db') return db;
            if (prop === 'reads') return asyncReads;
            if (prop === 'sessionJournal') return journalOf;
            if (prop === 'close') return close;
            if (typeof prop !== 'string' || prop === 'then') return undefined;
            const value = target[prop];
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                try {
                    return Promise.resolve((value as (...a: unknown[]) => unknown).apply(store, args));
                } catch (error) {
                    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
                }
            };
        },
    }) as unknown as AsyncStore;
}

// ─── isolated（子进程）─────────────────────────────────────────────────────

/** worker 模块位置：源码态 `store-worker.ts`（`--import tsx` 加载）；产物态同目录 `store-worker.mjs` */
const WORKER_TS = join(import.meta.dirname, 'store-worker.ts');
const WORKER_MJS = join(import.meta.dirname, 'store-worker.mjs');

const ENV = {
    dbPath: 'DIY_STORE_DB_PATH',
    slowMs: 'DIY_STORE_SLOW_MS',
    backupBeforeMigrate: 'DIY_STORE_BACKUP_BEFORE_MIGRATE',
} as const;

interface WorkerTransport {
    ready(): Promise<void>;
    request(payload: StoreWorkerPayload): Promise<unknown>;
    close(): Promise<void>;
}

function createWorkerTransport(file: string, options: OpenAsyncStoreOptions): WorkerTransport {
    let child: ChildProcess | undefined;
    let readyPromise: Promise<void> | undefined;
    let nextId = 1;
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

    const env = (): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined) out[key] = value;
        }
        out[ENV.dbPath] = file;
        if (options.dbTracing !== undefined) out[ENV.slowMs] = String(options.dbTracing.slowMs);
        if (options.backupBeforeMigrate === false) out[ENV.backupBeforeMigrate] = '0';
        // Electron 里 fork 的 Node 子进程要带 ELECTRON_RUN_AS_NODE=1（环境事实在 @diy-agent/os）
        return nodeChildEnv(out);
    };

    const spawn = (): Promise<void> => {
        const source = existsSync(WORKER_TS);
        const spawned = fork(source ? WORKER_TS : WORKER_MJS, [], {
            env: env(),
            // 结构化克隆（bigint / undefined / Map / Set 等 SQLite 返回值）
            serialization: 'advanced',
            ...(source ? { execArgv: ['--import', 'tsx'] } : {}),
        });
        child = spawned;
        const ready = new Promise<void>((resolve, reject) => {
            let settled = false;
            const settle = (error?: Error): void => {
                if (settled) return;
                settled = true;
                if (error === undefined) resolve();
                else reject(error);
            };
            spawned.on('message', (message: StoreWorkerResponse) => {
                if (typeof message !== 'object' || message === null) return;
                if (message.t === 'ready') return settle();
                if (message.t === 'initError') return settle(decodeError(message.error));
                if (message.t === 'event') {
                    if (message.event === 'ledger') options.onLedgerChange?.(message.workId);
                    else if (message.event === 'worker') options.onWorkerChange?.(message.workId);
                    else if (message.event === 'worker-warn') options.onWorkerWarn?.(message.message, message.meta);
                    return;
                }
                if (message.t === 'result' || message.t === 'error') {
                    const waiter = pending.get(message.id);
                    if (waiter === undefined) return;
                    pending.delete(message.id);
                    if (message.t === 'result') waiter.resolve(message.value);
                    else waiter.reject(decodeError(message.error));
                }
            });
            spawned.once('error', (error) => settle(error));
            spawned.once('exit', (code, signal) => {
                if (child === spawned) child = undefined;
                readyPromise = undefined;
                const error = new Error(`store worker 退出（code=${String(code)}, signal=${String(signal)}）`, {
                    cause: { code: 'store/worker-exited' },
                });
                settle(error);
                for (const waiter of pending.values()) waiter.reject(error);
                pending.clear();
            });
        });
        return ready;
    };

    const ready = (): Promise<void> => {
        if (readyPromise === undefined) readyPromise = spawn();
        return readyPromise;
    };

    const request = async (payload: StoreWorkerPayload): Promise<unknown> => {
        await ready();
        const target = child;
        if (target === undefined) throw new Error('store worker 不可用（刚退出）', { cause: { code: 'store/worker-exited' } });
        const id = nextId++;
        return new Promise<unknown>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            target.send({ ...payload, id } as StoreWorkerRequest, (error) => {
                if (error !== null && error !== undefined) {
                    pending.delete(id);
                    reject(error);
                }
            });
        });
    };

    const close = async (): Promise<void> => {
        const target = child;
        if (target === undefined) return;
        const exited = new Promise<void>((resolve) => {
            target.once('exit', () => resolve());
        });
        try {
            await request({ t: 'close' });
        } catch {
            /* 已退出 / 关失败：下面兜底 */
        }
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
        if (child === target) {
            try {
                target.kill();
            } catch {
                /* 已经退了 */
            }
        }
    };

    return { ready, request, close };
}

async function isolatedAsyncStore(file: string, options: OpenAsyncStoreOptions): Promise<AsyncStore> {
    const transport = createWorkerTransport(file, options);
    // 启动握手：失败（迁移报错 / 打不开库）在这里就抛，与 sync openStore 同口径
    await transport.ready();

    const dbPort: AsyncDbWriter = {
        prepare(sql: string): AsyncDbWriteStatement {
            const stmt: AsyncDbStatement = {
                get: (...params) => transport.request({ t: 'sql', op: 'get', sql, params }) as Promise<unknown>,
                all: (...params) => transport.request({ t: 'sql', op: 'all', sql, params }) as Promise<unknown[]>,
            };
            return {
                ...stmt,
                run: (...params) =>
                    transport.request({ t: 'sql', op: 'run', sql, params }) as Promise<{
                        changes: number | bigint;
                        lastInsertRowid: number | bigint;
                    }>,
            };
        },
        exec: (sql: string) => transport.request({ t: 'sql', op: 'exec', sql }) as Promise<void>,
        close: () => Promise.resolve(),
    };

    const journalOf = (botId: string): AsyncSessionLog =>
        new Proxy({} as AsyncSessionLog, {
            get(_target, prop) {
                if (typeof prop !== 'string' || prop === 'then') return undefined;
                return (...args: unknown[]) => transport.request({ t: 'session', botId, method: prop, args });
            },
        });

    const close = (): Promise<void> => transport.close();
    const asyncReads: AsyncStoreReads = new Proxy({} as AsyncStoreReads, {
        get(_target, prop) {
            if (typeof prop !== 'string' || prop === 'then') return undefined;
            return (...args: unknown[]) => transport.request({ t: 'read', method: prop, args });
        },
    });

    return new Proxy({} as Record<string, unknown>, {
        get(_target, prop) {
            if (prop === 'db') return dbPort;
            if (prop === 'reads') return asyncReads;
            if (prop === 'sessionJournal') return journalOf;
            if (prop === 'close') return close;
            if (typeof prop !== 'string' || prop === 'then') return undefined;
            return (...args: unknown[]) => transport.request({ t: 'call', method: prop, args });
        },
    }) as unknown as AsyncStore;
}

/** 把同步读口包成异步读口（inline：同进程，每条只差一个 Promise） */
function asyncReadsOf(reads: StoreReads): AsyncStoreReads {
    const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const [name, fn] of Object.entries(reads as unknown as Record<string, (...args: unknown[]) => unknown>)) {
        out[name] = (...args) => {
            try {
                return Promise.resolve(fn(...args));
            } catch (error) {
                return Promise.reject(error instanceof Error ? error : new Error(String(error)));
            }
        };
    }
    return out as unknown as AsyncStoreReads;
}
