// pkgs.ts/app/diy/src/index.ts —— Electron 主进程入口（薄壳；包名 @diy-agent/diy）。
//
// 通用壳装配（userData 顺序 / 单实例锁 / 窗口默认 / 退出收尾）在 @diy-agent/app-shell；
// 这里只放 diy 专属的 adapter：配置裁决 / 数据根自动迁移 / 拉起或复用 diy server 子进程。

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
    autoSettleHomeMigration,
    clearStartupError,
    fetchInfo,
    findHomeInstances,
    isPidAlive,
    needsHomeMigrationSync,
    appOptions,
    parseEntryOptions,
    probeMine,
    prodHomeDir,
    readStartupError,
    resolveConfig,
    stopPidTree,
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
import { showRecoveryWindow } from './recovery';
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
/** 本次启动是否已经进过 server.start（之后的 probe 是轮询热路径，不再做端口扫描） */
let serverStarting = false;
/** 启动副作用（ updater / content-updater ）只装一次（恢复窗重试会再跑 preReady） */
let sideEffectsInstalled = false;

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
// 这次启动要改名 `~/.diy`（旧 ~/.diy2 要搬回来 / ~/.diy 是旧数据）时先把 userData 放临时目录：
// 不然 Chromium 正占着 `~/.diy/electron_user_data`，Windows 上会把「`~/.diy` → `~/.diy1.backup`」的改名挡住。
// （conflict 不改 target，needsHomeMigrationSync 返回 false，单实例锁继续有效。）
const earlyHome = earlyHomeOf(shellArgv(), prodHomeDir());
const earlyMigrating = needsHomeMigrationSync({ home: earlyHome });
setAppUserDataEarly(earlyMigrating ? join(tmpdir(), 'diy-migrate-user-data') : join(earlyHome, 'electron_user_data'));

void launchAppShell({
    name: 'diy',
    home: earlyHome,
    window: { title: 'diy', width: 1200, height: 800, minWidth: 900, minHeight: 600 },
    // preload 与主进程产物同目录（build/prod/main/preload.cjs，打包后在 app.asar 里）；webSecurity 显式声明
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs'), webSecurity: true },

    preReady: async ({ home }) => {
        serverStarting = false;
        // 壳固定 production（`--mode` 不进壳的选项面）；数据根缺省由**壳这个入口**自己定：
        // `earlyHome`（`--home` 或 ~/.diy）显式传给核心 —— `resolveHome` 不再有生产缺省（default-params P0）。
        const parsed = parseEntryOptions(appOptions, shellArgv(), SHELL_USAGE);
        if (parsed.exit !== null) {
            if (parsed.exit !== 0) app.exit(parsed.exit);
            return 'cancel';
        }
        overrides = { ...toOverrides(parsed.input), home: home };

        // 数据根 / 端口 / 端口记录：走 diy 自己的配置裁决（与 `diy web` 同一份真源）
        config = await resolveConfig({ moduleDir: import.meta.dirname, mode: 'production', overrides });

        // 数据根改名迁移（旧 `~/.diy2` → `~/.diy`）：**自动做、不开页、不等点击**（u57）。
        // 实时端口探测旧实例 → 杀进程树 → 备份旧 ~/.diy → 搬数据；失败自动重试（已用尽才抛给恢复窗）。
        // conflict（两家都有 diy.db）不阻断：保留现有 ~/.diy，旧家整份改名备份。
        const settled = await autoSettleHomeMigration({ home });
        for (const note of settled.notes) log(`数据根迁移：${note}`);
        if (settled.kind === 'failed') {
            const pids = settled.livePids !== undefined && settled.livePids.length > 0
                ? `（旧实例 pid ${settled.livePids.join(', ')}）`
                : '';
            throw new Error(`数据根迁移失败：${settled.error ?? '未知错误'}${pids}`);
        }

        // 内容版本：数据根 `<home>/runtime` 里装过的新版本优先；没有则用壳内嵌快照。
        currentContent = await resolveContent(home, resolveDiyDir());
        log(`内容版本 ${currentContent.version}（${currentContent.source}）${currentContent.dir}`);

        if (!sideEffectsInstalled) {
            sideEffectsInstalled = true;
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
        }
    },

    // 启动失败的可恢复入口（u59）：不再弹框退出，开恢复窗给动作（重试 / 结束占用进程 /
    // 换端口重试 / 打开数据根 / 打开日志 / 复制诊断）；关窗 = 退出。
    onStartupError: async (info) => {
        log(`启动失败（第 ${String(info.attempt)} 次）：${info.message}`);
        return showRecoveryWindow({
            title: 'diy · 启动失败',
            message: info.message,
            home: config?.home ?? earlyHome,
            logDir: join(config?.home ?? earlyHome, 'log'),
            preload: join(import.meta.dirname, 'preload.cjs'),
            onSwitchPort: () => {
                overrides = { ...overrides, port: 0 };
            },
            killBusy: killBusyInstances,
        });
    },

    server: {
        probe: async () => {
            if (config === null) return null;
            // 启动前探一次（带端口扫描兜底：app.port 记录缺失/过时也能发现同 home 活实例 → 复用）；
            // start 之后的轮询只探记录 / 配置端口（热路径不扫 1000 个端口）。
            const mine = await probeMine(config, { scan: !serverStarting });
            if (mine === null) return null;
            activePort = mine.port;
            return { url: `http://127.0.0.1:${String(mine.port)}`, port: mine.port };
        },

        async start({ win }) {
            mainWin = win;
            serverStarting = true;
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

/** 恢复窗的「结束占用进程」：实时端口探测（/api/info 自报）+ 杀进程树 + 复核 */
async function killBusyInstances(): Promise<string> {
    const home = config?.home ?? earlyHome;
    const found = await findHomeInstances([home], { scan: true });
    // 配置端口上如果有别的数据根的 diy 实例也列出来（它正是占着端口的那个）
    if (config !== null && config.port > 0) {
        try {
            const info = await fetchInfo(config.port, 1000);
            if (!found.some((item) => item.pid === info.pid)) found.push(info);
        } catch {
            /* 端口上没人 / 不是 diy */
        }
    }
    const targets = found.filter((item) => item.pid !== process.pid);
    if (targets.length === 0) return '没有发现还在运行的 diy 实例（实时端口探测未命中）';
    const notes: string[] = [];
    for (const inst of targets) {
        const before = isPidAlive(inst.pid);
        await stopPidTree(inst.pid);
        const alive = isPidAlive(inst.pid);
        notes.push(
            `pid ${String(inst.pid)} port ${String(inst.port ?? '?')} home ${inst.home} → ` +
                (alive ? '仍在运行（可能权限不足 / 受保护进程）' : before ? '已结束' : '已不在'),
        );
    }
    log(`恢复窗结束占用进程：${notes.join('；')}`);
    return notes.join('\n');
}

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
        probe: () => probeMine(config!, { scan: false }),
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
