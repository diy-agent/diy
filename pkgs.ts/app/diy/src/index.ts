// pkgs.ts/app/diy/src/index.ts —— Electron 主进程入口（薄壳；包名 @diy-agent/diy）。
//
// 通用壳装配（userData 顺序 / 单实例锁 / 窗口默认 / 退出收尾）在 @diy-agent/app-shell；
// 这里只放 diy2 专属的 adapter：配置裁决 / 迁移门 / 拉起或复用 diy2 server 子进程。

import { app, dialog } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { earlyHomeOf, launchAppShell, setAppUserDataEarly, waitForInstance } from '@diy-agent/app-shell';
import {
    autoMigrateHome,
    parseEntryOptions,
    probeMine,
    prodHomeDir,
    resolveConfig,
    serverOptions,
    toOverrides,
    type ConfigOverrides,
} from '@diy-agent/diy2-runtime';

import { diy2DirOf, serverArgvOf, serverEntryOf, serverEnvOf, SHELL_USAGE, webDirOf } from './shell';
import { installUpdater } from './updater';

const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 120;
const STOP_BUDGET_MS = 2_500;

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

type ResolvedConfig = Awaited<ReturnType<typeof resolveConfig>>;

let config: ResolvedConfig | null = null;
let overrides: ConfigOverrides = {};
/** 当前 server 端口（复用到的或起来后的）：自动更新等轮末看 `/api/idle` 用 */
let activePort: number | null = null;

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
// 与 diy2 的数据根 ../electron_user_data 分开（Cookies/profile 落数据根下）。
setAppUserDataEarly(join(earlyHomeOf(shellArgv(), prodHomeDir()), 'electron_user_data'));

void launchAppShell({
    name: 'diy',
    home: earlyHomeOf(shellArgv(), prodHomeDir()),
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

        // 数据根 / 端口 / 端口记录：走 diy2 自己的配置裁决（与 `diy web` 同一份真源）
        config = await resolveConfig({ moduleDir: import.meta.dirname, mode: 'production', overrides });

        // 数据根改名迁移（diy2 `~/.diy2` → diy `~/.diy`，2026-12-23）：与 `diy web` 同一份自动侦测。
        // 被挡（旧家还有活实例 / 两边都有 diy2.db）→ **不开窗**：硬拿 ~/.diy 起会在那建空库撞端口
        // （2026-12-24 实测）。弹清楚原因，让人先 `diy migrate-home`。
        const migrated = await autoMigrateHome({ home: home });
        for (const note of migrated.notes) log(note);
        if (migrated.kind === 'blocked') {
            dialog.showErrorBox('diy：数据根要先处理', migrated.notes.join('\n'));
            return 'cancel';
        }

        // 自动更新（electron-updater）：IPC / 定时检查 / 等轮末空闲置。
        // 开发态（app.isPackaged=false）phase 恒为 unsupported，不检查。
        installUpdater({ getPort: () => activePort, log });
    },

    server: {
        probe: async () => {
            if (config === null) return null;
            const mine = await probeMine(config);
            if (mine === null) return null;
            activePort = mine.port;
            return { url: `http://127.0.0.1:${String(mine.port)}`, port: mine.port };
        },

        async start({ win: _win }) {
            if (config === null) throw new Error('配置尚未裁决');
            const diy2Dir = resolveDiy2Dir();
            const serverEntry = serverEntryOf(diy2Dir);
            if (!existsSync(serverEntry)) {
                throw new Error(
                    `缺服务端产物：找不到 ${serverEntry}\n开发态先在仓根跑 ./sha.sh build prod；打包态请重装。`,
                );
            }
            const serverOverrides = { ...overrides, webDir: overrides.webDir ?? webDirOf(diy2Dir) };

            const child = spawn(process.execPath, [serverEntry, ...serverArgvOf(serverOverrides)], {
                env: serverEnvOf(process.env),
                stdio: ['ignore', 'inherit', 'inherit'],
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
                const why =
                    childState.exited !== null
                        ? `server 子进程提前退出（code=${String(childState.exited.code)} signal=${String(childState.exited.signal)}）`
                        : `${String(READY_TIMEOUT_MS / 1000)}s 内没等到 /api/info 应答（看终端日志）`;
                childState.stopping = true;
                await stopChild(child, childState);
                throw new Error(why);
            }
            log(`server 已就绪 pid=${String(mine.pid)} port=${String(mine.port)} home=${config.home}`);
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
        },
    },
});
