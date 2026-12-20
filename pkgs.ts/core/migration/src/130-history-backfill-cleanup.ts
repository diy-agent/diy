import type { Migration } from './types.js';

/**
 * 历史索引回填的收尾清理 + 迁移期一次性重算（2026-12-20，批 21 / u36）。
 *
 * ## 为什么
 *
 * 128（history-index）当时把 `search_text` 的回填推给了启动后的后台
 * （`backfillHistorySearch` / `startHistoryBackfill`），并在 `history_index_state` 里初始记为
 * `pending`（等回填改成 `indexed`）。后台回填任务已删 —— 它是启动后台而非迁移步骤，
 * 曾因过载把事件循环卡到 800–1200ms（见 `#卡了` 报告）。
 *
 * 数据重构应该在**数据移植步骤**一次做完（`runtime.reindexHistorySearch()`，实现在
 * entity-runtime 的 db.ts，复用 history-text.ts 的抽取器）：
 *
 * 1. 把三张源表里 `search_text IS NULL` 的行重算一遍（老库升级路径；没有老库的新库上
 *    没有 NULL 行 → 零次 UPDATE；FTS 由 `UPDATE OF search_text` 触发器同步）；
 * 2. 把 `history_index_state` 的 `pending` / `partial` 行归到 `indexed`、清掉 `note`
 *    （回填没了，没人再改这个标签 —— 不然 coverage 永远 `complete=false`）。
 *
 * 129 的三条 `*_search_null` 部分索引**保留**（不删）：它们是「`search_text` 漏填」这条
 * 迁移后自检（verify-migrations 的 history-search-text-missing-*）的查询索引 ——
 * 补全后索引为空（几乎零体积），写路径的新行 `search_text` 非空也不进索引，无写开销。
 *
 * 不删表、不改 `search_text` 列本身（搜索要用）；128 / 129 的迁移文件按「迁移只能追加」不动。
 */
export const migration: Migration = {
    id: 'history-backfill-cleanup',
    title: '历史索引回填收尾：迁移里一次性重算 search_text + history_index_state 归 indexed',
    plan: {
        from: '回填被推给启动后台（已删）：search_text 仍为 NULL 的老行 + state 停在 pending / partial',
        to: '迁移里一次重算 search_text（零 NULL 行）+ 所有源 state = indexed',
        note: '不删索引不删表；129 的部分索引留给自检查 search_text IS NULL',
        rows: (rt): number => {
            let n = 0;
            for (const table of ['chat_entries', 'agent_session_messages', 'work_journal']) {
                if (!rt.hasTable(table) || !rt.columns(table).has('search_text')) continue;
                n += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE search_text IS NULL`).get() as { n: number }).n;
            }
            return n;
        },
    },
    done: (rt): boolean => {
        for (const table of ['chat_entries', 'agent_session_messages', 'work_journal']) {
            if (!rt.hasTable(table) || !rt.columns(table).has('search_text')) continue;
            const left = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE search_text IS NULL`).get() as { n: number };
            if (left.n > 0) return false;
        }
        if (!rt.hasTable('history_index_state')) return true;
        const row = rt.db
            .prepare("SELECT COUNT(*) AS n FROM history_index_state WHERE state <> 'indexed' OR note IS NOT NULL")
            .get() as { n: number };
        return row.n === 0;
    },
    up: (rt): void => {
        rt.transaction(() => {
            // 迁移期一次重算（老库升级用；新库零 NULL 行 → 什么都不做）。
            // FTS 由 UPDATE OF search_text 触发器跟着同步。
            const filled = rt.reindexHistorySearch?.();
            if (filled !== undefined && filled.chat + filled.session + filled.journal > 0) {
                rt.log(
                    `history-backfill-cleanup：迁移期重算 search_text — chat ${String(filled.chat)} / session ${String(filled.session)} / journal ${String(filled.journal)}`,
                );
            }
            if (rt.hasTable('history_index_state')) {
                const result = rt.db
                    .prepare("UPDATE history_index_state SET state = 'indexed', note = NULL WHERE state <> 'indexed' OR note IS NOT NULL")
                    .run();
                rt.log(`history-backfill-cleanup：${String(Number(result.changes))} 条索引状态归 indexed`);
            }
        });
    },
};
