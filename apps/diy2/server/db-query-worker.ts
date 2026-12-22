// db-query-worker.ts —— `api.db.query` 的 **tinypool worker 模块**（`runtime: 'child_process'`）。
//
// 为什么要有（2026-12-21 事故）：主进程里同步跑 SQLite 查询，一条
// `WHERE search_text LIKE '%…%'` 在 2.3GB 库（agent_session_messages 14.6 万条）上全表扫，
// 事件循环一卡 13 分钟，`/api/info` 探活超时、界面全挂。所以查询跑在独立子进程里：
// 自己一条只读连接（跨查询复用）、父进程按任务超时 abort → tinypool 杀进程并补新的。
//
// 这个文件只负责**worker 进程里**的事：读 env → 开只读连接 → 导出 tinypool 的默认 handler →
// 起父进程存活的看门狗线程。父进程侧的管理（池 / 超时 / 重起 / health / dispose）在
// `./db-query-runner`。
//
// 看门狗（worker 线程）补 tinypool 管不到的两件事：
//   ① 父进程被 SIGKILL（来不及收尾）→ 子进程自退，不留孤儿（tinypool 不管这个；实测父被
//      SIGKILL 后它的 worker 会继续跑）；
//   ② 单条查询到期 → 子进程自超时（父进程死了没人来 abort 时的兜底）。
//   主线程跑同步 SQLite 时事件循环被占，只有 worker 线程还能跑定时器；主线程在每条任务
//   开始前把「到期时刻」写进 SharedArrayBuffer（BigInt64Array + Atomics）。
//   macOS 没有 Linux 的 PDEATHSIG，node:sqlite（v24 实测）也没有 interrupt API，只能靠线程发信号。

import { Worker } from 'node:worker_threads';

import { DB_QUERY_ENV } from './db-query-env';
import { createDbReader, type DbQueryInput, type DbQueryResult } from './db-read';

/** `api.db.query` 单条查询超时（毫秒）的兜底值（runner 会把实际值从 env 传进来） */
export const DB_QUERY_TIMEOUT_MS = 2000;

/** 看门狗探父进程存活 / 查到期时刻的间隔（毫秒） */
const WATCHDOG_TICK_MS = 100;

/**
 * 看门狗源码（worker 线程）：每 100ms 查一次——
 * 到期（deadline 非 0 且到了）→ self SIGKILL；parentPid 探活 ESRCH → self SIGKILL。
 */
const WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads');
const { parentPid, deadlineBuf } = workerData;
const deadline = new BigInt64Array(deadlineBuf);
function selfKill() {
    try {
        process.kill(process.pid, 'SIGKILL');
    } catch {
        /* 已经被杀掉了 */
    }
}
setInterval(() => {
    const due = Atomics.load(deadline, 0);
    if (due !== 0n && Date.now() >= Number(due)) {
        selfKill();
        return;
    }
    try {
        process.kill(parentPid, 0);
    } catch (error) {
        if (error && error.code === 'ESRCH') selfKill();
    }
}, ${WATCHDOG_TICK_MS});
`;

function positiveIntOf(raw: string | undefined): number | undefined {
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function startWatchdog(parentPid: number, deadlineBuf: SharedArrayBuffer): Worker {
    const watchdog = new Worker(WATCHDOG_SOURCE, { eval: true, workerData: { parentPid, deadlineBuf } });
    watchdog.unref();
    return watchdog;
}

const dbPath = process.env[DB_QUERY_ENV.dbPath] ?? '';
if (dbPath === '') {
    throw new Error('db-query-worker 缺 DB path 环境变量（由 ./db-query-runner 的 env 传）', {
        cause: { code: 'db/worker-missing-db-path' },
    });
}
const timeoutMs = positiveIntOf(process.env[DB_QUERY_ENV.timeoutMs]) ?? DB_QUERY_TIMEOUT_MS;
const parentPid = positiveIntOf(process.env[DB_QUERY_ENV.parentPid]) ?? process.ppid;

// 到期时刻（毫秒）写在这里给看门狗线程看：0n = 当前没在跑任务
const deadlineBuf = new SharedArrayBuffer(8);
const deadline = new BigInt64Array(deadlineBuf);
startWatchdog(parentPid, deadlineBuf);
// 一条只读连接跨任务复用（懒开；坏掉的连接随进程一起死，下一任务由 tinypool 起新进程）
const reader = createDbReader(dbPath);

/** tinypool 的任务 handler：一条只读查询（入参形状 = `api.db.query` 的 input） */
export default function runQuery(input: DbQueryInput): DbQueryResult {
    Atomics.store(deadline, 0, BigInt(Date.now() + timeoutMs));
    try {
        return reader.query(input);
    } finally {
        Atomics.store(deadline, 0, 0n);
    }
}
