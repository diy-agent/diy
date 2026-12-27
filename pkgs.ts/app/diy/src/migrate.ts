// pkgs.ts/app/diy/src/migrate.ts —— 启动前的数据根迁移页（Electron 主进程侧）。
//
// 为什么是「打开一页」而不是弹框退出：旧实例 / 备份旧数据 / 腾空目录 / 搬数据都是迁移的**步骤**，
// 用户要在页面上看见每一步做什么、点一下开始，而不是收到一句「数据根要先处理」然后被关掉。
//
// 流程：
//   1. `planHomeMigration`（只读）判出 kind / 备份落点 / 还在跑的旧实例 pid / 提示；
//   2. 需要迁移（ready / cleanup / conflict）→ 开一个独立窗口加载静态迁移页（preload 暴露 window.diyMigrate）；
//   3. 用户点「开始迁移」→ 停旧实例（整棵进程树）→ 旧 ~/.diy 改名 ~/.diy1.backup（不拷贝）→
//      旧 ~/.diy2 搬进 ~/.diy（diy2.db → diy.db）→ 页面提示完成 → 应用重启（新进程直接进主界面）；
//   4. 用户关窗没迁 → 返回 'cancel'（应用退出，不动任何数据）。
//
// conflict（旧 ~/.diy2 和 ~/.diy 都有现行 diy.db）：页面上给两个选择 ——
//   · 用旧数据：把现行 ~/.diy 改名备份后，按正常迁移搬过去；
//   · 用现有 diy：把 ~/.diy2 整份改名 ~/.diy2.backup，继续用现有 ~/.diy。

import { BrowserWindow, app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { HomeMigrationPlan } from '@diy-agent/diy-runtime';
import { isPidAlive, migrateHome, planHomeMigration, retireLegacyHome, stopPidTree } from '@diy-agent/diy-runtime';
import { retainWindow, showWhenReady, windowDefaultsFor } from '@diy-agent/app-shell';

import { migratePageHtml } from './migrate-page-html';

const CHANNEL = 'diy:migrate';

export interface MigrateProgress {
    step: 'stop' | 'backup' | 'move' | 'done';
    state: 'running' | 'done' | 'skip';
    detail?: string;
}

export interface MigrateRunResult {
    ok: boolean;
    error?: string;
    backup?: string | null;
}

export interface MigrationGateOptions {
    home: string;
    preload: string;
    log(message: string): void;
}

/**
 * 启动前的迁移门（在 preReady 里调，app 已 ready 时才能开窗）：
 *   · 不需要迁移 → 立即返回 'proceed'（继续起主界面）；
 *   · 需要迁移 → 开迁移页等用户操作；用户关窗 → 'cancel'；迁移完成后应用会重启（本进程退出）。
 */
export async function runMigrationGate(opts: MigrationGateOptions): Promise<'proceed' | 'cancel'> {
    const plan = await planHomeMigration({ home: opts.home });
    if (plan.kind === 'none') return 'proceed';
    for (const note of plan.notes) opts.log(`迁移：${note}`);
    return showMigrationWindow(plan, opts);
}

function sendProgress(win: BrowserWindow, progress: MigrateProgress): void {
    if (!win.isDestroyed()) win.webContents.send(`${CHANNEL}:progress`, progress);
}

async function executeMigration(
    plan: HomeMigrationPlan,
    choice: 'legacy' | 'target',
    win: BrowserWindow,
    log: (message: string) => void,
): Promise<MigrateRunResult> {
    try {
        // ① 停旧实例（旧数据根上还在跑的；整棵进程树，Windows 上不然会握着库文件）
        if (plan.livePids.length > 0) {
            sendProgress(win, { step: 'stop', state: 'running', detail: `pid ${plan.livePids.join(', ')}` });
            for (const pid of plan.livePids) await stopPidTree(pid);
            const alive = plan.livePids.filter(isPidAlive);
            if (alive.length > 0) {
                throw new Error(`旧实例没能停下来（pid ${alive.join(', ')}）—— 关掉它后重试`);
            }
            log(`迁移：已停旧实例 pid ${plan.livePids.join(', ')}`);
            sendProgress(win, { step: 'stop', state: 'done' });
        } else {
            sendProgress(win, { step: 'stop', state: 'skip' });
        }

        // ② 保留现有 ~/.diy（conflict 时用户选了这个）：只把旧 ~/.diy2 改名备份
        if (plan.kind === 'conflict' && choice === 'target') {
            sendProgress(win, { step: 'backup', state: 'skip' });
            sendProgress(win, { step: 'move', state: 'running', detail: `${plan.legacy} → .diy2.backup` });
            const retired = await retireLegacyHome({ legacy: plan.legacy });
            log(`迁移：旧数据根改名到 ${retired.backup ?? '（不存在）'}`);
            sendProgress(win, { step: 'move', state: 'done', detail: retired.backup ?? '' });
            sendProgress(win, { step: 'done', state: 'done' });
            return { ok: true, backup: retired.backup };
        }

        // ③ 正常迁移（conflict+选旧数据时 force：现行 ~/.diy 一并改名备份）
        sendProgress(win, {
            step: 'backup',
            state: plan.backup === null ? 'skip' : 'running',
            detail: plan.backup ?? '',
        });
        sendProgress(win, { step: 'move', state: 'running' });
        const result = await migrateHome({
            target: plan.target,
            legacy: plan.legacy,
            force: plan.kind === 'conflict',
        });
        if (result.backup !== null) log(`迁移：旧 ${plan.target} 改名到 ${result.backup}`);
        log(`迁移：${plan.legacy} → ${plan.target}（${String(result.moved.length)} 项）`);
        sendProgress(win, {
            step: 'backup',
            state: result.backup === null ? 'skip' : 'done',
            detail: result.backup ?? '',
        });
        sendProgress(win, { step: 'move', state: 'done', detail: `${String(result.moved.length)} 项` });
        sendProgress(win, { step: 'done', state: 'done' });
        return { ok: true, backup: result.backup };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`迁移失败：${message}`);
        return { ok: false, error: message };
    }
}

function showMigrationWindow(plan: HomeMigrationPlan, opts: MigrationGateOptions): Promise<'cancel'> {
    return new Promise((resolve) => {
        const defaults = windowDefaultsFor('diy', {
            title: 'diy · 数据根迁移',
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
                preload: opts.preload,
            },
        });
        retainWindow(win);
        showWhenReady(win);

        const handlers: string[] = [];
        const handle = (
            channel: string,
            listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
        ): void => {
            const full = `${CHANNEL}:${channel}`;
            ipcMain.handle(full, listener);
            handlers.push(full);
        };

        handle('plan', () => plan);
        handle('run', (_event, req) => {
            const choice = (req as { choice?: string } | undefined)?.choice === 'target' ? 'target' : 'legacy';
            return executeMigration(plan, choice, win, opts.log);
        });
        handle('relaunch', () => {
            app.relaunch();
            app.exit(0);
        });
        handle('quit', () => {
            if (!win.isDestroyed()) win.close();
        });

        win.on('closed', () => {
            for (const channel of handlers.splice(0)) ipcMain.removeHandler(channel);
            resolve('cancel');
        });

        void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(migratePageHtml())}`);
    });
}
