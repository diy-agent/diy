// pkgs.ts/app/diy/src/index.ts —— Electron 主进程入口（薄壳；包名 @diy-agent/diy）。
//
// 通用壳装配（userData 顺序 / 单实例锁 / 窗口默认 / 退出收尾）在 @diy-agent/app-shell；
// 这里只放 diy 专属的 adapter：配置裁决 / 迁移门 / 拉起或复用 diy server 子进程。

import { app, BrowserWindow } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
    earlyHomeOf,
    launchAppShell,
    setAppUserDataEarly,
    waitForInstance,
    type ServerHandle,
} from '@diy-agent/app-shell';
import {
    clearStartupError,
    needsHomeMigrationSync,
    parseEntryOptions,
    probeMine,
    prodHomeDir,
    readStartupError,
    resolveConfig,
    serverOptions,
    toOverrides,
    type ConfigOverrides,
} from '@diy-agent/diy-runtime';

import {
    contentUpdateFailureMessage,
    resolveContent,
    restoreContentPointer,
    type ResolvedContent,
} from './content-update';
import { installContentUpdater } from './content-updater';
import { runMigrationGate } from './migrate';
import { diyDirOf, serverArgvOf, serverEntryOf, serverEnvOf, SHELL_USAGE, webDirOf } from './shell';
import { installUpdater } from './updater';

const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;
const STOP_BUDGET_MS = 2_500;

function log(message: string): void {
    console.log(`[diy] ${message}`);
}

/**
 * diy 的 app 根（含 build/prod/{server,web}）：
 *   ① 打包态（electron-builder）= Resources/diy；
 *   ② npm 安装 = 运行依赖 @diy-agent/app-diy 的包目录（仓内开发时 workspace 软链也解析到 apps/diy）；
 *   ③ 兜底：开发态 bundle 在 <pkg>/build/prod/main → 仓根 apps/diy。
 */
function resolveDiyDir(): string {
    if (app.isPackaged) return diyDirOf({ packaged: true, resourcesPath: process.resourcesPath, appPath: '' });
    try {
        const req = createRequire(import.meta.url);
        return dirname(req.resolve('@diy-agent/app-diy/package.json'));
    } catch {
        return diyDirOf({ packaged: false, resourcesPath: '', appPath: resolve(import.meta.dirname, '../../..') });
    }
}

/** 壳的参数（打包态去掉 argv[0]；开发态 `npx electron .` 还有 argv[1] = app 目录）；忽略 mac 的 `-psn_*` */
function shellArgv(): string[] {
    return process.argv.slice(app.isPackaged ? 1 : 2).filter((arg) => !arg.startsWith('-psn_'));
}

type ResolvedConfig = Awaited<ReturnType<typeof resolveConfig>>;

let config: ResolvedConfig | null = null;
let overrides: ConfigOverrides = {};
/** 当前 server 端口（复用到的或起来后的）：自动更新等轮末看 `/api/idle` 用 */
let activePort: number | null = null;
/** 当前生效的内容（数据根 runtime 里的新版本优先，否则壳内嵌快照）：内容更新后换它 */
let currentContent: ResolvedContent | null = null;
/** 主窗口 reference（内容更新后重启 server 要 reload 它） */
let mainWin: BrowserWindow | null = null;
/** 当前自己起的 server 句柄（内容更新重启时先停旧的，停完换新的） */
let latestHandle: ServerHandle | null = null;

/** 收掉自己起的 server 子进程（SIGTERM → STOP_BUDGET_MS 后 SIGKILL） */
function stopChild(
    child: ChildProcess,
    state: { exited: { code: number | null; signal: string | null } | null },
): Promise<void> {
    if (state.exited !== null) return Promise.resolve();
    return new Promise((done) => {
        const timer = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {
                /* 已死 */
            }
            done();
        }, STOP_BUDGET_MS);
        child.once('exit', () => {
            clearTimeout(timer);
            done();
        });
        child.kill('SIGTERM');
    });
}

