import type { Migration } from './types.js';

/**
 * 会话消息表 `agent_session_messages` 的两条补充索引（2026-12-21 事故）。
 *
 * ## 为什么
 *
 * 2026-12-21 `api.db.query` 在主线程对 `search_text LIKE '%…%'` 全表扫（2.3GB 库、
 * 14.6 万条消息），事件循环卡死 13 分钟 —— 那类**全文**搜索该走 128 建好的 FTS5 trigram
 * 索引（`agent_session_messages_fts`，`text LIKE` 打在它上面会走 trigram 索引；基表上
 * `search_text LIKE '%…%'` 只能全表扫，B-tree 索引帮不上）。这条迁移补的是**非文本过滤**：
 *
 *   · `agent_session_messages_at` —— `history.search` 的 `m.at >= ?` / `<=` 时间窗过滤
 *     （以及按 `at` 排序）；之前没有以 `at` 开头的索引，只能全表扫。
 *   · `agent_session_messages_retired_seq`（部分索引，`WHERE retired_at IS NOT NULL`）——
 *     执行内容清理扫「退休历史」的那条
 *     `WHERE retired_at IS NOT NULL AND message LIKE '%reasoning%' AND seq > ? ORDER BY seq LIMIT ?`
 *     （`execution-retention.ts`）；没索引时按 `seq` 逐页翻全表再看 `retired_at`。
 *
 * 只建索引、不动数据。（全文搜索走 128 的 FTS trigram 索引，不在 `search_text` 上建
 * B-tree —— 对 `%…%` 没用。）
 */
const INDEXES: ReadonlyArray<{ table: string; index: string; ddl: string }> = [
    {
        table: 'agent_session_messages',
        index: 'agent_session_messages_at',
        ddl: 'CREATE INDEX IF NOT EXISTS agent_session_messages_at ON agent_session_messages(at)',
    },
    {
        table: 'agent_session_messages',
        index: 'agent_session_messages_retired_seq',
        ddl: 'CREATE INDEX IF NOT EXISTS agent_session_messages_retired_seq ON agent_session_messages(seq) WHERE retired_at IS NOT NULL',
    },
];

function hasIndex(rt: { db: { prepare(sql: string): { get(...params: unknown[]): unknown } } }, name: string): boolean {
    return rt.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
}

export const migration: Migration = {
    id: 'session-message-indexes',
    title: '会话消息表补充索引：agent_session_messages(at) + retired_at 部分索引',
    plan: {
        from: 'agent_session_messages：`at` 时间过滤全表扫；`retired_at IS NOT NULL` 按 seq 翻全表',
        to: '索引 agent_session_messages_at(at) + 部分索引 agent_session_messages_retired_seq(seq) WHERE retired_at IS NOT NULL',
        note: '只建索引、不动数据；全文搜索走 128 的 FTS5 trigram（不在 search_text 上建 B-tree）',
        rows: (rt): number => {
            if (!rt.hasTable('agent_session_messages')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_session_messages').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        INDEXES.every(({ table, index }) => !rt.hasTable(table) || hasIndex(rt, index)),
    up: (rt): void => {
        rt.transaction(() => {
            let added = 0;
            for (const { table, index, ddl } of INDEXES) {
                if (!rt.hasTable(table)) continue;
                if (hasIndex(rt, index)) continue;
                rt.db.exec(ddl);
                added += 1;
            }
            rt.log(`session-message-indexes：新增 ${String(added)} 条索引`);
        });
    },
};
