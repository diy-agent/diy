// index.ts —— @diy-agent/app-shell：Electron 薄壳的主进程装配层。
//
// 只做与业务无关的通用件（详见 docs/plans/2026-12-26-app-shell.md）：
//   · userData / sessionData 必须在 whenReady / singleInstanceLock 之前设（setAppUserDataEarly）
//   · 按数据根的单实例锁 + 第二实例激活已有窗口
//   · 窗口安全默认（外链走系统浏览器 / page-title-updated 防覆盖 / ready-to-show 再 show + did-finish-load 兜底）
//   · 窗口强引用（retainWindow：不持有 JS 引用会被 GC → 窗口无声消失）
//   · CDP：只有 cdpPortEnv 对应的 env 设了才开；空串/0 → 端口 0 并从 DevToolsActivePort 回填
//   · 窗口先于 server：createWindow → probe? → start({ win, home, argv })
//   · 钩子：onBeforeLoad（loadURL 前）/ onReady（loadURL 后）
//   · 退出收尾：只 stop 自己 start 的（复用外部实例不杀）；stayAliveOnClose 语义显式化
//
// 业务（server 怎么起、迁移、preload、宿主）留在各 app 的 adapter / 钩子里。

import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { os } from '@diy-agent/os';
import { app, BrowserWindow, dialog, session as electronSession, shell as electronShell, type WebPreferences } from 'electron';

import {
    cdpConfigFromEnv,
    navigationDecision,
    originOfUrl,
    runWithStartupRecovery,
    waitForDevToolsPort,
    waitForInstance,
    windowDefaultsFor,
    type StartupErrorInfo,
    type StartupErrorDecision,
    type WindowDefaults,
} from './shell.js';
import { retainWindow, showWhenReady } from './window.js';

// 显式 .js 后缀：发行产物 dist/index.js 供 Node ESM 直接 import（bundler 会解析 .js → .ts）；
// 源码写 `./shell` 会被 tsc 原样 emit 成 `./shell` → `ERR_MODULE_NOT_FOUND`（第二 consumer 实测踩到）。
export * from './shell.js';
// 副屏落位（选屏 / 几何 / 能力）与窗口寿命 / 显示（强引用 / 兜底 show）
export * from './placement.js';
export * from './window.js';

const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;
const STOP_BUDGET_MS = 2_500;

export interface ServerHandle {
    /** 加载到窗口的地址（UI 与 RPC 同源） */
    url: string;
    port?: number;
    /** 自己起的进程是否还活着（给了 probe 时用于提前放弃等待） */
    isAlive?(): boolean;
    /** 收尾；app-shell 只在「自己 start 的」路径上调用，带 STOP_BUDGET_MS 预算 */
    stop?(): Promise<void> | void;
}

export interface ServerStartInfo {
    win: BrowserWindow;
    home: string;
    argv: string[];
}

