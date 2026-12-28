// shell.ts —— app-shell 的**纯函数层**（不 import electron：单测直跑）。
//
// 这里只放与 Electron API 无关的判据：argv 早期解析、轮询探活、DevToolsActivePort 读取、
// 窗口默认值、CDP env 解析。单测在 tests/shell.test.ts。

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * 同步从 argv 里取数据根（只用于在任何 await 之前定 userData 路径 —— Chromium 子进程启动早于配置裁决）。
 * 判据：`--home <dir>` 或 `--home=<dir>`；没给 = fallback。
 */
export function earlyHomeOf(argv: readonly string[], fallback: string): string {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === undefined) continue;
        if (arg === '--home' && argv[i + 1] !== undefined) return resolve(argv[i + 1]!);
        if (arg.startsWith('--home=')) return resolve(arg.slice('--home='.length));
    }
    return resolve(fallback);
}

/** 等实例应答（轮询探活）；超时 / isAlive() 为 false → null */
export async function waitForInstance<T>(opts: {
    probe: () => Promise<T | null>;
    timeoutMs: number;
    pollMs: number;
    /** 自己起的进程是否还活着；不给 = 恒活着 */
    isAlive?: () => boolean;
}): Promise<T | null> {
    const startedAt = Date.now();
    for (;;) {
        const mine = await opts.probe();
        if (mine !== null) return mine;
        if (opts.isAlive !== undefined && !opts.isAlive()) return null;
        if (Date.now() - startedAt > opts.timeoutMs) return null;
        await new Promise((done) => setTimeout(done, opts.pollMs));
    }
}

/**
 * 读 `<userData>/DevToolsActivePort` 的第一行（Chromium 写的实际 CDP 端口）。
 * 文件不存在 / 格式不对 → null。
 */
export async function readDevToolsPort(userDataDir: string): Promise<number | null> {
    try {
        const text = await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8');
        const first = text.split(/\r?\n/)[0]?.trim() ?? '';
        const port = Number(first);
        return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
    } catch {
        return null;
    }
}

/**
 * 启动失败恢复循环（u59）：run 抛错 → cleanup（收掉自有子进程 / 窗口）→ onError 决定 retry/quit。
 *
 * 不给 onError（旧行为）或被回调抛错 → quit；`maxAttempts` 只是防手滑无限重试的保险丝。
 */
export interface StartupErrorInfo {
    error: Error;
    message: string;
    attempt: number;
}

export type StartupErrorDecision = 'retry' | 'quit';

export async function runWithStartupRecovery(opts: {
    run: (attempt: number) => Promise<void>;
    cleanup?: (attempt: number) => Promise<void> | void;
    onError?: (info: StartupErrorInfo) => Promise<StartupErrorDecision> | StartupErrorDecision;
    maxAttempts?: number;
}): Promise<{ ok: boolean; error?: Error; attempts: number; decision?: StartupErrorDecision }> {
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            await opts.run(attempt);
            return { ok: true, attempts: attempt };
        } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
            try {
                await opts.cleanup?.(attempt);
            } catch {
                /* 收尾失败不掩盖原错误 */
            }
            if (opts.onError === undefined) return { ok: false, error: lastError, attempts: attempt };
            let decision: StartupErrorDecision = 'quit';
            try {
                decision = await opts.onError({ error: lastError, message: lastError.message, attempt });
            } catch {
                decision = 'quit';
            }
            if (decision !== 'retry' || attempt >= maxAttempts) {
                return { ok: false, error: lastError, attempts: attempt, decision };
            }
        }
    }
    return { ok: false, ...(lastError === undefined ? {} : { error: lastError }), attempts: maxAttempts };
}

/** 轮询等 Chromium 写出 DevToolsActivePort（CDP 端口 0 时用）；超时 → null */
export async function waitForDevToolsPort(userDataDir: string, timeoutMs = 3000, pollMs = 50): Promise<number | null> {
    return waitForInstance({ probe: () => readDevToolsPort(userDataDir), timeoutMs, pollMs });
}

/** 窗口默认值（consumer 没给就用这些；createWindow 的 parts.options 就是这个形状） */
export interface WindowDefaults {
    title: string;
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
    backgroundColor: string;
}

export function windowDefaultsFor(
    name: string,
    options?: Partial<{
        title: string;
        width: number;
        height: number;
        minWidth: number;
        minHeight: number;
        backgroundColor: string;
    }>,
): WindowDefaults {
    return {
        title: options?.title ?? name,
        width: options?.width ?? 1200,
        height: options?.height ?? 800,
        minWidth: options?.minWidth ?? 800,
        minHeight: options?.minHeight ?? 600,
        backgroundColor: options?.backgroundColor ?? '#ffffff',
    };
}

/** CDP 开启判据（只有对应 env **设了**才开；未设 = 不开） */
export interface CdpConfig {
    enabled: boolean;
    /** appendSwitch('remote-debugging-port', …) 的值：'0' = 让 Chromium 挑 */
    flagPort: string;
    /** 显式端口（>0）；null = 需要从 DevToolsActivePort 回填 */
    explicitPort: number | null;
}

export function cdpConfigFromEnv(
    env: Readonly<Record<string, string | undefined>>,
    envName: string | undefined,
): CdpConfig {
    const off: CdpConfig = { enabled: false, flagPort: '', explicitPort: null };
    if (envName === undefined || envName === '') return off;
    const raw = env[envName];
    if (raw === undefined) return off; // 没设 env → 不开
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '0') return { enabled: true, flagPort: '0', explicitPort: null };
    const port = Number(trimmed);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return off;
    return { enabled: true, flagPort: String(port), explicitPort: port };
}
