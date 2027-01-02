import type { Migration } from './types.js';

/** 新加的列（按加法逐条补；全可空，老行为 NULL） */
const COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
    { name: 'reasoning_tokens', type: 'INTEGER' },
    { name: 'total_tokens', type: 'INTEGER' },
    { name: 'usage_raw', type: 'TEXT' },
    { name: 'response_id', type: 'TEXT' },
    { name: 'ttft_ms', type: 'INTEGER' },
    { name: 'error_code', type: 'TEXT' },
    { name: 'http_status', type: 'INTEGER' },
    { name: 'usage_source', type: 'TEXT' },
];

/**
 * 每请求账的用量/观测元数据补全（Work #355）：
 *
 *   · `reasoning_tokens INTEGER` —— 推理 token（`output_tokens` 的子集；上游报了才有）
 *   · `total_tokens INTEGER` —— 上游报的总量（或 input+output；上层算的）
 *   · `usage_raw TEXT` —— 上游原始 usage JSON（审计 / 以后补字段用）
 *   · `response_id TEXT` —— provider 返回的响应 id（对账）
 *   · `ttft_ms INTEGER` —— 首 token 延迟（ms）
 *   · `error_code TEXT` / `http_status INTEGER` —— 失败请求的错误码 / HTTP 状态
 *   · `usage_source TEXT` —— `reported`（上游报了）｜`missing`（上游没报，tokens 记 0 不可信）
 *
 * 只加列（可空）：老行全 NULL，不做回填（回填需要原始响应，早没了）。
 */
export const migration: Migration = {
    id: 'turn-request-usage-meta',
    title: 'agent_turn_requests 用量元数据补全：reasoning/total/usage_raw/response_id/ttft/error_code/http_status/usage_source',
    plan: {
        from: 'agent_turn_requests（只有 input/output/cache 四桶 + cost）',
        to: '加 8 列（全可空）：reasoning_tokens / total_tokens / usage_raw / response_id / ttft_ms / error_code / http_status / usage_source',
        note: '只加列（可空）；老行 NULL',
        rows: (rt): number => {
            if (!rt.hasTable('agent_turn_requests')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        !rt.hasTable('agent_turn_requests') || COLUMNS.every((c) => rt.columns('agent_turn_requests').has(c.name)),
    up: (rt): void => {
        if (!rt.hasTable('agent_turn_requests')) return;
        rt.transaction(() => {
            const have = rt.columns('agent_turn_requests');
            const added: string[] = [];
            for (const col of COLUMNS) {
                if (have.has(col.name)) continue;
                rt.db.exec(`ALTER TABLE agent_turn_requests ADD COLUMN ${col.name} ${col.type}`);
                added.push(col.name);
            }
            if (added.length > 0) {
                rt.log(`turn-request-usage-meta：agent_turn_requests 加列 ${added.join(', ')}`);
            }
        });
    },
};
