// stop-pid.ts —— 停一个实例进程（含它的子进程）。
//
// 迁移 / 重启都要停旧实例：server 会再起 store-worker 子进程，只杀父进程时子进程可能还握着
// sqlite 文件（Windows 上会挡住数据根改名）。所以走 `@diy-agent/os` 的 `killOwned`
// （Windows = `taskkill /T /F` 整棵进程树；POSIX = 按进程组 SIGTERM → 等 → SIGKILL）。
// 这里不判平台名：能不能优雅停看能力位 `os.caps.gracefulSignals`。

import { os } from '@diy-agent/os';

import { isPidAlive } from './registry';

const STOP_TIMEOUT_MS = 3000;
const STOP_POLL_MS = 100;

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function waitGone(pid: number, timeoutMs: number, pollMs: number): Promise<boolean> {
    const startedAt = Date.now();
    while (isPidAlive(pid) && Date.now() - startedAt < timeoutMs) await delay(pollMs);
    return !isPidAlive(pid);
}

/** 停一个进程（含子进程）：返回是否真的对它动过手（本来就不在 = false） */
export async function stopPidTree(
    pid: number,
    opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (!isPidAlive(pid)) return false;
    const timeoutMs = opts.timeoutMs ?? STOP_TIMEOUT_MS;
    const pollMs = opts.pollMs ?? STOP_POLL_MS;

    if (os.caps.gracefulSignals) {
        os.killOwned([{ pid }], 'SIGTERM');
        if (await waitGone(pid, timeoutMs, pollMs)) return true;
    }
    os.killOwned([{ pid }], 'SIGKILL');
    await waitGone(pid, timeoutMs, pollMs);
    return true;
}
