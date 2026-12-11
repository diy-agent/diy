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

export interface MonitorConfig {
    readonly dsn: string;
    readonly environment: string;
    readonly release: string;
}

export function monitorConfigOf(env: NodeJS.ProcessEnv, config: Diy2Config): MonitorConfig | null {
    const dsn = env['DIY_SENTRY_DSN']?.trim();
    if (dsn === undefined || dsn === '') return null;
    return {
        dsn,
        environment: config.env,
        release: env['DIY_RELEASE']?.trim() || config.launch,
    };
}
