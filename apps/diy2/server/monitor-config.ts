// monitor-config.ts —— 前端监控（RUM）的配置裁决（u58）。
//
// 只有 `DIY_SENTRY_DSN` 非空才下发；没配就是 null，前端完全不启用（不初始化、不挂钩子）。
//
// 为什么由服务端下发而不是前端读 `import.meta.env`：DSN 是**运行期**配置（换后端不用重新构建），
// 而且前端产物是同一份给所有实例用的 —— 打包时写死就变成「所有实例推同一个 DSN」。
//
// 为什么带 environment / release：没有它们，同一个错误在 lab 与生产里会糊成一条，
// 也没法回答「是不是这次升级引入的」——而这正是错误追踪最先要答的两个问题。

import type { Diy2Config } from './config';
import { runningServiceDsn } from './services';

export interface MonitorConfig {
    readonly dsn: string;
    readonly environment: string;
    readonly release: string;
}

function configWith(env: NodeJS.ProcessEnv, config: Diy2Config, dsn: string): MonitorConfig {
    return {
        dsn,
        environment: config.env,
        release: env['DIY_RELEASE']?.trim() || config.launch,
    };
}

export function monitorConfigOf(env: NodeJS.ProcessEnv, config: Diy2Config): MonitorConfig | null {
    const dsn = env['DIY_SENTRY_DSN']?.trim();
    if (dsn === undefined || dsn === '') return null;
    return configWith(env, config, dsn);
}

/**
 * 运行期裁决（用户 2026-12-12：「dev 开，bugsink 开」—— 那就不该再要求人导出 DSN）。
 *
 * 次序：
 *   1. `DIY_SENTRY_DSN`：显式配置**永远**优先（换后端 / 指到真 Sentry 时不跟受管服务绑死）；
 *   2. 受管服务 `bugsink` 的登记里带着 `dsn` **且它在跑** → 用它；
 *   3. 都没有 → null（前端完全不启用，不初始化、不挂钩子）。
 *
 * 第 2 条为什么要看「在跑」：服务没起就给 DSN，前端会把错误报进虚空，
 * 而人看到的结论是「监控是通的」—— 那是比没有监控更坏的状态。
 */
export async function resolveMonitorConfig(env: NodeJS.ProcessEnv, config: Diy2Config): Promise<MonitorConfig | null> {
    const explicit = monitorConfigOf(env, config);
    if (explicit !== null) return explicit;
    const dsn = await runningServiceDsn(config.deviceHome, 'bugsink');
    return dsn === null ? null : configWith(env, config, dsn);
}

/** 按需重探的最小间隔（毫秒）：/api/info 每几秒被探一次，别每次都去查一遍服务状态 */
const MONITOR_RECHECK_MS = 15_000;

/**
 * 带归属刷新的取值器：`get()` 给 `/api/info`，`refresh()` 给「服务起来」的事件回调。
 *
 * 为什么还要「按需」那一半：Bugsink 的管理已挪到 dev（#101），diy2 的受管服务巡检不再
 * 为它触发 onEvent 刷新 —— 实例启动时 Bugsink 还没起来（或中途被 dev 起停）时，
 * monitor 会永远停在 null。这里在`当前是 null`且距上次探 15s 时重探一次作兜底；
 * 服务在跑的时候 DSN 已经拿到，不再重探（正常路径的代价为零）。
 */
export function liveMonitorConfig(
    env: NodeJS.ProcessEnv,
    config: Diy2Config,
): { readonly get: () => MonitorConfig | null; readonly refresh: () => void } {
    let now = monitorConfigOf(env, config);
    let refreshing = false;
    let checkedAt = 0;
    const refresh = (): void => {
        if (refreshing) return;
        refreshing = true;
        checkedAt = Date.now();
        void resolveMonitorConfig(env, config)
            .then((next) => {
                now = next;
            })
            .finally(() => {
                refreshing = false;
            });
    };
    refresh();
    return {
        get: () => {
            if (now === null && !refreshing && Date.now() - checkedAt >= MONITOR_RECHECK_MS) refresh();
            return now;
        },
        refresh,
    };
}
