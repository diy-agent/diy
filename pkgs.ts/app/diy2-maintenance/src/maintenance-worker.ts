// maintenance-worker.ts —— 维护任务的**独立子进程**执行端（#136）。
//
// 为什么要有：执行内容清理在 660MB 的库上实测 14.8s —— 即使主进程里分片让出，也会和
// 界面 / RPC 抢同一个事件循环。丢进子进程（自己开一条 SQLite 连接，WAL + busy_timeout），
// 主进程的事件循环一秒都不停；停止 = SIGTERM（分片边界能收到）。
//
// 2026-12-24 又加一条：`content-store-evict`（正文仓滚动淘汰）。真机上有 18.5 万个 blob，
// 串行 stat 一轮 25~55s（即使「无需淘汰」也要扫完），线程池被占满会拖慢主进程的 fs 调用；
// 同样丢进子进程，主进程不受影响（并发度同时在 sweepBlobs 里提上来）。
//
// 两种跑法（与 migrate-worker 同一套）：
//   - 开发：`tsx maintenance-worker.ts <taskId> <home> <dbPath> <payloadJson>`
//   - 生产：`node index.mjs --maintenance-worker <taskId> <home> <dbPath> <payloadJson>`
//
// 协议：每行 `@@<json>`（progress / done / error），父进程按前缀分流。

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb } from '@diy-agent/sqlite';

import { sweepContent, summarizeContentSweep, type ContentConfig } from '@diy-agent/diy2-storage';

import type { MaintenanceRunSummary } from './maintenance';
import {
    summarizeExecutionSweep,
    sweepExecutionRetention,
    type ContentRetentionPolicy,
} from '@diy-agent/diy2-runtime';

const MARK = '@@';
const WORKER_TS = join(import.meta.dirname, 'maintenance-worker.ts');
const ENTRY_MJS = join(import.meta.dirname, 'index.mjs');

/** index.mjs 复用入口时的标志：命中就当维护子进程跑，不再正常启动 */
export const MAINTENANCE_WORKER_FLAG = '--maintenance-worker';

function emit(payload: unknown): void {
    process.stdout.write(`${MARK}${JSON.stringify(payload)}\n`);
}

/**
 * 子进程主体（`index.ts` 命中标志时 await 它拿到退出码）。
 *
 * 参数：`[taskId, home, dbPath, policyJson]`。
 */
