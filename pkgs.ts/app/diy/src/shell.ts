// pkgs.ts/app/diy/src/shell.ts —— 薄壳的 diy2 专属纯函数层（不 import electron：单测直跑）。
//
// 通用壳装配（userData 顺序 / 单实例锁 / 窗口 / 探活原语）在 @diy-agent/app-shell；
// 这里只放 diy2 的路径与 argv 判据。
//
// 配置、探活、argv 这些判据一律复用 `@diy-agent/diy2-runtime`（唯一真源，不在这里重抄一份）。

import { join, resolve } from 'node:path';

import { toArgv, type ConfigOverrides } from '@diy-agent/diy2-runtime';

/** 壳自己的 argv（与服务端同一份声明：`--home` / `--port` / `--name` 等原样透传给 server） */
export const SHELL_USAGE = `用法：diy app [options]

options:
      --home <dir>   数据根（缺省：生产 ~/.diy）
  -p, --port <n>     端口（缺省：生产 5192）
      --name <名字>   实例名
      --web-dir <dir> UI 产物目录（调试用；缺省取 diy2 的 build/prod/web）
  -h, --help         本帮助`;

/** 壳的运行位置：打包态从 Resources 取 diy2 产物，开发态从仓内 apps/diy2 取 */
export interface LayoutInput {
    packaged: boolean;
    resourcesPath: string;
    appPath: string;
}

/**
 * diy2 的 app 根（含 `build/prod/{server,web}`）：
 *   · 打包态 = `<Resources>/diy`（electron-builder extraResources 挂的）
 *   · 开发态 = `<repo>/apps/diy2`（appPath = `<repo>/pkgs.ts/app/diy`，向上三级到仓根）
 */
export function diy2DirOf(layout: LayoutInput): string {
    if (layout.packaged) return join(layout.resourcesPath, 'diy');
    return resolve(layout.appPath, '../../..', 'apps', 'diy2');
}

/** 服务端产物入口（`node` 跑的那个文件；打包态由 ELECTRON_RUN_AS_NODE 跑） */
export function serverEntryOf(diy2Dir: string): string {
    return join(diy2Dir, 'build', 'prod', 'server', 'index.mjs');
}

/** UI 产物目录（显式经 `--web-dir` 传给 server，不靠 server 自己向上找 appRoot） */
export function webDirOf(diy2Dir: string): string {
    return join(diy2Dir, 'build', 'prod', 'web');
}

/** 给 server 子进程的 argv：壳固定 `--mode production --launch prod`，其余配置原样转（服务端 argv 是唯一输入面） */
export function serverArgvOf(overrides: ConfigOverrides): string[] {
    return ['--mode', 'production', '--launch', 'prod', ...toArgv(overrides)];
}

/** server 子进程的环境：用 Electron 二进制以 node 身份跑（`ELECTRON_RUN_AS_NODE=1`） */
export function serverEnvOf(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' };
    // 调用方是 agent 工具时带 `DIY_AGENT_HOSTED`（#119：禁 agent 重启生产）；壳是用户开的窗口，不继承那个身份
    delete out['DIY_AGENT_HOSTED'];
    return out;
}
