// pkgs.ts/app/diy/src/index.ts —— Electron 主进程入口（薄壳；包名 @diy-agent/diy）。
//
// 只做三件事：拉起/复用 diy2 server 子进程 → 开窗口加载 http://127.0.0.1:<port> → 关窗即退（收掉自己起的子进程）。
// 服务端业务（REST/RPC/agent/模型/观测）全在 diy2 自己的 server 产物里，这里不 import 任何业务代码。

import { app, BrowserWindow, dialog, shell as electronShell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import {
    autoMigrateHome,
    parseEntryOptions,
    probeMine,
    prodHomeDir,
    resolveConfig,
    serverOptions,
    toOverrides,
} from '@diy-agent/diy2-runtime';

import {
    diy2DirOf,
    earlyHomeOf,
    serverArgvOf,
    serverEntryOf,
    serverEnvOf,
    SHELL_USAGE,
    waitForInstance,
    webDirOf,
} from './shell';

const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;
const STOP_BUDGET_MS = 2_500;
const WINDOW_WIDTH = 1200;
const WINDOW_HEIGHT = 800;
const WINDOW_MIN_WIDTH = 900;
const WINDOW_MIN_HEIGHT = 600;

function log(message: string): void {
    console.log(`[diy] ${message}`);
}

/**
 * diy2 的 app 根（含 build/prod/{server,web}）：
 *   ① 打包态（electron-builder）= Resources/diy2；
 *   ② npm 安装 = 运行依赖 @diy-agent/app-diy2 的包目录（仓内开发时 workspace 软链也解析到 apps/diy2）；
 *   ③ 兜底：开发态 bundle 在 <pkg>/build/prod/main → 仓根 apps/diy2。
 */
function resolveDiy2Dir(): string {
    if (app.isPackaged) return diy2DirOf({ packaged: true, resourcesPath: process.resourcesPath, appPath: '' });
    try {
        const req = createRequire(import.meta.url);
        return dirname(req.resolve('@diy-agent/app-diy2/package.json'));
    } catch {
        return diy2DirOf({ packaged: false, resourcesPath: '', appPath: resolve(import.meta.dirname, '../../..') });
    }
}

/** 壳的参数（打包态去掉 argv[0]；开发态 `npx electron .` 还有 argv[1] = app 目录）；忽略 mac 的 `-psn_*` */
function shellArgv(): string[] {
    return process.argv.slice(app.isPackaged ? 1 : 2).filter((arg) => !arg.startsWith('-psn_'));
}

async function main(): Promise<void> {
    const parsed = parseEntryOptions(serverOptions, shellArgv(), SHELL_USAGE);
    if (parsed.exit !== null) {
        app.exit(parsed.exit);
        return;
    }
    const overrides = toOverrides(parsed.input);

    // 数据根 / 端口 / 端口记录：走 diy2 自己的配置裁决（与 `diy2 web` 同一份真源）
    const config = await resolveConfig({ moduleDir: import.meta.dirname, mode: 'production', overrides });

    // 数据根改名迁移（diy2 `~/.diy2` → diy `~/.diy`，2026-12-23）：与 `diy web` 同一份自动侦测。
    // 被挡（旧家还有活实例 / 两边都有 diy2.db）→ **不开窗**：硬拿 ~/.diy 起会在那建空库撞端口
    // （2026-12-24 实测）。弹清楚原因，让人先 `diy migrate-home`。
    const migrated = await autoMigrateHome({ home: config.home });
    for (const note of migrated.notes) log(note);
    if (migrated.kind === 'blocked') {
        dialog.showErrorBox('diy：数据根要先处理', migrated.notes.join('\n'));
        app.quit();
        return;
    }

    // 单实例锁按数据根分（lab 与生产各开一个窗口才不互相挡）；userData 已在模块顶层设好
    if (!app.requestSingleInstanceLock()) {
        log('已有同数据根的窗口在跑 → 退出');
        app.quit();
        return;
    }

    const diy2Dir = resolveDiy2Dir();
    const serverEntry = serverEntryOf(diy2Dir);
    if (!existsSync(serverEntry)) {
        dialog.showErrorBox(
            'diy：缺服务端产物',
            `找不到 ${serverEntry}\n开发态先在仓根跑 ./sha.sh build prod；打包态请重装。`,
        );
        app.quit();
        return;
    }
    const serverOverrides = { ...overrides, webDir: overrides.webDir ?? webDirOf(diy2Dir) };

    let mainWindow: BrowserWindow | null = null;
    let ownedChild: ChildProcess | null = null;
    let url = '';
    const childState: { exited: { code: number | null; signal: string | null } | null } = { exited: null };
    let stopping = false;

    function stopOwnedChild(): Promise<void> {
        const child = ownedChild;
        ownedChild = null;
        if (child === null || childState.exited !== null) return Promise.resolve();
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

    function ensureWindow(): void {
        if (mainWindow !== null && !mainWindow.isDestroyed()) {
            mainWindow.focus();
            return;
        }
        const win = new BrowserWindow({
            width: WINDOW_WIDTH,
            height: WINDOW_HEIGHT,
            minWidth: WINDOW_MIN_WIDTH,
            minHeight: WINDOW_MIN_HEIGHT,
            title: 'diy',
            show: false,
            webPreferences: { contextIsolation: true, nodeIntegration: false },
        });
        // 页面 <title> 不许顶掉壳设的窗口标题（本窗口属于哪个数据根由壳决定）
        win.on('page-title-updated', (event) => event.preventDefault());
        win.once('ready-to-show', () => win.show());
        win.on('closed', () => {
            if (mainWindow === win) mainWindow = null;
        });
        // 外链走系统浏览器，不在壳里开新窗口
        win.webContents.setWindowOpenHandler(({ url: target }) => {
            if (/^https?:/i.test(target)) void electronShell.openExternal(target);
            return { action: 'deny' };
        });
        if (url !== '') void win.loadURL(url);
        mainWindow = win;
    }

    app.on('second-instance', () => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win !== undefined) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });

    // 关窗即退出（用户裁：不留 Dock 常驻）；退出前收掉自己起的 server 子进程
    app.on('window-all-closed', () => {
        app.quit();
    });
    app.on('before-quit', (event) => {
        if (stopping) return;
        if (ownedChild === null || childState.exited !== null) return;
        stopping = true;
        event.preventDefault();
        void stopOwnedChild().finally(() => {
            app.quit();
        });
    });

    const existing = await probeMine(config);
    let port: number;
    if (existing !== null) {
        port = existing.port;
        log(`复用已在跑的同数据根实例 pid=${String(existing.pid)} port=${String(port)} home=${config.home}`);
    } else {
        const child = spawn(process.execPath, [serverEntry, ...serverArgvOf(serverOverrides)], {
            env: serverEnvOf(process.env),
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        ownedChild = child;
        child.once('exit', (code, signal) => {
            childState.exited = { code, signal };
            if (!stopping) log(`server 子进程退出 code=${String(code)} signal=${String(signal)}`);
        });
        child.once('error', (error) => {
            log(`server 子进程起不来：${error.message}`);
        });
        const mine = await waitForInstance({
            probe: () => probeMine(config),
            timeoutMs: READY_TIMEOUT_MS,
            pollMs: READY_POLL_MS,
            isAlive: () => childState.exited === null,
        });
        if (mine === null) {
            const why =
                childState.exited !== null
                    ? `server 子进程提前退出（code=${String(childState.exited.code)} signal=${String(childState.exited.signal)}）`
                    : `${String(READY_TIMEOUT_MS / 1000)}s 内没等到 /api/info 应答（看终端日志）`;
            dialog.showErrorBox('diy：服务没起来', why);
            await stopOwnedChild();
            app.quit();
            return;
        }
        port = mine.port;
        log(`server 已就绪 pid=${String(mine.pid)} port=${String(port)} home=${config.home}`);
    }

    url = `http://127.0.0.1:${String(port)}`;
    await app.whenReady();
    ensureWindow();
}

// Chromium 的 GPU / network 子进程在模块求值后很快按默认 userData 起 —— 必须在任何 await 之前设好
// （定完在 main 里再校验一次配置裁决结果，一般与这里一致）。
app.setPath('userData', join(earlyHomeOf(shellArgv(), prodHomeDir()), 'electron_user_data'));

void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[diy] 启动失败：${message}`);
    dialog.showErrorBox('diy：启动失败', message);
    app.exit(1);
});
