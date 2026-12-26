// runtime-env.ts —— 子进程环境（运行环境差异：Electron 主进程 vs 普通 Node）
//
// 为什么在这里：`process.versions.electron` 是**宿主运行环境事实**（同 `process.platform` 一样属平台层）——
// 5 处 fork 子进程的地方各写一遍几乎一字不差的判断，收成这一个函数（机器护栏见
// scripts/check-os-boundary.mjs：不在 os 之外直接读 process.versions.electron）。

import { hostIsElectron } from './os-instance.js';

/**
 * 给「要 fork 的 Node 子进程」用的 env。
 *
 * 在 Electron 里 `process.execPath` 是 Electron 本体 —— 子进程不带 `ELECTRON_RUN_AS_NODE=1`
 * 会被当成 Electron 再起一个壳，而不是当 Node 跑脚本。不在 Electron 里就原样返回（不拷贝）。
 */
export function nodeChildEnv<T extends NodeJS.ProcessEnv>(env: T, electron: boolean = hostIsElectron): T {
    return electron ? ({ ...env, ELECTRON_RUN_AS_NODE: '1' } as T) : env;
}
