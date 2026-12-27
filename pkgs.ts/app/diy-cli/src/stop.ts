// src/cli/stop.ts —— 停一个进程（SIGTERM → 等 → SIGKILL；Windows 整棵进程树 taskkill）。
//
// 单独一个文件的理由只有一个：**断开循环依赖**。`instance.ts`（命令树）与 `web.ts`
// （进程生命周期）都要用它，而 web.ts 又要被 instance.ts 引用（`diy web` 是顶层命令）——
// 放在任一侧都会成环（实测：instance 顶层求值时 webProcedure 还在 TDZ 里）。
// 判据：谁都不依赖、只被两边 import 的东西，单独成模块。

import { stopPidTree } from '@diy-agent/diy-runtime';

/** 停一个实例进程（含子进程）；返回是否真的发过信号（已经没了 = false） */
export async function stopOne(pid: number): Promise<boolean> {
    return stopPidTree(pid);
}
