// pick-dir.ts —— 弹系统目录选择器（2026-12-28 u70：新增 dir bot 改为选目录直接建）。
//
// 平台差异都在 `@diy-agent/os` 的 `os.pickDirectoryCommand`（macOS osascript / Windows
// PowerShell FolderBrowserDialog / Linux zenity）—— 本文件不读平台（os-boundary 规则）。
// Express 在 server（Electron 的 server 子进程 / `diy web` 的 node 进程 / lab）里跑：
// 由宿主进程直接弹系统对话框，浏览器 / lab 同样可用（不需要 Electron IPC）。
import { execFile } from 'node:child_process';

import { stat } from 'node:fs/promises';

import { os } from '@diy-agent/os';

export interface PickDirectoryResult {
    /** 选中的绝对路径；取消 / 失败 = null */
    readonly dir: string | null;
    /** 取消或失败原因（`cancelled` / `unsupported` / 其它） */
    readonly reason?: string;
}

/** 跑选择器命令（可注入，单测不用真弹框） */
export type PickDirRunner = (
    command: string,
    args: readonly string[],
) => Promise<{ stdout: string; error?: string }>;

const defaultRunner: PickDirRunner = (command, args) =>
    new Promise((resolve) => {
        execFile(
            command,
            [...args],
            { encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 },
            (err, stdout) => {
                if (err !== null) {
                    resolve({ stdout: '', error: err.message });
                    return;
                }
                resolve({ stdout: stdout ?? '' });
            },
        );
    });

export async function pickDirectoryOf(
    prompt = '选择目录',
    deps: { run?: PickDirRunner; command?: { command: string; args: string[] } | null } = {},
): Promise<PickDirectoryResult> {
    const spec = deps.command === undefined ? os.pickDirectoryCommand(prompt) : deps.command;
    if (spec === null) return { dir: null, reason: 'unsupported' };
    const result = await (deps.run ?? defaultRunner)(spec.command, spec.args);
    if (result.error !== undefined) return { dir: null, reason: result.error };
    const dir = result.stdout.trim();
    if (dir === '') return { dir: null, reason: 'cancelled' };
    try {
        const stats = await stat(dir);
        if (!stats.isDirectory()) return { dir: null, reason: `不是目录：${dir}` };
    } catch {
        return { dir: null, reason: `目录不存在或读不了：${dir}` };
    }
    return { dir };
}
