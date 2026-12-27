// open-browser.ts —— 「打开一个 URL」的宿主实现（平台命令由 `@diy-agent/os` 策略给，本文件不读平台）。
//
// 三层：
//   · 平台命令（macOS `open` / Windows `cmd /c start` / Linux `xdg-open`）→ `os.openUrlCommand(target)`；
//   · 仓库里的 `scripts/open-on-sidecar.sh`（有副屏落副屏，脚本自己按平台降级）→ 仅当
//     `os.caps.windowPlacement.sidecarDisplay`（随航是系统能力的平台，即 macOS）且仓库里真有脚本时用；
//   · 打不开一律不抛（无桌面环境 / 缺命令都不能把服务本身带崩）。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { os } from '@diy-agent/os';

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

/**
 * 打开 URL 的命令（纯函数）：`sidecarScript` 给了就走它（`bash <script> <url>`），
 * 否则用注入的 `opener`（缺省 `os.openUrlCommand` —— 平台差异在 os 策略层）。
 */
export function openBrowserCommandOf(
    target: string,
    sidecarScript: string | null = null,
    opener: (target: string) => OpenBrowserCommand = (url) => os.openUrlCommand(url),
): OpenBrowserCommand {
    if (sidecarScript !== null) return { command: 'bash', args: [sidecarScript, target] };
    return opener(target);
}

/** 打开浏览器：打不开就算了（不影响服务本身） */
export function openBrowser(target: string, opts: { readonly repoRoot?: string | null } = {}): void {
    const script = os.caps.windowPlacement.sidecarDisplay ? sidecarScriptOf(opts.repoRoot) : null;
    const { command, args } = openBrowserCommandOf(target, script);
    try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore' });
        // spawn 失败是异步 error 事件（命令不存在等）；不挂监听会成为 uncaughtException
        child.once('error', () => {});
        child.unref();
    } catch {
        /* 无桌面环境 */
    }
}