export interface AppShellOptions<S extends ServerHandle = ServerHandle> {
    name: string;
    appUserModelId?: string;
    /** 已解析的数据根（--home / env 的裁决留在 app） */
    home: string;
    /** 服务适配器（必须）：start 在窗口建好之后调（拿到 win） */
    server: {
        start(info: ServerStartInfo): Promise<S>;
        /** 复用已有实例时的探活。**可省**：给了 = 先探，命中则不 start；缺省 = 总 start */
        probe?(): Promise<{ url: string; port?: number } | null>;
    };
    window?: Partial<WindowDefaults>;
    /**
     * 缺省窗口的 webPreferences 追加项（默认已是 contextIsolation:true / nodeIntegration:false / webSecurity:true）。
     * 典型用法：传 `preload` 把宿主 API 经 contextBridge 暴露给页面（如自动更新的 diyUpdater）。
     */
    webPreferences?: WebPreferences;
    /** 自定义窗口创建（要设 webPreferences / 嵌 WebContentsView 时）；缺省用 app-shell 的默认窗口 */
    createWindow?: (parts: { options: WindowDefaults; home: string }) => BrowserWindow;
    /** 窗口加载地址；缺省 server.url */
    loadUrl?: (info: { server: S; home: string }) => string;
    /** start 之前的 app 侧前置（配置裁决 / 数据根自动迁移）；返回 'cancel' = 已自行退出 */
    preReady?: (info: { home: string; argv: string[] }) => Promise<void | 'cancel'>;
    /**
     * 启动失败时的恢复入口（u59）：返回 'retry' = 清理后重跑 preReady → 启动；'quit' = 退出。
     * 不给 = 旧行为（showErrorBox + exit 1）。
     */
    onStartupError?: (info: StartupErrorInfo) => Promise<StartupErrorDecision> | StartupErrorDecision;
    /** loadURL **之前**（窗口与 server 就绪后）：主机注入 / 证书监听 / 站点桥接线 */
    onBeforeLoad?: (info: { win: BrowserWindow; server: S; home: string; cdpPort?: number }) => void | Promise<void>;
    /** loadURL **之后**的就绪回调（可省） */
    onReady?: (info: { win: BrowserWindow; server: S; home: string; cdpPort?: number }) => void | Promise<void>;
    /**
     * 缺省 false：关最后一个窗口即退出（含 macOS）。
     * true：macOS 关窗后进程与 server 保持存活，activate 时用同一 server 重建窗口
     *（重走 createWindow + onBeforeLoad + loadURL + onReady；consumer 钩子须幂等）。
     */
    stayAliveOnClose?: boolean;
    /**
     * CDP 开关：给 env 名（如 APP_CDP_PORT）。**只有对应 env 设了才开**；env 未设 → 不开、cdpPort 为 undefined。
     * env 设为空串 / 0 → 端口 0（Chromium 挑）并从 `<userData>/DevToolsActivePort` 回填。
     */
    cdpPortEnv?: string;
    /** 第二实例到达时回调（缺省：恢复并聚焦第一个窗口） */
    onSecondInstance?: (win: BrowserWindow | null) => void;
}

/**
 * 必须在模块顶层（任何 await 之前）同步调用；**显式同时设 `userData` 与 `sessionData`**
 *（Electron 缺省 sessionData = userData，但明确两处都设，保证 Cookies/profile 落在数据根下）。
 * 参数就是 userData 目录：第二 consumer 传自己的 home；diy 传 `join(home, 'electron_user_data')`。
 */
export function setAppUserDataEarly(userDataDir: string): void {
    const dir = resolve(userDataDir);
    mkdirSync(dir, { recursive: true });
    app.setPath('userData', dir);
    app.setPath('sessionData', dir);
}

function log(name: string, message: string): void {
    console.log(`[${name}] ${message}`);
}

/**
 * 窗口导航 / 弹窗护栏（导出给自建窗口的 consumer，如 diy 的恢复窗）：
 *   · `window.open` → 一律不开新 Electron 窗，http(s) 外链交系统浏览器；
 *   · `will-navigate` → 只允许同源（`allowedOriginOf()`），其余拦（http(s) 外链交系统浏览器）。
 *
 * 为什么要这层：页面里的链接 / 脚本能把窗口整页导航到外站，把 preload 暴露的宿主 API 带过去。
 */
export function hardenWebContents(
    win: Pick<BrowserWindow, 'webContents'>,
    allowedOriginOf: () => string | null = () => null,
): void {
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url)) void electronShell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (details) => {
        const decision = navigationDecision(details.url, allowedOriginOf());
        if (decision.allow) return;
        details.preventDefault();
        if (decision.external) void electronShell.openExternal(details.url);
    });
}

/**
 * 权限请求全拒（摄像头 / 麦克风 / 地理位置 / 通知 / 剪贴板……）：
 * 本机页面只是 diy 自己的 UI，不需要任何浏览器权限；模型给的东西也不该能要到权限。
 */
function denyAllPermissions(): void {
    const ses = electronSession.defaultSession;
    ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
}

