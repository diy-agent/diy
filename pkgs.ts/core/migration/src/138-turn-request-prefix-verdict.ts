import type { Migration } from './types.js';

/**
 * 请求账带上**整请求摘要的预检判定**（u11）：`agent_turn_requests.prefix_verdict TEXT`。
 *
 * 为什么要有它：发前预检（u10）对每条真请求都算了一份「与上一条摘要比」的判定
 * （append / known-reset / unexpected）—— 存进请求账，花费归因直接读它，
 * 不再拿 content 仓 manifest segments 另算一套（两套口径迟早漂开）。
 *
 * 只加一列（可空）：老行 NULL → 归因退回后端自算（manifest compare）。
 */
export const migration: Migration = {
    id: 'turn-request-prefix-verdict',
    title: 'agent_turn_requests.prefix_verdict（每条请求的整请求摘要预检判定）',
    plan: {
        from: '请求账没有预检判定列（花费归因只能拿 manifest segments 另算一套）',
        to: 'agent_turn_requests.prefix_verdict TEXT（JSON：{kind, reason?, text}；老行 NULL）',
        note: '只加一列（可空）',
        rows: (rt): number => {
            if (!rt.hasTable('agent_turn_requests')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        rt.hasTable('agent_turn_requests') && rt.columns('agent_turn_requests').has('prefix_verdict'),
    up: (rt): void => {
        if (!rt.hasTable('agent_turn_requests')) return;
        rt.transaction(() => {
            if (!rt.columns('agent_turn_requests').has('prefix_verdict')) {
                rt.db.exec('ALTER TABLE agent_turn_requests ADD COLUMN prefix_verdict TEXT');
                rt.log('turn-request-prefix-verdict：agent_turn_requests 加 prefix_verdict 列');
            }
        });
    },
};