// Chromium 的 GPU / network 子进程在模块求值后很快按默认 userData 起 —— 必须在任何 await 之前设好。
// 与 diy 的数据根 ../electron_user_data 分开（Cookies/profile 落数据根下）。
// 这次启动要进迁移页时（旧 ~/.diy2 要搬回来 / ~/.diy 是旧数据）先把 userData 放临时目录：
// 不然 Chromium 正占着 `~/.diy/electron_user_data`，Windows 上会把「`~/.diy` → `~/.diy1.backup`」的改名挡住。
const earlyHome = earlyHomeOf(shellArgv(), prodHomeDir());
const earlyMigrating = needsHomeMigrationSync({ home: earlyHome });
setAppUserDataEarly(earlyMigrating ? join(tmpdir(), 'diy-migrate-user-data') : join(earlyHome, 'electron_user_data'));

void launchAppShell({
    name: 'diy',
    home: earlyHome,
    window: { title: 'diy', width: 1200, height: 800, minWidth: 900, minHeight: 600 },
    // preload 与主进程产物同目录（build/prod/main/preload.cjs，打包后在 app.asar 里）
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs') },

    preReady: async ({ home }) => {
        const parsed = parseEntryOptions(serverOptions, shellArgv(), SHELL_USAGE);
        if (parsed.exit !== null) {
            if (parsed.exit !== 0) app.exit(parsed.exit);
            return 'cancel';
        }
        overrides = toOverrides(parsed.input);

        // 数据根 / 端口 / 端口记录：走 diy 自己的配置裁决（与 `diy web` 同一份真源）
        config = await resolveConfig({ moduleDir: import.meta.dirname, mode: 'production', overrides });

        // 数据根改名迁移（旧 `~/.diy2` → `~/.diy`）：需要迁移时**打开迁移页**（不弹框退出）——
        // 停旧实例 / 备份旧 ~/.diy→~/.diy1.backup / 搬数据 都是页面里的步骤，用户点一下开始，
        // 完成后应用重启直接进主界面。用户关窗不迁 → 'cancel'（应用退出，不动任何数据）。
        const gate = await runMigrationGate({
            home,
            preload: join(import.meta.dirname, 'preload.cjs'),
            log,
        });
        if (gate === 'cancel') return 'cancel';

        // 内容版本：数据根 `<home>/runtime` 里装过的新版本优先；没有则用壳内嵌快照。
        currentContent = await resolveContent(home, resolveDiyDir());
        log(`内容版本 ${currentContent.version}（${currentContent.source}）${currentContent.dir}`);

        // 自动更新（壳 = electron-updater 整包）：IPC / 定时检查 / 等轮末空闲置。
        // 开发态（app.isPackaged=false）phase 恒为 unsupported，不检查。
        installUpdater({ getPort: () => activePort, log });

        // 内容更新（npm 拉 @diy-agent/app-diy 新版本）：装好 → 停 server → 新入口起 → reload 窗口。
        installContentUpdater({
            home,
            bundledDir: resolveDiyDir(),
            getContent: () => currentContent!,
            apply: applyContentUpdate,
            log,
        });
    },

    server: {
        probe: async () => {
            if (config === null) return null;
            const mine = await probeMine(config);
            if (mine === null) return null;
            activePort = mine.port;
            return { url: `http://127.0.0.1:${String(mine.port)}`, port: mine.port };
        },

        async start({ win }) {
            mainWin = win;
            const handle = await startServer();
            latestHandle = handle;
            // 返回一个稳定句柄：内容更新重启后，退出收尾 / isAlive 都看最新的那个子进程
            return {
                url: handle.url,
                port: handle.port,
                isAlive: () => latestHandle?.isAlive?.() ?? handle.isAlive?.() ?? true,
                stop: async () => {
                    const h = latestHandle;
                    latestHandle = null;
                    if (h?.stop !== undefined) await h.stop();
                },
            };
        },
    },
});

