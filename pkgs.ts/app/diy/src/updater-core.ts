// pkgs.ts/app/diy/src/updater-core.ts —— 自动更新的纯逻辑（不 import electron：单测直跑）。
//
// 状态机 / 空闲判据 / 检查节奏都在这里；updater.ts 只做 electron-updater 的接线与 IPC。

export type UpdaterPhase =
    | 'unsupported' // 开发态 / 非打包：不检查更新
    | 'idle'
    | 'checking'
    | 'available' // 有新版本，等用户点下载
    | 'downloading'
    | 'downloaded' // 已下好，等安装（安装会等到轮末）
    | 'waiting-for-turn' // 用户点了安装，但还有轮在跑 —— 等它跑完再退
    | 'installing'
    | 'error';

export interface UpdaterStatus {
    phase: UpdaterPhase;
    currentVersion: string;
    latestVersion?: string;
    /** 下载进度 0~100 */
    progress?: number;
    error?: string;
}

export type UpdaterEvent =
    | { type: 'check-start' }
    | { type: 'not-available' }
    | { type: 'available'; version: string }
    | { type: 'download-start' }
    | { type: 'download-progress'; percent: number }
    | { type: 'downloaded' }
    | { type: 'wait-for-turn' }
    | { type: 'install-start' }
    | { type: 'error'; message: string };

/** 纯 reducer：同一个事件序列得到同一个状态（人看的状态文本 = 这个状态，测试钉住它） */
export function applyUpdaterEvent(prev: UpdaterStatus, event: UpdaterEvent): UpdaterStatus {
    switch (event.type) {
        case 'check-start':
            return { ...dropError(prev), phase: 'checking' };
        case 'not-available':
            // 检查完发现已是最新：退回 idle，清掉上一次的「有新版本」残留
            return { phase: 'idle', currentVersion: prev.currentVersion };
        case 'available':
            return { ...dropError(prev), phase: 'available', latestVersion: event.version };
        case 'download-start':
            return { ...dropError(prev), phase: 'downloading', progress: 0 };
        case 'download-progress':
            return { ...dropError(prev), phase: 'downloading', progress: clampPercent(event.percent) };
        case 'downloaded':
            return { ...dropError(prev), phase: 'downloaded', progress: 100 };
        case 'wait-for-turn':
            return { ...dropError(prev), phase: 'waiting-for-turn' };
        case 'install-start':
            return { ...dropError(prev), phase: 'installing' };
        case 'error':
            return { ...dropError(prev), phase: 'error', error: event.message };
    }
}

function dropError(status: UpdaterStatus): Omit<UpdaterStatus, 'error'> {
    const { error: _error, ...rest } = status;
    return rest;
}

function clampPercent(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value)));
}

/** `/api/idle` 回包 → 「现在没有轮在跑」（安装更新可以退出）；拿不到 / 字段缺失一律当「不空」 */
export function isIdleActivity(activity: unknown): boolean {
    if (activity === null || typeof activity !== 'object') return false;
    const record = activity as Record<string, unknown>;
    return record['running'] === 0 && record['queued'] === 0;
}

/** 多久检查一次更新（启动后延迟一次 + 每 24h） */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 启动后延迟多久做第一次检查（别和启动抢资源） */
export const FIRST_CHECK_DELAY_MS = 30 * 1000;
/** 等轮末 / 探 /api/idle 的轮询间隔 */
export const IDLE_POLL_MS = 2 * 1000;

/** 距上次检查到点了吗（时间可注入，测试不碰真实时钟） */
export function dueForCheck(lastCheckedAt: number | undefined, now: number, intervalMs: number = CHECK_INTERVAL_MS): boolean {
    if (lastCheckedAt === undefined) return true;
    return now - lastCheckedAt >= intervalMs;
}
