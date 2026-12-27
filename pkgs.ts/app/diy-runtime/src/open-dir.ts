// open-dir.ts —— 「打开所在目录」的宿主实现（u69）。
//
// 平台差异都在 `@diy-agent/os` 策略层（`os.openDirCommand`：macOS `open` / Windows
// `explorer.exe` / Linux `xdg-open`）—— 本文件不读平台（机器护栏 scripts/check-os-boundary.mjs）。

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { os } from '@diy-agent/os';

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
    const { command, args } = os.openDirCommand(dir);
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