/** 用 `currentContent` 的内容目录起 server 子进程，等它就绪后返回句柄 */
async function startServer(): Promise<ServerHandle> {
    if (config === null) throw new Error('配置尚未裁决');
    if (currentContent === null) throw new Error('内容目录尚未解析');
    const contentDir = currentContent.dir;
    const serverEntry = serverEntryOf(contentDir);
    if (!existsSync(serverEntry)) {
        throw new Error(`缺服务端产物：找不到 ${serverEntry}\n开发态先在仓根跑 ./sha.sh build prod；打包态请重装。`);
    }
    const serverOverrides = { ...overrides, webDir: overrides.webDir ?? webDirOf(contentDir) };

    // 每次起 server 前清掉旧的启动错误文件（否则可能读到上一次失败的旧原因）
    clearStartupError(config.home);
    let stderrTail = '';
    const child = spawn(process.execPath, [serverEntry, ...serverArgvOf(serverOverrides)], {
        env: serverEnvOf(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
        try {
            process.stdout.write(chunk);
        } catch {
            /* 打包态无控制台时忽略 */
        }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        stderrTail = `${stderrTail}${text}`.slice(-4000);
        try {
            process.stderr.write(chunk);
        } catch {
            /* 打包态无控制台时忽略 */
        }
    });
    const childState: { exited: { code: number | null; signal: string | null } | null; stopping: boolean } = {
        exited: null,
        stopping: false,
    };
    child.once('exit', (code, signal) => {
        childState.exited = { code, signal };
        if (!childState.stopping) log(`server 子进程退出 code=${String(code)} signal=${String(signal)}`);
    });
    child.once('error', (error) => {
        log(`server 子进程起不来：${error.message}`);
    });

    const mine = await waitForInstance({
        probe: () => probeMine(config!),
        timeoutMs: READY_TIMEOUT_MS,
        pollMs: READY_POLL_MS,
        isAlive: () => childState.exited === null,
    });
    if (mine === null) {
        childState.stopping = true;
        await stopChild(child, childState);
        // 服务端拒绝启动时会把可读原因落到 <home>/runtime/startup-error.json（如库比内容新）
        const startupError = readStartupError(config.home);
        if (startupError !== null) {
            throw new Error(startupError.message);
        }
        const exitInfo =
            childState.exited !== null
                ? `server 子进程提前退出（code=${String(childState.exited.code)} signal=${String(childState.exited.signal)}）`
                : `${String(READY_TIMEOUT_MS / 1000)}s 内没等到 /api/info 应答（看终端日志）`;
        const tail = stderrTail.trim().split('\n').slice(-2).join(' / ');
        throw new Error(tail === '' ? exitInfo : `${exitInfo}：${tail}`);
    }
    clearStartupError(config.home);
    log(
        `server 已就绪 pid=${String(mine.pid)} port=${String(mine.port)} home=${config.home} 内容=${currentContent.version}`,
    );
    activePort = mine.port;
    return {
        url: `http://127.0.0.1:${String(mine.port)}`,
        port: mine.port,
        isAlive: () => childState.exited === null,
        stop: () => {
            childState.stopping = true;
            return stopChild(child, childState);
        },
    };
}

/**
 * 内容更新后的生效：停自己起的旧 server → 用新内容目录起 server → reload 窗口。
 * 复用到的外部实例（不是本窗口起的）不杀 —— 直接抛错，让人手动重启（免得动别人的进程）。
 */
async function applyContentUpdate(next: ResolvedContent): Promise<void> {
    const win = mainWin ?? BrowserWindow.getAllWindows()[0];
    if (win === undefined || win === null) throw new Error('没有可刷新的窗口');
    if (latestHandle === null) {
        throw new Error('当前 server 不是本窗口起的（复用了已有实例）—— 请手动重启实例后重试更新');
    }
    if (config === null) throw new Error('配置尚未裁决');
    const before = currentContent;
    if (before === null) throw new Error('当前内容尚未解析');
    const home = config.home;
    const previous = latestHandle;
    latestHandle = null;
    if (previous?.stop !== undefined) await previous.stop();
    currentContent = next;
    try {
        const handle = await startServer();
        latestHandle = handle;
        await win.loadURL(handle.url);
    } catch (newError) {
        const newMsg = newError instanceof Error ? newError.message : String(newError);
        log(`内容 ${next.version} 启动失败：${newMsg}；回滚指针到 ${before.version}`);
        if (latestHandle !== null) {
            const stale = latestHandle;
            latestHandle = null;
            try {
                await stale.stop?.();
            } catch {
                /* 已死 */
            }
        }
        await restoreContentPointer(home, before).catch((error: unknown) => {
            log(`回滚内容指针失败：${error instanceof Error ? error.message : String(error)}`);
        });
        currentContent = before;
        let oldError: string | undefined;
        try {
            const handle = await startServer();
            latestHandle = handle;
            await win.loadURL(handle.url);
        } catch (rollbackError) {
            oldError = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        }
        const message = contentUpdateFailureMessage({
            nextVersion: next.version,
            beforeVersion: before.version,
            newError: newMsg,
            ...(oldError === undefined ? {} : { oldError }),
        });
        log(message);
        throw new Error(message);
    }
}
