// db-query-worker.ts —— `api.db.query` 的**常驻**查询子进程（2026-12-21 事故 / 当天复审）。
//
// 为什么要有（2026-12-21 事故）：主进程里同步跑 SQLite 查询，一条
// `WHERE search_text LIKE '%…%'` 在 2.3GB 库（agent_session_messages 14.6 万条）上全表扫，
// 事件循环一卡 13 分钟，`/api/info` 探活超时、界面全挂。查询丢进子进程 —— 自己开一条
// 只读连接（`createDbReader`，一次打开跨查询复用），主进程带超时，到点 SIGKILL 子进程
// （node:sqlite 是同步调用，杀不掉线程，只有杀进程）。
//
// ## 形态：一个**常驻** worker（不是每次查询起一个）
//
// 每次查询现起进程在 dev 要 ~0.4s（tsx 加载）—— 数据库查询频率高的时候太慢。现在：
//   · 一个常驻子进程（懒起 / `warm()` 预热），一条只读 SQLite 连接跨查询复用；
//   · 协议：stdin 每行一条 JSON `{ id, input }`，stdout 每行 `@@{ id, kind, result|message }`；
//     另有一条 `@@{ kind: 'ready' }` 当健康握手；
//   · 单条查询超时（缺省 2s）→ 父进程 SIGKILL 这个 worker、拒绝该请求 → 自动重启新的；
//   · 常规往返 = 写一行 + 进程内执行 + 读一行（毫秒级），不再摊启动成本。
//
// ## 生命周期兜底（父进程管不到的三件事）
//
//   · 父进程正常关停（SIGTERM/SIGINT → app.close）：`DbQueryRunner.dispose()` SIGKILL 常驻 worker；
//   · 查询超时：父进程 timer → SIGKILL worker（主线程本身不被阻塞）；下一查询自动起新的；
//   · 父进程被 SIGKILL（来不及收尾）：子进程自带**看门狗 worker 线程**
//     （主线程跑同步 SQLite 时事件循环被占，主线程的定时器跑不了，只有另一条线程能发信号）：
//     ① 主线程每条查询前把「到期时刻」写进 SharedArrayBuffer（BigInt64Array + Atomics），
//        看门狗每 100ms 查 —— 到期就 self SIGKILL（父进程死了没人来杀的兜底）；
//     ② 同时每 100ms `process.kill(parentPid, 0)` 探活，ESRCH = 父进程没了 → self SIGKILL（不留孤儿）。
//     macOS 没有 Linux 的 PDEATHSIG，node:sqlite（v24 实测）也没有 interrupt API，所以靠线程 watchdog。
//   · 健康自愈：worker 意外退出（crash / 被杀）→ 未完成请求立刻报错，父进程按退避自动重起
//     （300ms → 最多 5s；`ready` 握手成功后重置），下一查询永远有（或马上有）活的 worker。
//
// 两种跑法（源码态用**同进程加载器**，别用 tsx CLI 的 wrapper 进程 —— 杀 wrapper 杀不死内层 node）：
//   - 开发：`node --import tsx db-query-worker.ts <dbPath> [timeoutMs] [parentPid]`
//   - 生产：`node index.mjs --db-query-worker <dbPath> [timeoutMs] [parentPid]`

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';

import { createDbReader, type DbQueryInput, type DbQueryResult } from './db-read';

const MARK = '@@';
const WORKER_TS = join(import.meta.dirname, 'db-query-worker.ts');
const ENTRY_MJS = join(import.meta.dirname, 'index.mjs');

/** index.mjs 复用入口时的标志：命中就当查询子进程跑，不再正常启动 */
export const DB_QUERY_WORKER_FLAG = '--db-query-worker';

/** `api.db.query` 单条查询超时（毫秒）：超了 SIGKILL worker 并返回错误（主线程不受影响） */
export const DB_QUERY_TIMEOUT_MS = 2000;

/** 看门狗探父进程存活 / 查到期时刻的间隔（毫秒） */
const WATCHDOG_TICK_MS = 100;

/** 意外退出后自动重起的退避（毫秒） */
const RESTART_MIN_MS = 300;
const RESTART_MAX_MS = 5000;

/**
 * 子进程里的看门狗（worker 线程）：主线程在同步跑 SQLite 时事件循环被占，
 * 只有这个线程还能跑定时器。两条命：到期杀自己；父进程没了杀自己。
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

function emit(payload: unknown): void {
    process.stdout.write(`${MARK}${JSON.stringify(payload)}\n`);
}

function positiveIntOf(raw: string | undefined): number | undefined {
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

/** 起子进程看门狗（worker 线程，unref 以免拦住正常退出） */
function startWatchdog(parentPid: number, deadlineBuf: SharedArrayBuffer): Worker {
    const watchdog = new Worker(WATCHDOG_SOURCE, { eval: true, workerData: { parentPid, deadlineBuf } });
    watchdog.unref();
    return watchdog;
}

