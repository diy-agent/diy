import type { Migration } from './types.js';

/**
 * 请求账带上 **app 版本**（2026-12-19 用户）：`agent_turn_requests.app_version TEXT`。
 *
 * 为什么要有它：花费分析的「我们破坏缓存（bug）」告警是拿全部历史算的 ——
 * 更新 app 版本之后，旧版本出的 bug 还会一直提示（用户原话：「更新 app 版本后，
 * 应该对 bug 提示进行收敛，即只提报当前版本中发生的问题」）。记下每条请求当时的版本，
 * 告警就能只认**当前版本**；旧版本的仍可查、但不再吵。
 *
 * 只加一列（可空）：老行 app_version = NULL → 当作「版本未知」（不属于当前版本，不告警）。
 */
export const migration: Migration = {
    id: 'turn-request-app-version',
    title: 'agent_turn_requests.app_version（每条请求的 app 版本，用于 bug 告警按版本收敛）',
    plan: {
        from: 'agent_turn_requests 没有版本列（bug 告警按全部历史算，升级后旧 bug 仍一直提示）',
        to: 'agent_turn_requests.app_version TEXT（记当时运行的 app 版本；老行为 NULL）',
        note: '只加一列（可空）',
        rows: (rt): number => {
            if (!rt.hasTable('agent_turn_requests')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        rt.hasTable('agent_turn_requests') && rt.columns('agent_turn_requests').has('app_version'),
    up: (rt): void => {
        if (!rt.hasTable('agent_turn_requests')) return;
        rt.transaction(() => {
            if (!rt.columns('agent_turn_requests').has('app_version')) {
                rt.db.exec('ALTER TABLE agent_turn_requests ADD COLUMN app_version TEXT');
                rt.log('turn-request-app-version：agent_turn_requests 加 app_version 列');
            }
        });
    },
};
