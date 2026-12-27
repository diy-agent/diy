// content-updater.ts —— 内容更新的 Electron 接线（IPC / 状态 / 检查 / 安装 → 重启 server + reload 窗口）。
//
// 和 updater.ts（壳整包更新，electron-updater）是两层：
//   · 壳更新：electron-updater 换安装包（低频）；
//   · 内容更新（本文件）：从 npm registry 拉 `@diy-agent/app-diy` 新版本 → 解到 `<home>/runtime/app-<ver>/`
//     → 切指针 → 停 server → 用新入口起 server → reload 窗口（不重启壳）。
//
// UI 入口：preload.ts 经 contextBridge 暴露 `window.diyContentUpdater`（status/check/install/onStatus）；
// IPC 通道名固定 `diy:content-updater:*`。

import { app, BrowserWindow, ipcMain } from 'electron';

import { compareVersions, registriesOf, resolveLatestContent, type ContentDist } from './content-update-core';
import { installContentVersion, restoreContentPointer, type ResolvedContent } from './content-update';

export type ContentUpdaterPhase = 'idle' | 'checking' | 'available' | 'downloading' | 'restarting' | 'error';

export interface ContentUpdaterStatus {
    phase: ContentUpdaterPhase;
    /** 当前生效的内容版本（数据根 runtime 里的 / 内嵌快照） */
    currentVersion: string;
    currentSource?: 'runtime' | 'bundled';
    latestVersion?: string;
    registry?: string;
    error?: string;
}

export interface ContentUpdaterOptions {
    home: string;
    /** 壳自带的内容快照目录（node_modules 也从这里拷） */
    bundledDir: string;
    /** 当前生效内容（壳维护的那份） */
    getContent(): ResolvedContent;
    /** 装好 / 切好指针之后：停 server → 用新内容起 → reload 窗口（壳实现） */
    apply(next: ResolvedContent): Promise<void>;
    log(message: string): void;
    env?: Record<string, string | undefined>;
}

const CHANNEL = 'diy:content-updater';

export function installContentUpdater(opts: ContentUpdaterOptions): { status(): ContentUpdaterStatus } {
    const env = opts.env ?? process.env;
    const current = (): ResolvedContent => opts.getContent();
    let status: ContentUpdaterStatus = {
        phase: 'idle',
        currentVersion: current().version,
        currentSource: current().source,
    };
    let pending: { dist: ContentDist; registry: string } | null = null;

    const emit = (next: ContentUpdaterStatus): void => {
        status = next;
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.webContents.send(`${CHANNEL}:status`, status);
        }
    };

    const base = (): Pick<ContentUpdaterStatus, 'currentVersion' | 'currentSource'> => ({
        currentVersion: current().version,
        currentSource: current().source,
    });

    const check = async (): Promise<ContentUpdaterStatus> => {
        if (status.phase === 'downloading' || status.phase === 'restarting') return status;
        emit({ ...base(), phase: 'checking' });
        try {
            const found = await resolveLatestContent({ registries: registriesOf(env) });
            if (found === null) {
                emit({ ...base(), phase: 'idle' });
                return status;
            }
            const currentVersion = current().version;
            if (compareVersions(found.dist.version, currentVersion) > 0) {
                pending = { dist: found.dist, registry: found.registry };
                emit({
                    ...base(),
                    phase: 'available',
                    latestVersion: found.dist.version,
                    registry: found.registry,
                });
            } else {
                pending = null;
                emit({ ...base(), phase: 'idle', latestVersion: found.dist.version, registry: found.registry });
            }
        } catch (error) {
            emit({ ...base(), phase: 'error', error: error instanceof Error ? error.message : String(error) });
        }
        return status;
    };

    const install = async (): Promise<ContentUpdaterStatus> => {
        if (status.phase !== 'available' || pending === null) {
            throw new Error(`现在没有可安装的内容更新（phase=${status.phase}）`);
        }
        const { dist, registry } = pending;
        pending = null;
        const before = current();
        emit({ ...base(), phase: 'downloading', latestVersion: dist.version, registry });
        try {
            const installed = await installContentVersion({
                home: opts.home,
                version: dist.version,
                tarballUrl: dist.tarball,
                // fail closed：integrity 必传（ContentDist.integrity 是必填字段）
                integrity: dist.integrity,
                bundledContentDir: opts.bundledDir,
            });
            emit({ ...base(), phase: 'restarting', latestVersion: dist.version, registry });
            opts.log(`内容更新：${before.version} → ${installed.version}，重启 server 并刷新窗口`);
            await opts.apply(installed);
            emit({
                phase: 'idle',
                currentVersion: installed.version,
                currentSource: installed.source,
                latestVersion: dist.version,
                registry,
            });
        } catch (error) {
            // 指针已切但新内容起不来 → 把指针拨回旧版本（下次启动用回得去的那个）。
            // apply() 已经内部回滚并尝试重启旧内容；这里再拨一次是幂等的兜底（install 失败时指针未切）。
            await restoreContentPointer(opts.home, before).catch(() => undefined);
            const message = error instanceof Error ? error.message : String(error);
            emit({
                ...base(),
                phase: 'error',
                latestVersion: dist.version,
                registry,
                error: message,
            });
            // UI 用 status.error 展示可读中文；这里抛同一句（IPC 调用方也拿得到）
            throw new Error(message);
        }
        return status;
    };

    ipcMain.handle(`${CHANNEL}:status`, () => status);
    ipcMain.handle(`${CHANNEL}:check`, () => check());
    ipcMain.handle(`${CHANNEL}:install`, () => install());

    if (app.isPackaged) {
        // 启动后延迟查一次（不和窗口首屏抢资源）；之后由 UI 手动触发
        const timer = setTimeout(() => {
            void check();
        }, 30_000);
        timer.unref?.();
    }

    return { status: () => status };
}
