// os-instance.ts — OS 策略单例（从 index.ts 抽出来，避免 process-sampler 反向依赖 index 成环）
//
// 规则不变：**全仓唯一**允许看 `process.platform` 的地方就是这里（原来在 index.ts）。
import { createPosixOs, defaultPosixDeps } from './posix.js';
import { createWin32Os, defaultWin32Deps } from './win32.js';
import type { OsStrategy } from './types.js';

/**
 * 平台选型（唯一按平台**选型**的地方）。
 *
 * `DIY_OS_STRATEGY=posix|win32` 只给 CI 冒烟 / 排障用：非法值**不崩**（模块初始化抛错会连
 * 配置 UI 都起不来），warn 后回落平台事实。
 */
export function osKindOf(raw: string | undefined, platform: NodeJS.Platform): 'posix' | 'win32' {
    if (raw === 'posix' || raw === 'win32') return raw;
    if (raw !== undefined && raw.trim() !== '') {
        // 这里是**模块求值期**（@diy-agent/os 被 import 的那一刻，早于 installAppLog）—— OTel 此时还是 noop，
        // 只能直接写 console，否则这条配置告警会默默丢掉
        console.warn(
            `[os] 忽略非法 DIY_OS_STRATEGY=${JSON.stringify(raw)}（只认 posix / win32），按平台 ${platform} 选型`,
        );
    }
    return platform === 'win32' ? 'win32' : 'posix';
}

/**
 * 本进程的平台事实（`process.platform` 的唯一读取点）。
 * 其它文件（包括 os 包内的 shell-detect）需要平台事实就从这里取，不直接读 `process.platform`。
 */
export const hostPlatform: NodeJS.Platform = process.platform;

/**
 * 是否跑在 Electron 里（`process.versions.electron` 的唯一读取点）。
 * 用途：fork 的 Node 子进程必须带 `ELECTRON_RUN_AS_NODE=1`（见 runtime-env.ts）。
 */
export const hostIsElectron: boolean = process.versions.electron !== undefined;

/** 本进程生效的 OS 策略（单例；无状态，可安全共享）。 */
export const os: OsStrategy =
    osKindOf(process.env['DIY_OS_STRATEGY'], hostPlatform) === 'win32'
        ? createWin32Os(defaultWin32Deps(process.env, Date.now))
        : createPosixOs(defaultPosixDeps(hostPlatform));
