// worker-entry.ts —— 异步 DB 端口（isolated 模式）的 tinypool worker 模块。
//
// 由 `openAsyncDb(file, { isolated: true })` 通过 tinypool 的 `runtime: 'child_process'` fork 出来：
// 进程里用 sync `openDb` 开连接（连接跨任务复用）、按 sql 缓存 prepared statement；
// 每个任务 `{ op: 'get' | 'all' | 'run' | 'exec', sql, params? }` 返回结果（structured clone）。
//
// 看门狗线程：父进程被 SIGKILL 时自退（tinypool 不管孤儿）；单条超时由父进程的
// `AbortSignal.timeout` → tinypool 杀 worker 兜底，这里不另设 deadline。

import { Worker } from 'node:worker_threads';
import type { SQLInputValue } from 'node:sqlite';

import { openDb, type DbReader, type DbReadStatement, type DbWriter, type DbWriteStatement } from './index';

const ENV = {
    dbPath: 'DIY2_ASYNC_DB_PATH',
    readOnly: 'DIY2_ASYNC_DB_READONLY',
    busyTimeout: 'DIY2_ASYNC_DB_BUSY_TIMEOUT',
    wal: 'DIY2_ASYNC_DB_WAL',
    parentPid: 'DIY2_ASYNC_DB_PARENT_PID',
} as const;

interface WorkerTask {
    op: 'get' | 'all' | 'run' | 'exec';
    sql: string;
    params?: SQLInputValue[];
}

function startParentWatchdog(parentPid: number): void {
    const source = `
const { workerData } = require('node:worker_threads');
const parentPid = workerData.parentPid;
setInterval(() => {
    try {
        process.kill(parentPid, 0);
    } catch (error) {
        if (error && error.code === 'ESRCH') {
            try { process.kill(process.pid, 'SIGKILL'); } catch {}
        }
    }
}, 100);
`;
    const watchdog = new Worker(source, { eval: true, workerData: { parentPid } });
    watchdog.unref();
}

const dbPath = process.env[ENV.dbPath] ?? '';
if (dbPath === '') {
    throw new Error('sqlite worker 缺 DB path 环境变量（由 openAsyncDb 的 env 传）', {
        cause: { code: 'db/worker-missing-db-path' },
    });
}
const readOnly = process.env[ENV.readOnly] === '1';
const busyTimeout = Number.parseInt(process.env[ENV.busyTimeout] ?? '', 10);
const wal = process.env[ENV.wal] !== '0';
const parentPid = Number.parseInt(process.env[ENV.parentPid] ?? '', 10) || process.ppid;

startParentWatchdog(parentPid);
const db: DbReader | DbWriter = readOnly
    ? openDb(dbPath, {
          readOnly: true,
          ...(Number.isNaN(busyTimeout) ? {} : { busyTimeout }),
          wal,
      })
    : openDb(dbPath, {
          ...(Number.isNaN(busyTimeout) ? {} : { busyTimeout }),
          wal,
      });

const statements = new Map<string, DbReadStatement | DbWriteStatement>();
function statementOf(sql: string): DbReadStatement | DbWriteStatement {
    const cached = statements.get(sql);
    if (cached !== undefined) return cached;
    const created: DbReadStatement | DbWriteStatement = readOnly
        ? (db as DbReader).prepare(sql)
        : (db as DbWriter).prepare(sql);
    statements.set(sql, created);
    return created;
}

/** tinypool 任务 handler：一条语句 / exec */
export default function runDbTask(task: WorkerTask): unknown {
    const params = task.params ?? [];
    if (task.op === 'exec') {
        (db as DbWriter).exec(task.sql);
        return null;
    }
    const stmt = statementOf(task.sql);
    if (task.op === 'get') return stmt.get(...params);
    if (task.op === 'all') return stmt.all(...params);
    if (task.op === 'run') return (stmt as DbWriteStatement).run(...params);
    throw new Error(`未知 op：${String(task.op)}`);
}
