// pkgs.ts/app/diy/src/preload.ts —— 页面可见的宿主 API（contextBridge，只暴露自动更新）。
//
// 页面（http://127.0.0.1:<port> 的 diy Web UI）经 `window.diyUpdater` 触发检查 / 下载 / 安装：
//   · status()            当前更新状态（UpdaterStatus，见 updater-core.ts）
//   · check()             主动检查（有更新 → phase='available'）
//   · download()          下载更新（下载完 → phase='downloaded'）
//   · install()           安装并重启（等轮末空闲 → quitAndInstall；phase 先变 'waiting-for-turn'）
//   · onStatus(cb)        订阅状态推送，返回退订函数
//
// 注意：非 Electron 环境（浏览器直开 `diy web`）没有 window.diyUpdater —— 页面侧要先判存在。

import { contextBridge, ipcRenderer } from 'electron';

const CHANNEL = 'diy:updater';
const CONTENT_CHANNEL = 'diy:content-updater';

const api = {
    status: (): Promise<unknown> => ipcRenderer.invoke(`${CHANNEL}:status`),
    check: (): Promise<unknown> => ipcRenderer.invoke(`${CHANNEL}:check`),
    download: (): Promise<unknown> => ipcRenderer.invoke(`${CHANNEL}:download`),
    install: (): Promise<unknown> => ipcRenderer.invoke(`${CHANNEL}:install`),
    onStatus: (callback: (status: unknown) => void): (() => void) => {
        const listener = (_event: Electron.IpcRendererEvent, status: unknown): void => {
            callback(status);
        };
        ipcRenderer.on(`${CHANNEL}:status`, listener);
        return () => {
            ipcRenderer.removeListener(`${CHANNEL}:status`, listener);
        };
    },
};

contextBridge.exposeInMainWorld('diyUpdater', api);

// 内容更新（apps/diy 的 server+web+cli）：从 npm 拉新版本，装好后重启 server + reload 窗口（不重启壳）
const contentApi = {
    status: (): Promise<unknown> => ipcRenderer.invoke(`${CONTENT_CHANNEL}:status`),
    check: (): Promise<unknown> => ipcRenderer.invoke(`${CONTENT_CHANNEL}:check`),
    install: (): Promise<unknown> => ipcRenderer.invoke(`${CONTENT_CHANNEL}:install`),
    onStatus: (callback: (status: unknown) => void): (() => void) => {
        const listener = (_event: Electron.IpcRendererEvent, status: unknown): void => {
            callback(status);
        };
        ipcRenderer.on(`${CONTENT_CHANNEL}:status`, listener);
        return () => {
            ipcRenderer.removeListener(`${CONTENT_CHANNEL}:status`, listener);
        };
    },
};

contextBridge.exposeInMainWorld('diyContentUpdater', contentApi);

// 启动失败恢复窗（u59）：只给恢复窗口用（主界面里存在也无害）
const RECOVERY_CHANNEL = 'diy:recovery';
const recoveryApi = {
    info: (): Promise<unknown> => ipcRenderer.invoke(`${RECOVERY_CHANNEL}:info`),
    action: (name: string): Promise<unknown> => ipcRenderer.invoke(`${RECOVERY_CHANNEL}:action`, name),
};

contextBridge.exposeInMainWorld('diyRecovery', recoveryApi);
