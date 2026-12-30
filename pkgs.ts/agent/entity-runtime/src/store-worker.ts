// store-worker.ts —— Store 的工作进程（isolated 模式）：进程里跑**同步**的 openStore。
//
// 为什么把整个 sync Store 放进子进程（2026-12-22 用户选「Store 整进程托管 + AsyncStore 门面」）：
//   · createStore 里的迁移是 sync 的，而且迁移文件一改 checksum 就漂移（动不得）；
//   · work/store（workStore）被迁移与运行时共用同一套 sync 实现；
//   · 所以 sync 实现原样留在 worker，主进程只通过方法级 RPC 拿结果 ——
//     慢 SQL 卡住 worker，主进程事件循环（UI / 探活 / 其它请求）照常转。
//
// 协议见 store-worker-protocol.ts：
//   父 → 子：call（Store 方法）/ session（SessionLog 方法）/ sql（裸语句，store.db 用）/ close
//   子 → 父：ready / result / error / initError / event(ledger)
// 父死自退：`child_process.fork` 的 IPC 通道随父进程退出而断开（disconnect）→ 这里直接退出，不留孤儿。

import type { SQLInputValue } from 'node:sqlite';

import type { DbReadStatement, DbWriteStatement } from '@diy-agent/sqlite';

import { openStore, type Store } from './db';
import { createStoreReads, type StoreReads } from './store-reads';
import {
    encodeError,
    type StoreWorkerRequest,
    type StoreWorkerResponse,
    type StoreWorkerSqlOp,
} from './store-worker-protocol';

const ENV = {
    dbPath: 'DIY_STORE_DB_PATH',
    slowMs: 'DIY_STORE_SLOW_MS',
    backupBeforeMigrate: 'DIY_STORE_BACKUP_BEFORE_MIGRATE',
} as const;

function send(message: StoreWorkerResponse): void {
    process.send?.(message);
}

// 父进程没了（被 kill / 崩了）：IPC 断开即退出，绝不干到变成孤儿进程
process.on('disconnect', () => {
    process.exit(0);
});

const dbPath = process.env[ENV.dbPath] ?? '';
if (dbPath === '') {
    send({
        t: 'initError',
        error: encodeError(
            new Error('store worker 缺 DIY_STORE_DB_PATH 环境变量（由 openAsyncStore 传）', {
                cause: { code: 'store/worker-missing-db-path' },
            }),
        ),
    });
    process.exit(1);
}

let store: Store;
try {
    const slowMs = Number.parseInt(process.env[ENV.slowMs] ?? '', 10);
    store = openStore(dbPath, {
        ...(Number.isNaN(slowMs) ? {} : { dbTracing: { slowMs } }),
        ...(process.env[ENV.backupBeforeMigrate] === '0' ? { backupBeforeMigrate: false } : {}),
        // 账本写入事件：桥回主进程（主进程去广播 ledger.changed）
        onLedgerChange: (workId) => send({ t: 'event', event: 'ledger', workId }),
        // 执行者变更事件：桥回主进程（主进程去项目房广播 worker.changed）
        onWorkerChange: (workId) => send({ t: 'event', event: 'worker', workId }),
        // 执行者告警（expired 仍补写交付等）：桥回主进程写 warn 日志
        onWorkerWarn: (message, meta) =>
            send({ t: 'event', event: 'worker-warn', message, ...(meta === undefined ? {} : { meta }) }),
    });
} catch (error) {
    send({ t: 'initError', error: encodeError(error) });
    process.exit(1);
}

send({ t: 'ready' });

/** prepared statement 缓存（同一句 SQL 反复点查：主进程每次只传 SQL 文本 + 参数） */
const statements = new Map<string, DbReadStatement | DbWriteStatement>();
function statementOf(sql: string): DbReadStatement | DbWriteStatement {
    const cached = statements.get(sql);
    if (cached !== undefined) return cached;
    const created = store.db.prepare(sql);
    statements.set(sql, created);
    return created;
}

/** 只读查询器（与主进程 inline 共一份实现：createStoreReads） */
const reads: StoreReads = createStoreReads(store.db);

function runSql(op: StoreWorkerSqlOp, sql: string, params: unknown[]): unknown {
    if (op === 'exec') {
        store.db.exec(sql);
        return null;
    }
    const stmt = statementOf(sql);
    const args = params as SQLInputValue[];
    if (op === 'get') return stmt.get(...args);
    if (op === 'all') return stmt.all(...args);
    return (stmt as DbWriteStatement).run(...args);
}

function methodOf<T extends object>(target: T, name: string, kind: string): (...args: unknown[]) => unknown {
    const fn = (target as unknown as Record<string, unknown>)[name];
    if (typeof fn !== 'function') throw new Error(`${kind} 没有方法：${name}`);
    return fn as (...args: unknown[]) => unknown;
}

process.on('message', (message: StoreWorkerRequest) => {
    if (typeof message !== 'object' || message === null || !('t' in message)) return;
    if (message.t === 'close') {
        try {
            store.db.close();
        } catch {
            /* 已经关过 */
        }
        process.send?.({ t: 'result', id: message.id, value: null } satisfies StoreWorkerResponse, () => {
            process.exit(0);
        });
        return;
    }
    try {
        let value: unknown;
        if (message.t === 'call') {
            value = methodOf(store, message.method, 'Store').apply(store, message.args);
        } else if (message.t === 'session') {
            const journal = store.sessionJournal(message.botId);
            value = methodOf(journal, message.method, 'SessionLog').apply(journal, message.args);
        } else if (message.t === 'read') {
            value = methodOf(reads, message.method, 'StoreReads').apply(reads, message.args);
        } else if (message.t === 'sql') {
            value = runSql(message.op, message.sql, message.params ?? []);
        }
        send({ t: 'result', id: message.id, value });
    } catch (error) {
        send({ t: 'error', id: message.id, error: encodeError(error) });
    }
});
