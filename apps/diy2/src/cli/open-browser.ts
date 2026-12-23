// open-browser.ts —— 「打开一个 URL」的宿主实现（平台差异只住在这里）。
//
// 三个平台三种命令：
//   macOS   → 有 scripts/open-on-sidecar.sh 就交给它（有副屏落副屏、单屏退回系统默认浏览器）；
//             仓库外的发布形态（npm 安装）没有这个脚本 → 退回 `open`
//   Windows → cmd /c start "" URL（**不**跑 sidecar 脚本：里面是 osascript / open）
//   其它    → xdg-open URL
//
// 打不开一律不抛（无桌面环境 / 缺命令都不能把服务本身带崩）。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface OpenBrowserCommand {
    readonly command: string;
    readonly args: readonly string[];
}

/** 仓库形态才有 sidecar 脚本；发布形态 / 不是仓库 → null */
export function sidecarScriptOf(repoRoot: string | null | undefined): string | null {
    if (!repoRoot) return null;
    const path = join(repoRoot, 'scripts', 'open-on-sidecar.sh');
    return existsSync(path) ? path : null;
}

/** 平台 → 打开 URL 的命令（纯函数：单测钉三种平台，不真起进程） */
export function openBrowserCommandOf(
    platformName: NodeJS.Platform,
    target: string,
    sidecarScript: string | null = null,
): OpenBrowserCommand {
    if (platformName === 'darwin') {
        if (sidecarScript) return { command: 'bash', args: [sidecarScript, target] };
        return { command: 'open', args: [target] };
    }
    if (platformName === 'win32') return { command: 'cmd', args: ['/c', 'start', '', target] };
    return { command: 'xdg-open', args: [target] };
}

/** 打开浏览器：打不开就算了（不影响服务本身） */
export function openBrowser(target: string, opts: { readonly repoRoot?: string | null } = {}): void {
    const { command, args } = openBrowserCommandOf(
        process.platform,
        target,
        process.platform === 'darwin' ? sidecarScriptOf(opts.repoRoot) : null,
    );
    try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore' });
        // spawn 失败是异步 error 事件（命令不存在等）；不挂监听会成为 uncaughtException
        child.once('error', () => {});
        child.unref();
    } catch {
        /* 无桌面环境 */
    }
}
