// pkgs.ts/app/diy/src/updater.ts —— 自动更新的 Electron 接线（electron-updater + IPC）。
//
// 发布源 = GitHub Releases（electron-builder.yml 的 publish 段；public 仓免 token）。
// 纯状态机 / 空闲判据在 updater-core.ts（单测直跑）。
//
// 时序（「不打断当前轮」的判据）：
//   启动 30s 后检查一次（之后每 24h）→ 有新版本只提示（autoDownload=false）
//   → 用户点「下载」→ 下载完 status=downloaded
//   → 用户点「更新并重启」→ 轮询 server 的 `/api/idle`（running=0 && queued=0 才算空闲）
//   → idle → `autoUpdater.quitAndInstall()` → app-shell 的 before-quit 先优雅停 server 子进程（SIGTERM→SIGKILL）
//   → 退出 → 安装器替换 → 重启新版。
//
// UI 入口：preload.ts 经 contextBridge 暴露 `window.diyUpdater`（status/check/download/install/onStatus）；
// IPC 通道名固定 `diy:updater:*`。

import { app, BrowserWindow, ipcMain } from 'electron';
import { autoUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';

import {
    applyUpdaterEvent,
    dueForCheck,
    FIRST_CHECK_DELAY_MS,
    CHECK_INTERVAL_MS,
    IDLE_POLL_MS,
    isIdleActivity,
    type UpdaterEvent,
    type UpdaterStatus,
} from './updater-core';

export interface UpdaterOptions {
    /** 当前 server 端口（`/api/idle` 用）；还没有 server / 复用不到 → null */
    getPort(): number | null;
    log(message: string): void;
}

const CHANNEL = 'diy:updater';
/** 连续多少次连不上 /api/idle 就当 server 已经不在（没有轮可等） */
const IDLE_MAX_FAILURES = 3;

function sleep(ms: number): Promise<void> {
    return new Promise((done) => {
        setTimeout(done, ms);
    });
}

export interface UpdaterHandle {
    status(): UpdaterStatus;
}

export function installUpdater(opts: UpdaterOptions): UpdaterHandle {
    let status: UpdaterStatus = {
        phase: app.isPackaged ? 'idle' : 'unsupported',
        currentVersion: app.getVersion(),
    };
    let lastCheckedAt: number | undefined;
    let installRequested = false;

    const emit = (event: UpdaterEvent): void => {
        status = applyUpdaterEvent(status, event);
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.webContents.send(`${CHANNEL}:status`, status);
        }
    };

    const check = async (): Promise<UpdaterStatus> => {
        if (!app.isPackaged) return status;
        if (status.phase === 'downloading' || status.phase === 'downloaded' || status.phase === 'waiting-for-turn' || status.phase === 'installing') {
            return status;
        }
        lastCheckedAt = Date.now();
        emit({ type: 'check-start' });
        try {
            await autoUpdater.checkForUpdates();
        } catch (error) {
            // electron-updater 一般把错误走 'error' 事件发出；这里兜住 promise 拒绝（避免 unhandled rejection）
            emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        return status;
    };

    const download = async (): Promise<UpdaterStatus> => {
        if (status.phase !== 'available') {
            throw new Error(`现在没有可下载的更新（phase=${status.phase}）`);
        }
        emit({ type: 'download-start' });
        try {
            await autoUpdater.downloadUpdate();
        } catch (error) {
            emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
            throw error;
        }
        return status;
    };

    /** 等 server 空闲（没有轮在跑 / 没有排队投递）；连不上或老 server 没有 /api/idle → 视为空闲 */
    const waitUntilIdle = async (): Promise<void> => {
        let failures = 0;
        for (;;) {
            const port = opts.getPort();
            if (port === null) {
                await sleep(IDLE_POLL_MS);
                continue;
            }
            try {
                const res = await fetch(`http://127.0.0.1:${String(port)}/api/idle`, {
                    signal: AbortSignal.timeout(2000),
                });
                if (!res.ok) return; // 老 server 不认这个端点：看不到轮状态，不阻塞更新
                const body: unknown = await res.json();
                if (isIdleActivity(body)) return;
                failures = 0;
            } catch {
                failures += 1;
                if (failures >= IDLE_MAX_FAILURES) return;
            }
            await sleep(IDLE_POLL_MS);
        }
    };

    const install = async (): Promise<UpdaterStatus> => {
        if (status.phase !== 'downloaded' && status.phase !== 'waiting-for-turn') {
            throw new Error(`更新还没下载好（phase=${status.phase}）`);
        }
        if (installRequested) return status;
        installRequested = true;
        if (status.phase !== 'waiting-for-turn') emit({ type: 'wait-for-turn' });
        try {
            await waitUntilIdle();
            emit({ type: 'install-start' });
            autoUpdater.quitAndInstall();
        } catch (error) {
            installRequested = false;
            emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
            throw error;
        }
        return status;
    };

    ipcMain.handle(`${CHANNEL}:status`, () => status);
    ipcMain.handle(`${CHANNEL}:check`, () => check());
    ipcMain.handle(`${CHANNEL}:download`, () => download());
    ipcMain.handle(`${CHANNEL}:install`, () => install());

    if (app.isPackaged) {
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = false;
        autoUpdater.logger = {
            info: (message?: unknown) => opts.log(`updater: ${String(message)}`),
            warn: (message?: unknown) => opts.log(`updater warn: ${String(message)}`),
            error: (message?: unknown) => opts.log(`updater error: ${String(message)}`),
            debug: () => undefined,
        };
        autoUpdater.on('checking-for-update', () => emit({ type: 'check-start' }));
        autoUpdater.on('update-not-available', (_info: UpdateInfo) => emit({ type: 'not-available' }));
        autoUpdater.on('update-available', (info: UpdateInfo) => emit({ type: 'available', version: info.version }));
        autoUpdater.on('download-progress', (progress: ProgressInfo) =>
            emit({ type: 'download-progress', percent: progress.percent }),
        );
        autoUpdater.on('update-downloaded', () => emit({ type: 'downloaded' }));
        autoUpdater.on('error', (error: Error) => emit({ type: 'error', message: error.message }));

        const tick = (): void => {
            if (dueForCheck(lastCheckedAt, Date.now())) void check();
        };
        setTimeout(tick, FIRST_CHECK_DELAY_MS);
        setInterval(tick, CHECK_INTERVAL_MS);
    }

    return {
        status: () => status,
    };
}
