// db-query-worker.ts —— `api.db.query` 的**独立子进程**执行端（2026-12-21 事故）。
//
// 为什么要有（2026-12-21 事故）：主进程里同步跑 SQLite 查询，一条
// `WHERE search_text LIKE '%…%'` 在 2.3GB 库（agent_session_messages 14.6 万条）上全表扫，
// 事件循环一卡 13 分钟，`/api/info` 探活超时、界面全挂。查询丢进子进程 —— 自己开一条
// 只读连接，主进程带超时，到点 SIGKILL 子进程（node:sqlite 是同步调用，杀不掉线程，
// 只有杀进程）。
//
// 形态：**一次性短命子进程**（不是常驻 worker、不用第三方进程管理库）——
// 每次 query 用 `node:child_process.spawn` 起一个新进程，stdin 一条 JSON 请求、stdout
// 一行 `@@<json>` 结果，干完就退。所以没有常驻进程的 health / 重启 / 连接复用：
// 每次调用天然就是新进程，失败或超时后下一次查询直接起新进程。
//
// 生命周期兜底（父进程管不到的三件事）：
//   · 父进程正常关停（SIGTERM/SIGINT → app.close）：`DbQueryRunner.dispose()` 对还活着的
//     子进程逐个 SIGKILL；
//   · 父进程超时：父进程的 timer → SIGKILL 子进程（主线程本身不被阻塞）；
//   · 父进程被 SIGKILL（来不及收尾）：子进程自带**看门狗 worker 线程**
//     （放线程里，因为主线程正被同步 SQLite 调用占着，主线程的定时器 / 事件监听都不跑）：
//     ① 到期（同 timeoutMs）self SIGKILL；② 每 100ms `process.kill(parentPid, 0)` 探活，
//     ESRCH = 父进程没了 → self SIGKILL（不留孤儿）。macOS 没有 Linux 的 PDEATHSIG，
//     node:sqlite（v24 实测）也没有 interrupt API，所以靠线程 watchdog。
//
// 两种跑法（与 migrate-worker / maintenance-worker 同一套；源码态用同进程加载器，别用 tsx CLI 的
// wrapper 进程 —— 杀 wrapper 杀不死内层 node）：
//   - 开发：`node --import tsx db-query-worker.ts <dbPath> [timeoutMs] [parentPid]`
//   - 生产：`node index.mjs --db-query-worker <dbPath> [timeoutMs] [parentPid]`
//
// 协议：stdin 读一条 JSON 请求（`{ sql, params?, limit? }`）；stdout 回一行 `@@<json>`：
//   `{ kind: 'done', result }` / `{ kind: 'error', message }`。
//
// 父进程侧：`createDbQueryRunner(dbPath)` —— 每次 query 起一个子进程 + 超时强杀；
// `dispose()` 杀掉所有还在跑的查询子进程（app.close 调）。

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { createDbReader, type DbQueryInput, type DbQueryResult } from './db-read';

const MARK = '@@';
const WORKER_TS = join(import.meta.dirname, 'db-query-worker.ts');
const ENTRY_MJS = join(import.meta.dirname, 'index.mjs');

/** index.mjs 复用入口时的标志：命中就当查询子进程跑，不再正常启动 */
export const DB_QUERY_WORKER_FLAG = '--db-query-worker';

/** `api.db.query` 超时（毫秒）：超了 SIGKILL 子进程并返回错误（主线程不受影响） */
export const DB_QUERY_TIMEOUT_MS = 2000;

/** 看门狗探父进程存活 / 自超时的间隔（毫秒） */
const WATCHDOG_TICK_MS = 100;

/**
 * 子进程里的看门狗（worker 线程）：主线程在同步跑 SQLite 时事件循环被占，
 * 只有这个线程还能跑定时器。它只做两件事：到时间杀自己；父进程没了杀自己。
 */
const WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads');
const { parentPid, timeoutMs } = workerData;
const startedAt = Date.now();
function selfKill() {
    try {
        process.kill(process.pid, 'SIGKILL');
    } catch {
        /* 已经被杀掉了 */
    }
}
setInterval(() => {
    if (Date.now() - startedAt >= timeoutMs) {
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

function emit(payload: unknown): void {
    process.stdout.write(`${MARK}${JSON.stringify(payload)}\n`);
}

async function readStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return Buffer.concat(chunks).toString('utf8');
}

function positiveIntOf(raw: string | undefined): number | undefined {
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

/** 起子进程看门狗（worker 线程，unref 以免拦住正常退出） */
function startWatchdog(parentPid: number, timeoutMs: number): Worker {
    const watchdog = new Worker(WATCHDOG_SOURCE, { eval: true, workerData: { parentPid, timeoutMs } });
    watchdog.unref();
    return watchdog;
}

/** 子进程主体（`index.ts` 命中标志时 await 它拿到退出码）。参数：`[dbPath, timeoutMs?, parentPid?]` */
export async function runDbQueryWorker(argv: readonly string[]): Promise<number> {
    const [dbPath = '', timeoutArg, parentArg] = argv;
    const timeoutMs = positiveIntOf(timeoutArg) ?? DB_QUERY_TIMEOUT_MS;
    const parentPid = positiveIntOf(parentArg) ?? process.ppid;
    let watchdog: Worker | undefined;
    try {
        if (dbPath === '') {
            throw new Error('db-query-worker 缺 dbPath 参数', { cause: { code: 'db/worker-missing-db-path' } });
        }
        const input = JSON.parse(await readStdin()) as DbQueryInput;
        // 看门狗要在跑同步 SQLite **之前**起好（跑起来后主线程事件循环被占，什么都做不了）
        watchdog = startWatchdog(parentPid, timeoutMs);
        const result = createDbReader(dbPath).query(input);
        emit({ kind: 'done', result });
        return 0;
    } catch (error) {
        emit({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
        return 1;
    } finally {
        await watchdog?.terminate();
    }
}

/**
 * 起一个查询子进程：源码态 `node --import tsx <本文件>`；产物态复用 index.mjs 的 `--db-query-worker` 分支。
 *
 * 源码态**不用** `node_modules/.bin/tsx`：那个 CLI 是 wrapper，会再 spawn 一个 node 子进程 ——
 * 杀 wrapper 杀不死真正跑 SQLite 的内层进程（也拿不到它的信号）。`--import tsx` 是同进程加载器，
 * 一个 node 进程就是整个 worker。
 * 导出给测试（模拟「父进程死了」时传一个假 parentPid）。
 */
export function spawnDbQueryWorkerProcess(dbPath: string, timeoutMs: number, parentPid: number): ChildProcess {
    const args = [dbPath, String(timeoutMs), String(parentPid)];
    const env = process.versions.electron === undefined ? process.env : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const options: SpawnOptions = { cwd: import.meta.dirname, env, stdio: ['pipe', 'pipe', 'pipe'] };
    // sync-io-ok: 一次性决定「源码态 / 产物态」，紧随其后就 spawn
    if (existsSync(WORKER_TS)) {
        return spawn(process.execPath, ['--import', 'tsx', WORKER_TS, ...args], options);
    }
    return spawn(process.execPath, [ENTRY_MJS, DB_QUERY_WORKER_FLAG, ...args], options);
}

export interface DbQueryRunner {
    /** 起子进程跑一条只读查询；超时（缺省 `DB_QUERY_TIMEOUT_MS`）就 SIGKILL 子进程并 reject */
    query(input: DbQueryInput): Promise<DbQueryResult>;
    /** 杀掉所有还在跑的查询子进程（app 关停时调；对已结束的查询无影响） */
    dispose(): void;
}

/**
 * 父进程侧查询器：每次 query 起独立子进程，超时强杀。
 *
 * 超时按「子进程启动 → 结束」整段算；到点 SIGKILL（同步 SQLite 调用中断不了，只能杀进程）。
 * 不缓存连接：每次都是一条新只读连接，查询之间互不影响。
 * 在跑的 child 记在 `live` 里，`dispose()` 时统一 SIGKILL（app.close 兜住优雅关停）。
 */
export function createDbQueryRunner(dbPath: string, options?: { timeoutMs?: number }): DbQueryRunner {
    const timeoutMs = options?.timeoutMs ?? DB_QUERY_TIMEOUT_MS;
    const live = new Set<ChildProcess>();
    let disposed = false;
    return {
        query(input: DbQueryInput): Promise<DbQueryResult> {
            return new Promise<DbQueryResult>((resolve, reject) => {
                let child: ChildProcess;
                try {
                    child = spawnDbQueryWorkerProcess(dbPath, timeoutMs, process.pid);
                } catch (error) {
                    reject(error instanceof Error ? error : new Error(String(error)));
                    return;
                }
                live.add(child);
                let settled = false;
                let stdout = '';
                let stderr = '';
                const finish = (error: Error | null, result?: DbQueryResult): void => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (error !== null) reject(error);
                    else resolve(result as DbQueryResult);
                };
                const timer = setTimeout(() => {
                    child.kill('SIGKILL');
                    finish(
                        new Error(
                            `db.query 超时（>${String(timeoutMs)}ms），已强杀查询子进程。慢 SQL 不会阻塞主进程；` +
                                '请加索引 / 过滤条件，大表全文搜索走对应 *_fts 表（FTS trigram）',
                            { cause: { code: 'db/timeout' } },
                        ),
                    );
                }, timeoutMs);

                child.stdout?.on('data', (chunk: Buffer) => {
                    stdout += chunk.toString('utf8');
                });
                child.stderr?.on('data', (chunk: Buffer) => {
                    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
                });
                child.on('error', (error) => {
                    live.delete(child);
                    finish(error);
                });
                child.on('close', (code) => {
                    live.delete(child);
                    const line = stdout.split('\n').find((row) => row.startsWith(MARK));
                    if (line !== undefined) {
                        try {
                            const payload = JSON.parse(line.slice(MARK.length)) as
                                | { kind: 'done'; result: DbQueryResult }
                                | { kind: 'error'; message: string };
                            if (payload.kind === 'done') finish(null, payload.result);
                            else finish(new Error(payload.message));
                            return;
                        } catch {
                            /* 落下面统一报 */
                        }
                    }
                    if (disposed) {
                        finish(
                            new Error('db.query 已取消（服务关停：runner 已 dispose）', {
                                cause: { code: 'db/disposed' },
                            }),
                        );
                        return;
                    }
                    const tail = stderr.trim().slice(-500);
                    finish(
                        new Error(
                            `db.query 子进程异常退出（code=${String(code)}）${tail === '' ? '' : `：${tail}`}`,
                            { cause: { code: 'db/worker-exit' } },
                        ),
                    );
                });
                child.stdin?.on('error', () => {
                    /* 子进程提前退出由 close 统一报 */
                });
                child.stdin?.end(JSON.stringify(input));
            });
        },
        dispose(): void {
            disposed = true;
            for (const child of live) child.kill('SIGKILL');
            live.clear();
        },
    };
}

// 直接执行（开发路径）：`node --import tsx db-query-worker.ts <dbPath> [timeoutMs] [parentPid]`
if (process.argv[1]?.endsWith('db-query-worker.ts') === true) {
    void runDbQueryWorker(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}
