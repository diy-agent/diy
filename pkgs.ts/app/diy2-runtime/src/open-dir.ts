// open-dir.ts —— 「打开所在目录」的宿主实现（u69）。
//
// 平台差异 **只住在这里**（apps/diy2 宿主层；core 包不 import node:os / child_process）：
//   macOS   → open <dir>
//   Windows → explorer.exe <dir>
//   其它    → xdg-open <dir>
// 命令映射是纯函数（单测能钉三种平台，不真起进程）；真正调用时才用 os.platform()。

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { platform } from 'node:os';
import { dirname } from 'node:path';

export interface OpenDirCommand {
    readonly command: string;
    readonly args: readonly string[];
}

/** 平台 → 打开目录命令（纯函数；macOS / Windows / 其它） */
export function openDirCommandOf(platformName: NodeJS.Platform, dir: string): OpenDirCommand {
    if (platformName === 'darwin') return { command: 'open', args: [dir] };
    if (platformName === 'win32') return { command: 'explorer.exe', args: [dir] };
    return { command: 'xdg-open', args: [dir] };
}

export interface OpenDirResult {
    readonly ok: boolean;
    readonly reason?: string;
    readonly dir?: string;
}

/** 启动命令（不等它退出：文件管理器常驻）；spawn 失败才 reject */
function launch(command: string, args: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, [...args], { detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

/** 打开 target 所在目录（target 可以是文件 = SKILL.md，或已经是目录）；失败给原因，不抛 */
export async function openDirectoryOf(target: string): Promise<OpenDirResult> {
    const trimmed = target.trim();
    if (trimmed === '') return { ok: false, reason: '路径为空' };
    let dir: string;
    try {
        const stats = await stat(trimmed);
        dir = stats.isDirectory() ? trimmed : dirname(trimmed);
    } catch {
        return { ok: false, reason: `路径不存在或读不了：${trimmed}` };
    }
    const { command, args } = openDirCommandOf(platform(), dir);
    try {
        await launch(command, args);
        return { ok: true, dir };
    } catch (cause) {
        return {
            ok: false,
            reason: `打不开目录：${cause instanceof Error ? cause.message : String(cause)}`,
            dir,
        };
    }
}
