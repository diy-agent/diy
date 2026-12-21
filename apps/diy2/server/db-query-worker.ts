// db-query-worker.ts —— `api.db.query` 的**独立子进程**执行端（2026-12-21 事故）。
//
// 为什么要有（2026-12-21 事故）：主进程里同步跑 SQLite 查询，一条
// `WHERE search_text LIKE '%…%'` 在 2.3GB 库（agent_session_messages 14.6 万条）上全表扫，
// 事件循环一卡 13 分钟，`/api/info` 探活超时、界面全挂。查询丢进子进程 —— 自己开一条
// 只读连接，主进程带超时，到点 SIGKILL 子进程（node:sqlite 是同步调用，杀不掉线程，
// 只有杀进程）。
//
// 两种跑法（与 migrate-worker / maintenance-worker 同一套）：
//   - 开发：`tsx db-query-worker.ts <dbPath>`
//   - 生产：`node index.mjs --db-query-worker <dbPath>`
//
// 协议：stdin 读一条 JSON 请求（`{ sql, params?, limit? }`）；stdout 回一行 `@@<json>`：
//   `{ kind: 'done', result }` / `{ kind: 'error', message }`。
//
// 父进程侧：`createDbQueryRunner(dbPath)` —— 每次 query 起一个子进程 + 超时强杀。

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createDbReader, type DbQueryInput, type DbQueryResult } from './db-read';

const MARK = '@@';
const WORKER_TS = join(import.meta.dirname, 'db-query-worker.ts');
const ENTRY_MJS = join(import.meta.dirname, 'index.mjs');

/** index.mjs 复用入口时的标志：命中就当查询子进程跑，不再正常启动 */
export const DB_QUERY_WORKER_FLAG = '--db-query-worker';

/** `api.db.query` 超时（毫秒）：超了 SIGKILL 子进程并返回错误（主线程不受影响） */
export const DB_QUERY_TIMEOUT_MS = 2000;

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

/** 子进程主体（`index.ts` 命中标志时 await 它拿到退出码）。参数：`[dbPath]` */
export async function runDbQueryWorker(argv: readonly string[]): Promise<number> {
    const [dbPath = ''] = argv;
    try {
        if (dbPath === '') {
            throw new Error('db-query-worker 缺 dbPath 参数', { cause: { code: 'db/worker-missing-db-path' } });
        }
        const input = JSON.parse(await readStdin()) as DbQueryInput;
        const result = createDbReader(dbPath).query(input);
        emit({ kind: 'done', result });
        return 0;
    } catch (error) {
        emit({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
        return 1;
    }
}

/** 往上找 `node_modules/.bin/tsx`（开发时它在仓根；不要在产物目录里假设相对深度） */
function resolveTsx(start: string): string {
    let dir = start;
    for (let depth = 0; depth < 6; depth += 1) {
        const candidate = join(dir, 'node_modules/.bin/tsx');
        // sync-io-ok: 只在派生子进程前探一次路径，不在请求 / 事件流热路径上
        if (existsSync(candidate)) return candidate;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return join(start, 'node_modules/.bin/tsx');
}

/** 起一个查询子进程：源码态用 tsx 跑本文件；产物态复用 index.mjs 的 `--db-query-worker` 分支 */
function spawnWorker(dbPath: string): ChildProcess {
    // sync-io-ok: 一次性决定「源码态 / 产物态」，紧随其后就 spawn
    if (existsSync(WORKER_TS)) {
        return spawn(resolveTsx(import.meta.dirname), [WORKER_TS, dbPath], {
            cwd: import.meta.dirname,
            env: process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    }
    const env = process.versions.electron === undefined ? process.env : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    return spawn(process.execPath, [ENTRY_MJS, DB_QUERY_WORKER_FLAG, dbPath], {
        cwd: import.meta.dirname,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
}

export interface DbQueryRunner {
    /** 起子进程跑一条只读查询；超时（缺省 `DB_QUERY_TIMEOUT_MS`）就 SIGKILL 子进程并 reject */
    query(input: DbQueryInput): Promise<DbQueryResult>;
}

/**
 * 父进程侧查询器：每次 query 起独立子进程，超时强杀。
 *
 * 超时按「子进程启动 → 结束」整段算；到点 SIGKILL（同步 SQLite 调用中断不了，只能杀进程）。
 * 不缓存连接：每次都是一条新只读连接，查询之间互不影响。
 */
export function createDbQueryRunner(dbPath: string, options?: { timeoutMs?: number }): DbQueryRunner {
    const timeoutMs = options?.timeoutMs ?? DB_QUERY_TIMEOUT_MS;
    return {
        query(input: DbQueryInput): Promise<DbQueryResult> {
            return new Promise<DbQueryResult>((resolve, reject) => {
                let child: ChildProcess;
                try {
                    child = spawnWorker(dbPath);
                } catch (error) {
                    reject(error instanceof Error ? error : new Error(String(error)));
                    return;
                }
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
                child.on('error', (error) => finish(error));
                child.on('close', (code) => {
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
    };
}

// 直接执行（开发路径）：`tsx db-query-worker.ts <dbPath>`
if (process.argv[1]?.endsWith('db-query-worker.ts') === true) {
    void runDbQueryWorker(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}