async function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            promise,
            new Promise<void>((done) => {
                timer = setTimeout(done, ms);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/**
 * 一站式：设 userData → 锁 → preReady → whenReady → 建窗 → probe?→start → beforeLoad → loadURL → onReady。
 * 退出时收尾（只 stop 自己 start 的）。
 */
export async function launchAppShell<S extends ServerHandle = ServerHandle>(opts: AppShellOptions<S>): Promise<void> {
    const argv = process.argv;
    let owned: S | null = null;
    let stopping = false;
    let attemptWindows: BrowserWindow[] = [];
    let cancelled = false;

    const stopOwned = async (): Promise<void> => {
        const handle = owned;
        owned = null;
        if (handle?.stop === undefined) return;
        try {
            await withTimeout(Promise.resolve(handle.stop()), STOP_BUDGET_MS);
        } catch (error) {
            log(opts.name, `stop 失败：${error instanceof Error ? error.message : String(error)}`);
        }
    };

    const cleanupAttempt = async (): Promise<void> => {
        await stopOwned();
        for (const win of attemptWindows.splice(0)) {
            try {
                if (!win.isDestroyed()) win.destroy();
            } catch {
                /* 已销毁 */
            }
        }
    };

    try {
        if (opts.appUserModelId !== undefined && opts.appUserModelId !== '') {
            app.setAppUserModelId(opts.appUserModelId);
        }

        if (!app.requestSingleInstanceLock()) {
            log(opts.name, '已有同数据根的窗口在跑 → 退出');
            app.quit();
            return;
        }

        app.on('second-instance', () => {
            const win = BrowserWindow.getAllWindows()[0] ?? null;
            if (opts.onSecondInstance !== undefined) {
                opts.onSecondInstance(win);
                return;
            }
            if (win !== null) {
                if (win.isMinimized()) win.restore();
                win.focus();
            }
        });

        const result = await runWithStartupRecovery({
            run: async () => {
                attemptWindows = [];
                if (opts.preReady !== undefined) {
                    const outcome = await opts.preReady({ home: opts.home, argv });
                    if (outcome === 'cancel') {
                        cancelled = true;
                        app.quit();
                        return;
                    }
                }

                // CDP switch 必须在 app ready 前 append
                const cdp = cdpConfigFromEnv(process.env, opts.cdpPortEnv);
                if (cdp.enabled) app.commandLine.appendSwitch('remote-debugging-port', cdp.flagPort);

                await app.whenReady();
                // 权限请求全拒（必须在 whenReady 之后、任何窗口加载之前装上）
                denyAllPermissions();

                let cdpPort: number | undefined;
                if (cdp.enabled) {
                    cdpPort = cdp.explicitPort ?? (await waitForDevToolsPort(app.getPath('userData'))) ?? undefined;
                }

                const defaults = windowDefaultsFor(opts.name, opts.window);

                /** 每个窗口被允许导航到的 origin（openWindow 加载 server 时写入；null = 还没定） */
                const allowedOrigins = new WeakMap<BrowserWindow, string | null>();

                const wireWindow = (win: BrowserWindow): void => {
                    retainWindow(win);
                    win.on('page-title-updated', (event) => event.preventDefault());
                    showWhenReady(win);
                    hardenWebContents(win, () => allowedOrigins.get(win) ?? null);
                };

                const makeWindow = (): BrowserWindow => {
                    const win = opts.createWindow
                        ? opts.createWindow({ options: defaults, home: opts.home })
                        : new BrowserWindow({
                              ...defaults,
                              title: defaults.title,
                              show: false,
                              webPreferences: {
                                  contextIsolation: true,
                                  nodeIntegration: false,
                                  // 显式写死：默认虽为 true，写出来防将来误关（同源页面加载 / 外链拦截都靠它）
                                  webSecurity: true,
                                  ...opts.webPreferences,
                              },
                          });
                    attemptWindows.push(win);
                    wireWindow(win);
                    return win;
                };

                const openWindow = async (win: BrowserWindow, server: S): Promise<void> => {
                    if (opts.onBeforeLoad !== undefined) {
                        await opts.onBeforeLoad({ win, server, home: opts.home, cdpPort });
                    }
                    const target = opts.loadUrl !== undefined ? opts.loadUrl({ server, home: opts.home }) : server.url;
                    // 只允许窗口导航到它自己加载的 server origin（其余走 will-navigate 拦）
                    allowedOrigins.set(win, originOfUrl(target));
                    await win.loadURL(target);
                    if (opts.onReady !== undefined) {
                        await opts.onReady({ win, server, home: opts.home, cdpPort });
                    }
                };

                // 窗口先于 server（第二 consumer 的宿主 / ctx 需要 win）
                const firstWin = makeWindow();

                if (opts.server.probe !== undefined) {
                    let existing: { url: string; port?: number } | null = null;
                    try {
                        existing = await opts.server.probe();
                    } catch {
                        existing = null; // 探活本身出错 → 当作没有现有实例，继续 start
                    }
                    if (existing !== null) {
                        loggingReuse();
                        const reused: ServerHandle = { url: existing.url, port: existing.port };
                        await openWindow(firstWin, reused as S);
                        installLifecycle(reused as S, makeWindow, openWindow);
                        return;
                    }
                }

                const started = await opts.server.start({ win: firstWin, home: opts.home, argv });
                owned = started;

                if (opts.server.probe !== undefined) {
                    const probe = opts.server.probe;
                    const ready = await waitForInstance({
                        probe: async () => {
                            try {
                                return await probe();
                            } catch {
                                return null;
                            }
                        },
                        timeoutMs: READY_TIMEOUT_MS,
                        pollMs: READY_POLL_MS,
                        isAlive: started.isAlive,
                    });
                    if (ready === null) {
                        const why =
                            started.isAlive !== undefined && !started.isAlive()
                                ? 'server 进程提前退出'
                                : `${String(READY_TIMEOUT_MS / 1000)}s 内没等到服务应答`;
                        throw new Error(why);
                    }
                }

                await openWindow(firstWin, started);
                installLifecycle(started, makeWindow, openWindow);
            },
            cleanup: cleanupAttempt,
            ...(opts.onStartupError === undefined ? {} : { onError: opts.onStartupError }),
        });

        if (cancelled) return;
        if (!result.ok) {
            const message = result.error?.message ?? '启动失败';
            console.error(`[${opts.name}] 启动失败：${message}`);
            if (opts.onStartupError === undefined && app.isReady()) {
                dialog.showErrorBox(`${opts.name}：启动失败`, message);
            }
            app.exit(1);
        }

        function loggingReuse(): void {
            log(opts.name, '复用已在跑的同数据根实例');
        }

        function installLifecycle(
            server: S,
            makeWindow: () => BrowserWindow,
            openWindow: (win: BrowserWindow, server: S) => Promise<void>,
        ): void {
            app.on('window-all-closed', () => {
                // macOS Dock 语义（关窗后进程常驻）看能力位，不读平台名
                if (opts.stayAliveOnClose === true && os.caps.keepRunningOnWindowClose) return;
                app.quit();
            });
            app.on('activate', () => {
                if (opts.stayAliveOnClose !== true || !os.caps.keepRunningOnWindowClose) return;
                if (BrowserWindow.getAllWindows().length > 0) return;
                if (server === undefined || server === null) return;
                void (async () => {
                    const win = makeWindow();
                    await openWindow(win, server);
                })().catch((error: unknown) => {
                    log(opts.name, `activate 重建窗口失败：${error instanceof Error ? error.message : String(error)}`);
                });
            });
            app.on('before-quit', (event) => {
                if (stopping) return;
                if (owned === null) return;
                stopping = true;
                event.preventDefault();
                void stopOwned().finally(() => {
                    app.quit();
                });
            });
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[${opts.name}] 启动失败：${message}`);
        await cleanupAttempt();
        if (app.isReady()) dialog.showErrorBox(`${opts.name}：启动失败`, message);
        app.exit(1);
    }
}