/**
 * 子进程主体（`index.ts` 命中标志时 await 它拿到退出码）。参数：`[dbPath, timeoutMs?, parentPid?]`。
 *
 * 常驻循环：stdin 每行一条 `{ id, input }` → 只读执行 → stdout 回 `@@{ id, kind, … }`；
 * stdin 关闭（父进程走了 / 被 kill）就退出。
 */
export async function runDbQueryWorker(argv: readonly string[]): Promise<number> {
    const [dbPath = '', timeoutArg, parentArg] = argv;
    const timeoutMs = positiveIntOf(timeoutArg) ?? DB_QUERY_TIMEOUT_MS;
    const parentPid = positiveIntOf(parentArg) ?? process.ppid;
    if (dbPath === '') {
        emit({ kind: 'error', message: 'db-query-worker 缺 dbPath 参数' });
        return 1;
    }
    // 到期时刻（毫秒）写在这里给看门狗线程看：0n = 当前没在跑查询
    const deadlineBuf = new SharedArrayBuffer(8);
    const deadline = new BigInt64Array(deadlineBuf);
    const watchdog = startWatchdog(parentPid, deadlineBuf);
    // 一条只读连接跨查询复用（连接懒开；坏掉的连接随进程一起死，下次重起新的）
    const reader = createDbReader(dbPath);
    emit({ kind: 'ready' });
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    await new Promise<void>((resolve) => {
        rl.on('line', (line) => {
            if (line.trim() === '') return;
            let request: { id?: unknown; input?: unknown };
            try {
                request = JSON.parse(line) as { id?: unknown; input?: unknown };
            } catch {
                return;
            }
            const id = typeof request.id === 'number' ? request.id : undefined;
            // 子进程侧也给自己上闹钟：父进程被 kill 后没人来杀，看门狗线程按这个到期时刻自尽
            Atomics.store(deadline, 0, BigInt(Date.now() + timeoutMs));
            try {
                const result = reader.query(request.input as DbQueryInput);
                Atomics.store(deadline, 0, 0n);
                emit({ id, kind: 'done', result });
            } catch (error) {
                Atomics.store(deadline, 0, 0n);
                emit({ id, kind: 'error', message: error instanceof Error ? error.message : String(error) });
            }
        });
        // stdin EOF / 关闭：父进程走了（正常关停或被杀），收工
        rl.on('close', () => resolve());
    });
    await watchdog.terminate();
    return 0;
}

/**
 * 起一个查询子进程（常驻 worker）：源码态 `node --import tsx <本文件>`；产物态复用 index.mjs 的
 * `--db-query-worker` 分支。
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

/** 常驻 worker 的健康快照（`DbQueryRunner.health()`） */
export interface DbQueryHealth {
    /** 常驻 worker 句柄还活着（已退出 / 还没起为 false） */
    alive: boolean;
    /** worker 进程 pid */
    pid?: number;
    /** 已收到过 `ready` 握手（子进程加载完、看门狗起来、能接查询了） */
    ready: boolean;
}

export interface DbQueryRunner {
    /** 跑一条只读查询（复用常驻 worker）；单条超时（缺省 `DB_QUERY_TIMEOUT_MS`）→ SIGKILL worker 并 reject */
    query(input: DbQueryInput): Promise<DbQueryResult>;
    /** 预热：提前把常驻 worker 起起来（幂等；app 监听成功后调，首条查询不吃加载成本） */
    warm(): void;
    /** 杀掉常驻 worker（app 关停时调；之后查询一律拒绝） */
    dispose(): void;
    /** 健康快照：worker 活着 / pid / ready 握手 */
    health(): DbQueryHealth;
}

