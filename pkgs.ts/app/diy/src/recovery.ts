// recovery.ts —— 启动失败恢复窗（u59，Electron 主进程侧）。
//
// 以前 app-shell 的 catch 是 `dialog.showErrorBox` + exit(1)：只报错没有动作。
// 现在壳调用 onStartupError → 这里开一扇恢复窗，给可点的动作（重试 / 结束占用进程 /
// 换端口重试 / 打开数据根 / 打开日志 / 复制诊断 / 退出），关窗 = 退出。

import { BrowserWindow, clipboard, ipcMain, shell as electronShell, type IpcMainInvokeEvent } from 'electron';

import { hardenWebContents, retainWindow, showWhenReady, windowDefaultsFor } from '@diy-agent/app-shell';

import { recoveryPageHtml } from './recovery-page-html';

const CHANNEL = 'diy:recovery';

export interface RecoveryWindowOptions {
    title: string;
    message: string;
    home: string;
    logDir: string;
    preload: string;
    /** 用户点「换端口重试」时调（调用方把 overrides.port 设成 0） */
    onSwitchPort?: () => void;
    /** 用户点「结束占用进程」时调：返回可读结果文本 */
    killBusy?: () => Promise<string>;
}

/** 开恢复窗并等到用户做决定：'retry' 重跑启动；'quit' 退出。 */
export function showRecoveryWindow(opts: RecoveryWindowOptions): Promise<'retry' | 'quit'> {
    return new Promise((resolve) => {
        const defaults = windowDefaultsFor('diy', {
            title: opts.title,
            width: 760,
            height: 640,
            minWidth: 640,
            minHeight: 560,
        });
        const win = new BrowserWindow({
            ...defaults,
            title: defaults.title,
            show: false,
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                webSecurity: true,
                preload: opts.preload,
            },
        });
        retainWindow(win);
        showWhenReady(win);
        // 恢复页是 data: URL，不需要任何导航 / 弹窗（一律拦）
        hardenWebContents(win);

        let settled = false;
        const finish = (decision: 'retry' | 'quit'): void => {
            if (settled) return;
            settled = true;
            for (const channel of handlers.splice(0)) ipcMain.removeHandler(channel);
            if (!win.isDestroyed()) win.destroy();
            resolve(decision);
        };

        const handlers: string[] = [];
        const handle = (
            channel: string,
            listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
        ): void => {
            const full = `${CHANNEL}:${channel}`;
            ipcMain.handle(full, listener);
            handlers.push(full);
        };

        handle('info', () => ({
            title: opts.title,
            message: opts.message,
            home: opts.home,
            logDir: opts.logDir,
        }));
        handle('action', async (_event, req) => {
            const action = typeof req === 'string' ? req : '';
            try {
                if (action === 'retry') {
                    finish('retry');
                    return { ok: true, text: '正在重试启动…' };
                }
                if (action === 'quit') {
                    finish('quit');
                    return { ok: true, text: '正在退出…' };
                }
                if (action === 'port') {
                    opts.onSwitchPort?.();
                    finish('retry');
                    return { ok: true, text: '改用其他端口重试…' };
                }
                if (action === 'kill') {
                    const text = opts.killBusy === undefined ? '没有可处理的旧实例' : await opts.killBusy();
                    return { ok: true, text };
                }
                if (action === 'open-home') {
                    const error = await electronShell.openPath(opts.home);
                    return { ok: error === '', text: error === '' ? `已打开 ${opts.home}` : `打不开：${error}` };
                }
                if (action === 'open-log') {
                    const error = await electronShell.openPath(opts.logDir);
                    return { ok: error === '', text: error === '' ? `已打开 ${opts.logDir}` : `打不开：${error}` };
                }
                if (action === 'copy') {
                    clipboard.writeText(
                        [`diy 启动失败：${opts.message}`, `数据根：${opts.home}`, `日志目录：${opts.logDir}`].join('\n'),
                    );
                    return { ok: true, text: '诊断信息已复制到剪贴板' };
                }
                return { ok: false, text: `不认识的动作：${action}` };
            } catch (error) {
                return { ok: false, text: `失败：${error instanceof Error ? error.message : String(error)}` };
            }
        });

        win.on('closed', () => {
            finish('quit');
        });

        void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(recoveryPageHtml())}`);
    });
}
