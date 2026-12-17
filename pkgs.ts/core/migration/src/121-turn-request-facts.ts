import type { Migration } from './types.js';

/**
 * `agent_turn_requests` 补请求事实列（2026-12-17，#17 后续）。
 *
 * 117 只落了 token / 金额；执行视图还需要 `duration_ms` / `status` / `finish_reason`
 * 才能在不读 OTel span 的情况下画出「一次请求」的完整骨架。三列可空（历史行没有，
 * 不编值）；写入点仍是 `session-journal-table.ts::usage()`，值来自
 * `TurnEngine` 的 `onStepUsage`（由 agent 的 `onLanguageModelCallEnd` 带回）。
 */
export const migration: Migration = {
    id: 'turn-request-facts',
    title: 'agent_turn_requests 补 duration_ms / status / finish_reason',
    plan: {
        from: '`agent_turn_requests` 只有 token / cost / at',
        to: '加 `duration_ms INTEGER` / `status TEXT` / `finish_reason TEXT`（可空，历史行不回填）',
        note: '只加列；值由 runtime `usage()` 写入',
        rows: (rt): number =>
            rt.hasTable('agent_turn_requests')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n
                : 0,
    },
    done: (rt): boolean => {
        if (!rt.hasTable('agent_turn_requests')) return true;
        const cols = new Set(
            (
                rt.db.prepare('PRAGMA table_info(agent_turn_requests)').all() as Array<{ name: string }>
            ).map((row) => row.name),
        );
        return cols.has('duration_ms') && cols.has('status') && cols.has('finish_reason');
    },
    up: (rt): void => {
        if (!rt.hasTable('agent_turn_requests')) return;
        rt.transaction(() => {
            const cols = new Set(
                (
                    rt.db.prepare('PRAGMA table_info(agent_turn_requests)').all() as Array<{ name: string }>
                ).map((row) => row.name),
            );
            const add = (name: string, type: string): void => {
                if (!cols.has(name)) rt.db.exec(`ALTER TABLE agent_turn_requests ADD COLUMN ${name} ${type}`);
            };
            add('duration_ms', 'INTEGER');
            add('status', 'TEXT');
            add('finish_reason', 'TEXT');
            const n = (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n;
            rt.log(`turn-request-facts：${String(n)} 行表已补 duration_ms / status / finish_reason`);
        });
    },
};