export async function runMaintenanceWorker(argv: readonly string[]): Promise<number> {
    const [taskId = '', home = '', dbPath = '', policyJson = '{}'] = argv;
    try {
        if (taskId === 'retention-content-sweep') {
            const policy = JSON.parse(policyJson) as ContentRetentionPolicy;
            // 与主进程同库（WAL）：等锁而不是当场失败（openDb 设 busy_timeout；这里给 10s）
            const db = openDb(dbPath, { busyTimeout: 10000 });
            try {
                const result = await sweepExecutionRetention({
                    home,
                    store: { db },
                    policy,
                    onProgress: (progress) => {
                        emit({
                            kind: 'progress',
                            text:
                                progress.phase === 'chat'
                                    ? progress.total === null
                                        ? `处理会话 ${String(progress.done)}`
                                        : `处理会话 ${String(progress.done)}/${String(progress.total)}`
                                    : `清理历史消息（已改写 ${String(progress.done)} 条）`,
                        });
                    },
                });
                const out = summarizeExecutionSweep(result);
                emit({ kind: 'done', summary: out.summary, stats: out.stats });
            } finally {
                db.close();
            }
            return 0;
        }
        if (taskId === 'content-store-evict') {
            const config = JSON.parse(policyJson) as ContentConfig;
            const swept = await sweepContent(home, { config });
            const out = summarizeContentSweep(swept);
            emit({ kind: 'done', summary: out.summary, stats: out.stats });
            return 0;
        }
        throw new Error(`未知维护任务：${taskId}`, { cause: { code: 'maintenance/unknown-task' } });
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

/** 起子进程：源码态用 tsx 跑本文件；产物态复用 index.mjs 的 `--maintenance-worker` 分支 */
function spawnWorker(args: readonly string[]): ChildProcess {
    // sync-io-ok: 一次性决定「源码态 / 产物态」，紧随其后就 spawn
    if (existsSync(WORKER_TS)) {
        return spawn(resolveTsx(import.meta.dirname), [WORKER_TS, ...args], {
            cwd: import.meta.dirname,
            env: process.env,
        });
    }
    const env = process.versions.electron === undefined ? process.env : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    return spawn(process.execPath, [ENTRY_MJS, MAINTENANCE_WORKER_FLAG, ...args], { cwd: import.meta.dirname, env });
}

/**
 * 在子进程里跑一遍维护任务（通用的 spawn / 协议解析 / 取消逻辑）。
 *
 * - 进度：子进程的 `@@progress` 行 → `onProgress(text)`
 * - 停止：`signal` 触发时 SIGTERM 子进程（分片边界能收到）；已处理的部分已落盘，幂等
 */
function runWorkerTask(options: {
    readonly taskId: string;
    readonly home: string;
    readonly dbPath?: string;
    readonly payload: unknown;
    readonly signal?: AbortSignal;
    readonly onProgress?: (text: string) => void;
}): Promise<MaintenanceRunSummary> {
    const args = [options.taskId, options.home, options.dbPath ?? '', JSON.stringify(options.payload)];
    const signal = options.signal;
    if (signal?.aborted === true) {
        return Promise.resolve({ summary: '已停止（未开始：启动前已收到取消信号）' });
    }
    return new Promise<MaintenanceRunSummary>((resolve, reject) => {
        let child: ChildProcess;
        try {
            child = spawnWorker(args);
        } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
        }
        let buffer = '';
        let stderr = '';
        let done: MaintenanceRunSummary | undefined;
        let failure: string | undefined;
        let aborted = false;

        const onAbort = (): void => {
            aborted = true;
            child.kill('SIGTERM');
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (!line.startsWith(MARK)) continue;
                try {
                    const payload = JSON.parse(line.slice(MARK.length)) as {
                        kind?: string;
                        text?: string;
                        summary?: string;
                        stats?: Record<string, number>;
                        message?: string;
                    };
                    if (payload.kind === 'progress' && typeof payload.text === 'string') {
                        options.onProgress?.(payload.text);
                    } else if (payload.kind === 'done' && typeof payload.summary === 'string') {
                        done = {
                            summary: payload.summary,
                            ...(payload.stats === undefined ? {} : { stats: payload.stats }),
                        };
                    } else if (payload.kind === 'error' && typeof payload.message === 'string') {
                        failure = payload.message;
                    }
                } catch {
                    /* 非协议行忽略（子进程自己的日志片段） */
                }
            }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString('utf8')).slice(-2000);
        });
        child.on('error', (error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(error);
        });
        child.on('close', (code) => {
            signal?.removeEventListener('abort', onAbort);
            if (aborted) {
                resolve({
                    summary: done?.summary ?? '已停止（子进程已终止；已处理的部分已落盘，下次接着做）',
                    ...(done?.stats === undefined ? {} : { stats: done.stats }),
                });
                return;
            }
            if (done !== undefined) {
                resolve(done);
                return;
            }
            const tail = stderr.trim().slice(-500);
            reject(
                new Error(
                    failure ?? `维护子进程异常退出（code=${String(code)}）${tail === '' ? '' : `：${tail}`}`,
                ),
            );
        });
    });
}

/**
 * 在子进程里跑一遍执行内容清理（调度器的 run(ctx) 调它）。
 * 重活在子进程里，主进程事件循环一秒不停。
 */
export function runRetentionSweepInWorker(options: {
    readonly home: string;
    readonly dbPath: string;
    readonly policy: ContentRetentionPolicy;
    readonly signal?: AbortSignal;
    readonly onProgress?: (text: string) => void;
}): Promise<MaintenanceRunSummary> {
    return runWorkerTask({
        taskId: 'retention-content-sweep',
        home: options.home,
        dbPath: options.dbPath,
        payload: options.policy,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    });
}

/**
 * 在子进程里跑一遍正文仓滚动淘汰（调度器的 run(ctx) 调它）。
 * 真机上 18.5 万 blob 的 stat 扫描 25~55s（即使「无需淘汰」也要全扫），不该占主进程事件循环。
 */
export function runContentStoreEvictInWorker(options: {
    readonly home: string;
    readonly config: ContentConfig;
    readonly signal?: AbortSignal;
    readonly onProgress?: (text: string) => void;
}): Promise<MaintenanceRunSummary> {
    return runWorkerTask({
        taskId: 'content-store-evict',
        home: options.home,
        payload: options.config,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    });
}

// 直接执行（开发路径）：`tsx maintenance-worker.ts <args>`
if (process.argv[1]?.endsWith('maintenance-worker.ts') === true) {
    void runMaintenanceWorker(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    });
}