interface PendingQuery {
    proc: ChildProcess;
    resolve: (result: DbQueryResult) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

/**
 * 父进程侧查询器：一个常驻查询子进程（懒起 / warm 预热），单条查询超时强杀 + 自动重起。
 *
 * - 常驻 worker 意外退出 → 在途请求立刻报错；按退避（300ms→5s）自动重起，`ready` 握手后重置退避；
 * - 单条超时 → 只废掉当前 worker（SIGKILL），下一查询 / 自动重起拿新的；
 * - `dispose()`（app.close）→ SIGKILL worker + 拒绝在途请求，之后 query 一律拒绝。
 */
export function createDbQueryRunner(dbPath: string, options?: { timeoutMs?: number }): DbQueryRunner {
    const timeoutMs = options?.timeoutMs ?? DB_QUERY_TIMEOUT_MS;
    const pending = new Map<number, PendingQuery>();
    let child: ChildProcess | undefined;
    let nextId = 1;
    let disposed = false;
    let ready = false;
    let restartTimer: NodeJS.Timeout | undefined;
    let restartDelayMs = RESTART_MIN_MS;

    const failPendingOf = (proc: ChildProcess, message: string, code: string): void => {
        for (const [id, entry] of pending) {
            if (entry.proc !== proc) continue;
            clearTimeout(entry.timer);
            pending.delete(id);
            entry.reject(new Error(message, { cause: { code } }));
        }
    };

    const handleLine = (proc: ChildProcess, line: string): void => {
        if (!line.startsWith(MARK)) return;
        let payload: {
            kind?: string;
            id?: unknown;
            result?: DbQueryResult;
            message?: string;
        };
        try {
            payload = JSON.parse(line.slice(MARK.length)) as typeof payload;
        } catch {
            return;
        }
        if (payload.kind === 'ready') {
            if (child === proc) {
                ready = true;
                restartDelayMs = RESTART_MIN_MS;
            }
            return;
        }
        if (typeof payload.id !== 'number') return;
        const entry = pending.get(payload.id);
        if (entry === undefined || entry.proc !== proc) return;
        clearTimeout(entry.timer);
        pending.delete(payload.id);
        if (payload.kind === 'done') entry.resolve(payload.result as DbQueryResult);
        else entry.reject(new Error(payload.message ?? 'db.query 子进程返回了未知错误'));
    };

    const scheduleRestart = (): void => {
        if (disposed || restartTimer !== undefined) return;
        restartTimer = setTimeout(() => {
            restartTimer = undefined;
            if (!disposed) ensureChild();
        }, restartDelayMs);
        restartTimer.unref();
    };

    const ensureChild = (): ChildProcess => {
        if (child !== undefined) return child;
        const proc = spawnDbQueryWorkerProcess(dbPath, timeoutMs, process.pid);
        child = proc;
        ready = false;
        let buf = '';
        let err = '';
        proc.stdout?.on('data', (chunk: Buffer) => {
            if (child !== proc) return;
            buf += chunk.toString('utf8');
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                handleLine(proc, line);
                nl = buf.indexOf('\n');
            }
        });
        proc.stderr?.on('data', (chunk: Buffer) => {
            err = (err + chunk.toString('utf8')).slice(-2000);
        });
        proc.on('error', (error) => {
            if (child === proc) child = undefined;
            failPendingOf(proc, `db.query 子进程错误：${error.message}`, 'db/worker-error');
            scheduleRestart();
        });
        proc.on('close', (code, signal) => {
            if (child === proc) child = undefined;
            const wasReady = ready;
            ready = false;
            if (disposed) {
                failPendingOf(proc, 'db.query 已取消（服务关停：runner 已 dispose）', 'db/disposed');
                return;
            }
            const tail = err.trim().slice(-500);
            failPendingOf(
                proc,
                `db.query 子进程异常退出（code=${String(code)} signal=${String(signal)}）${tail === '' ? '' : `：${tail}`}`,
                'db/worker-exit',
            );
            // 健康自愈：起不来 / 起来又崩就退避，ready 过就重置（见 ready 分支）
            if (!wasReady) restartDelayMs = Math.min(restartDelayMs * 2, RESTART_MAX_MS);
            scheduleRestart();
        });
        proc.stdin?.on('error', () => {
            /* 写失败由 close 统一收口 */
        });
        return proc;
    };

    return {
        query(input: DbQueryInput): Promise<DbQueryResult> {
            return new Promise<DbQueryResult>((resolve, reject) => {
                if (disposed) {
                    reject(
                        new Error('db.query 已取消（服务已关停：runner 已 dispose）', {
                            cause: { code: 'db/disposed' },
                        }),
                    );
                    return;
                }
                const proc = ensureChild();
                const id = nextId++;
                const timer = setTimeout(() => {
                    if (!pending.has(id)) return;
                    pending.delete(id);
                    reject(
                        new Error(
                            `db.query 超时（>${String(timeoutMs)}ms），已强杀查询子进程。慢 SQL 不会阻塞主进程；` +
                                '请加索引 / 过滤条件，大表全文搜索走对应 *_fts 表（FTS trigram）',
                            { cause: { code: 'db/timeout' } },
                        ),
                    );
                    // 废掉这个 worker（可能还卡在同步 SQLite 里）：SIGKILL；close 会触发自动重起
                    if (child === proc) child = undefined;
                    proc.kill('SIGKILL');
                }, timeoutMs);
                pending.set(id, { proc, resolve, reject, timer });
                proc.stdin?.write(`${JSON.stringify({ id, input })}\n`);
            });
        },
        warm(): void {
            if (disposed) return;
            ensureChild();
        },
        dispose(): void {
            disposed = true;
            if (restartTimer !== undefined) {
                clearTimeout(restartTimer);
                restartTimer = undefined;
            }
            const proc = child;
            child = undefined;
            if (proc !== undefined) proc.kill('SIGKILL');
            for (const [id, entry] of pending) {
                clearTimeout(entry.timer);
                pending.delete(id);
                entry.reject(
                    new Error('db.query 已取消（服务关停：runner 已 dispose）', { cause: { code: 'db/disposed' } }),
                );
            }
        },
        health(): DbQueryHealth {
            const proc = child;
            if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) {
                return { alive: false, ready: false };
            }
            return { alive: true, ready, ...(proc.pid === undefined ? {} : { pid: proc.pid }) };
        },
    };
}

// 直接执行（开发路径）：`node --import tsx db-query-worker.ts <dbPath> [timeoutMs] [parentPid]`
if (process.argv[1]?.endsWith('db-query-worker.ts') === true) {
    void runDbQueryWorker(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}
