#!/usr/bin/env node
// bin/diy — @diy-agent/diy 的唯一全局入口（合并原 diy2 CLI 与 diy2-electron 壳）。
//
//   diy app [options]         启动桌面应用（Electron 窗口；壳自己起/复用 diy server 子进程）
//   diy web [options]         起 web 服务（其余 diy 命令：stop / list / port / home / docs / runs /
//                             usage / sessions / traces / ops / service 全部由 @diy-agent/app-diy2 的 CLI 提供）
//   diy electron [--check]    准备 / 检查 Electron 二进制
//   diy --version | --help
//
// `app` / `electron` 在本文件处理；其余命令原样交给 @diy-agent/app-diy2 的 CLI 产物（同一份命令树）。
// 二进制引导逻辑在 ../build/prod/electron-bootstrap.mjs（与仓内 scripts/ensure-electron.mjs 共用一份实现，
// bundle 步骤从 scripts/ 拷进产物，别在这里重写一份）。
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // <pkg>/bin
const pkgRoot = join(here, "..");
const mainFile = join(pkgRoot, "build", "prod", "main", "index.mjs");
const bootstrapFile = join(pkgRoot, "build", "prod", "electron-bootstrap.mjs");

const readJson = (file) => {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
};
const readVersion = () => readJson(join(pkgRoot, "package.json"))?.version ?? "unknown";

const APP_HELP = `用法：diy app [options]

启动桌面应用（Electron 窗口）。壳会按 diy 的数据根裁决起/复用 server 子进程，
再打开 http://127.0.0.1:<port>；关窗即退出并收掉自己起的子进程。

options:
      --home <dir>   数据根（缺省：生产 ~/.diy）
  -p, --port <n>     端口（缺省：生产 5192）
      --name <名字>   实例名
      --mirror=<url>  指定 Electron 二进制下载镜像
      --zip=<file>    用本地 zip 离线准备 Electron 二进制
      --help          本帮助

（diy 的其它命令：diy web / diy stop / diy list / diy port / diy ops / diy traces …）`;

/** @diy-agent/app-diy2 的包目录（server / web / cli 产物都在它下面） */
export function resolveAppDiy2Dir() {
    try {
        const req = createRequire(import.meta.url);
        return dirname(req.resolve("@diy-agent/app-diy2/package.json"));
    } catch {
        // 开发态：包在 <repo>/pkgs.ts/app/diy → 仓根/apps/diy2
        return resolve(pkgRoot, "../../..", "apps/diy2");
    }
}

/**
 * 解析属于本入口的 argv（`app` / `electron` 子命令；其余交给 app-diy2 CLI）。
 * @returns {{kind: "help"|"version"|"app-help"|"electron"|"app"|"cli", check: boolean, mirror?: string, zip?: string, passthrough: string[], cliArgs: string[]}}
 */
export function parseArgs(argv) {
    const out = { kind: "cli", check: false, passthrough: [], cliArgs: argv };
    const first = argv[0];
    if (first === undefined || first === "help" || first === "--help" || first === "-h") return { ...out, kind: "help" };
    if (first === "--version" || first === "-v" || first === "-V" || first === "version") return { ...out, kind: "version" };
    if (first !== "app" && first !== "electron") return out;
    out.kind = first;
    let i = 1;
    for (; i < argv.length; i += 1) {
        const arg = argv[i];
        if (first === "app" && (arg === "--help" || arg === "-h")) return { ...out, kind: "app-help" };
        if (arg === "--check") out.check = true;
        else if (arg.startsWith("--mirror=")) out.mirror = arg.slice("--mirror=".length);
        else if (arg.startsWith("--zip=")) out.zip = arg.slice("--zip=".length);
        else out.passthrough.push(arg); // 其余原样交给壳（--home / --port / --name …）或 electron
    }
    return out;
}

const log = (msg) => console.log(`[diy] ${msg}`);

/** 解析 electron 包位置与版本（找不到就报清楚怎么修） */
function resolveElectron() {
    try {
        const require = createRequire(import.meta.url);
        const dir = dirname(require.resolve("electron"));
        const version = readJson(join(dir, "package.json"))?.version;
        return version ? { dir, version } : null;
    } catch {
        return null;
    }
}

