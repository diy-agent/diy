// 🎯 shell 能力的**探测缓存**（OS 策略 + 进程内缓存）
//
// 探测本身在策略里（POSIX 固定 /bin/bash；Windows 试 Git Bash → pwsh → powershell）。
// 这里只缓存一次 —— shell 路径不会变。
//
// 命令拼装（`buildInvocation`）与工具名（`shellToolName`）在 `@diy-agent/tools`（##515 第 1 步）：
// 那是工具语义，任何宿主都该用同一份。本文件只留“本机有哪些 shell”的缓存 +
// `@diy-agent/os` 的探测入口（2026-12-27：探测从 tools 上移到这里，平台差异只在 os）。

import { os } from './index.js';
import type { ShellSpec } from './types.js';

let cached: ShellSpec[] | undefined;

/** 本机可用的 shell 能力（首选在前）。进程内缓存 —— shell 路径不会变。 */
export function shellSpecs(): ShellSpec[] {
    cached ??= os.resolveShells();
    return cached;
}

/** 首选能力（`shellSpecs()[0]`；都没有时给一个 `missing` 哨兵，供错误文案使用）。 */
export function preferredShell(): ShellSpec {
    return (
        shellSpecs()[0] ?? {
            kind: 'bash',
            file: 'bash',
            label: 'bash',
            missing: true,
            tried: [],
        }
    );
}

/** 仅测试用：丢掉缓存。 */
export function resetShellForTest(): void {
    cached = undefined;
}
