import type { Migration } from './types.js';

/**
 * 历史索引回填的**部分索引**（#133 u48 / #卡了 报告）。
 *
 * ## 为什么
 *
 * 128（history-index）之后，`chat_entries` / `agent_session_messages` / `work_journal` 三张表
 * 都有 `search_text`（老行是 NULL，由服务启动的后台 `backfillHistorySearch` 分批补）。
 * 回填每个 tick 都要做：
 *
 *   · `SELECT seq, item FROM chat_entries WHERE search_text IS NULL ORDER BY seq LIMIT ?`
 *   · `SELECT COUNT(*) FROM chat_entries WHERE search_text IS NULL`
 *   · `SELECT MAX(seq) FROM chat_entries`
 *
 * 没有索引时前两条都是全表扫 —— 生产库（1.9GB / chat_entries 175,421 行）实测单次
 * SELECT 145ms、COUNT 218ms，一个 tick 里左计数还被算了 6 次，直接把事件循环卡到 800–1200ms。
 *
 * ## 做了什么
 *
 * 三张表各建一条**部分索引**：`(seq) WHERE search_text IS NULL`。
 *  · 只收录「还没回填的行」→ SELECT ... IS NULL、COUNT(*) IS NULL 都走索引；
 *  · 回填完索引就空了（几乎零体积）；
 *  · 新写入的行 `search_text` 非空，不进索引，写路径没有额外维护成本。
 *
 * 只加索引、不改数据。
 */
const BACKFILL_INDEXES: ReadonlyArray<{ table: string; index: string }> = [
    { table: 'chat_entries', index: 'chat_entries_search_null' },
    { table: 'agent_session_messages', index: 'agent_session_messages_search_null' },
    { table: 'work_journal', index: 'work_journal_search_null' },
];

export const migration: Migration = {
    id: 'history-backfill-index',
    title: '历史索引回填部分索引：三表 search_text IS NULL 的 (seq) 部分索引',
    plan: {
        from: '回填时 WHERE search_text IS NULL 的 SELECT / COUNT 全表扫（生产库单次 100–200ms）',
        to: '三张源表各一条 (seq) WHERE search_text IS NULL 部分索引（回填完为空，写路径不进）',
        note: '只加部分索引，不改数据',
        rows: (rt): number => {
            let n = 0;
            for (const { table } of BACKFILL_INDEXES) {
                if (!rt.hasTable(table) || !rt.columns(table).has('search_text')) continue;
                n += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE search_text IS NULL`).get() as { n: number }).n;
            }
            return n;
        },
    },
    done: (rt): boolean =>
        BACKFILL_INDEXES.every(({ table, index }) => {
            if (!rt.hasTable(table) || !rt.columns(table).has('search_text')) return true;
            const row = rt.db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = ?`).get(index);
            return row !== undefined;
        }),
    up: (rt): void => {
        rt.transaction(() => {
            let added = 0;
            for (const { table, index } of BACKFILL_INDEXES) {
                if (!rt.hasTable(table) || !rt.columns(table).has('search_text')) continue;
                rt.db.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${table}(seq) WHERE search_text IS NULL`);
                added += 1;
            }
            rt.log(`history-backfill-index：${added} 张表加 search_text IS NULL 部分索引`);
        });
    },
};
