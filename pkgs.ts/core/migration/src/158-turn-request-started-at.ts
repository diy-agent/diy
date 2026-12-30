import type { Migration } from './types.js';

/**
 * 请求账带上**请求起始时刻**：`agent_turn_requests.started_at INTEGER`（#272）。
 *
 * 为什么要有它：`at` 是 usage 回调落账时刻 = 请求**结束**；间隔（冷却时间）口径要的是
 * 「同一 bot 本次请求起始 − 上次请求起始」—— 拿 `at` 相减会被本次 duration 拉长
 * （响应越慢错得越多，#272 用户报）。`at` 语义不动（时间轴 / 上下文切段 / 峰谷计价都用它）。
 *
 * 只加一列（可空）：老行 NULL → 读侧用 `at - duration_ms` 近似回填（标 `startedAtEstimated`）。
 */
export const migration: Migration = {
    id: 'turn-request-started-at',
    title: 'agent_turn_requests.started_at（每次请求的起始时刻，间隔口径用）',
    plan: {
        from: '请求账只有完成时刻 at（间隔被本次请求耗时拉长）',
        to: 'agent_turn_requests.started_at INTEGER（epoch ms；老行 NULL，读侧 at - duration_ms 近似）',
        note: '只加一列（可空）',
        rows: (rt): number => {
            if (!rt.hasTable('agent_turn_requests')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        rt.hasTable('agent_turn_requests') && rt.columns('agent_turn_requests').has('started_at'),
    up: (rt): void => {
        if (!rt.hasTable('agent_turn_requests')) return;
        rt.transaction(() => {
            if (!rt.columns('agent_turn_requests').has('started_at')) {
                rt.db.exec('ALTER TABLE agent_turn_requests ADD COLUMN started_at INTEGER');
                rt.log('turn-request-started-at：agent_turn_requests 加 started_at 列');
            }
        });
    },
};