/** 把命令原样交给 @diy-agent/app-diy2 的 CLI 产物（同一份命令树：web/stop/list/ops/traces…） */
async function delegateCli(args) {
    const cliEntry = join(resolveAppDiy2Dir(), "build", "prod", "cli", "index.mjs");
    if (!existsSync(cliEntry)) {
        console.error(`✗ 缺 diy CLI 产物：${cliEntry}`);
        console.error("  仓库里：cd apps/diy2 && ./sha.sh build；npm 安装的包：重装 @diy-agent/diy");
        return 78;
    }
    // CLI 自己读 process.argv.slice(2)；把属于它的 argv 摆回去（原地调用，stdio / 信号 / 退出码都直通）
    process.argv = [process.argv[0] ?? "node", process.argv[1] ?? "diy", ...args];
    const loaded = await import(pathToFileURL(cliEntry).href);
    return loaded?.exitCode ?? process.exitCode ?? 0;
}

/** 入口主逻辑。返回退出码（0 = 成功）。 */
export async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);

    if (args.kind === "help") {
        console.log(`diy — diy 命令行\n\n  diy app [options]         启动桌面应用（Electron 窗口）\n  diy electron [--check]    准备 / 检查 Electron 二进制\n`);
        console.log("其它命令（@diy-agent/app-diy2 CLI）：");
        return delegateCli(["--help"]);
    }
    if (args.kind === "app-help") {
        console.log(APP_HELP);
        return 0;
    }
    if (args.kind === "version") {
        console.log(`@diy-agent/diy ${readVersion()}`);
        const electron = resolveElectron();
        if (electron) console.log(`electron ${electron.version}`);
        return 0;
    }
    if (args.kind === "cli") {
        return delegateCli(args.cliArgs);
    }

    const electron = resolveElectron();
    if (!electron) {
        console.error("✗ 找不到 electron 包（依赖没装上）：重装 npm i -g @diy-agent/diy");
        return 1;
    }
    if (!existsSync(bootstrapFile)) {
        console.error(`✗ 缺少 electron-bootstrap：${bootstrapFile}\n  这个包安装不完整，重装试试`);
        return 1;
    }
    // 动态 import：--check / --version 不该为了一句警告就加载 300 行 bootstrap
    const { ensureElectronBinary, locateElectronBinary } = await import(new URL("../build/prod/electron-bootstrap.mjs", import.meta.url).href);

    // --mirror / --zip：等价于对应环境变量（命令行优先）
    if (args.mirror) process.env["ELECTRON_MIRROR"] = args.mirror;
    if (args.zip) process.env["DIY_ELECTRON_ZIP"] = args.zip;

    if (args.kind === "electron") {
        if (args.check) {
            const found = locateElectronBinary({ version: electron.version, electronDir: electron.dir });
            if (found) {
                log(`✓ Electron v${electron.version} 已就绪（${found.source}）：${found.dir}`);
                return 0;
            }
            log(`✗ Electron v${electron.version} 未就绪（store 与 node_modules/electron/dist 都没有）`);
            log("  需要下载就跑：diy electron");
            return 1;
        }
        const ready = await ensureElectronBinary({ version: electron.version, electronDir: electron.dir, log }).catch(
            (cause) => {
                console.error(`✗ ${cause instanceof Error ? cause.message : cause}`);
                return null;
            },
        );
        if (!ready) return 1;
        log(`✓ 就绪（${ready.source}）：${ready.exe}`);
        return 0;
    }

    // app：启动 Electron 薄壳（main 是 vite 单文件 bundle，产物在 build/prod/main/index.mjs）
    if (!existsSync(mainFile)) {
        console.error(`✗ 缺少主进程产物：${mainFile}\n  这个包安装不完整，重装：npm i -g @diy-agent/diy`);
        return 1;
    }
    log(`@diy-agent/diy ${readVersion()}`);
    const ready = await ensureElectronBinary({ version: electron.version, electronDir: electron.dir, log }).catch(
        (cause) => {
            console.error(`✗ Electron 准备失败：${cause instanceof Error ? cause.message : cause}`);
            return null;
        },
    );
    if (!ready) return 1;

    log("启动应用...");
    return new Promise((resolvePromise) => {
        const child = spawn(ready.exe, [mainFile, ...args.passthrough], {
            stdio: "inherit",
            env: { ...process.env, DIY_CLI: process.argv[1] ?? "diy" },
        });
        child.on("error", (cause) => {
            console.error(`✗ 启动 Electron 失败（${ready.exe}）：${cause.message}`);
            resolvePromise(1);
        });
        child.on("close", (code, signal) => {
            if (signal) process.kill(process.pid, signal);
            else resolvePromise(code ?? 0);
        });
    });
}

/**
 * 是否「被当作脚本直接执行」。
 * 必须比 realpath：npm 装出来的 bin 是**软链**，直接比 pathToFileURL 会不相等 ——
 * 症状是「装完运行什么都不发生」（##478 实测）。
 */
function isEntryPoint() {
    const arg = process.argv[1];
    if (!arg) return false;
    try {
        return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isEntryPoint()) {
    process.exitCode = await main();
}
