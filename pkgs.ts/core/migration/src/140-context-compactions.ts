import type { Migration } from './types.js';

/**
 * 压缩结算表：`agent_context_compactions`（2026-12-22，任务 #179）。
 *
 * ## 为什么
 *
 * 运行时（表版日志 `createTableSessionJournal`）的 `recordCompact` 一直是 no-op ——
 * 压缩发生过，但账没落盘：只剩 app log 一行，缺 origin / reason / source，事后不可审计。
 * 这次落成可查询的结算行：**一行 = 一次压缩（= 关闭一个上下文段）**。
 *
 * ## 形状
 *
 * 与 `agent_turn_requests`（117）同一条路数：每发生一次写一行、带归属列，按 bot / 会话
 * 直接聚合，不依赖 OTel trace（trace 有保留期）。
 *   · `context_id`：被这次压缩**关闭的上下文段**的标识。批 12 的 `agent_thread_contexts`
 *     还没落地，现阶段由压缩侧代发（`ctx-…`）；它同时进 span（`diy2.compact.context_id`）
 *     与结算行，两边用同一个值对号。批 12 落地后这张表就是上下文段的**结算行**，
 *     按 `context_id` 挂到 `agent_thread_contexts` 上。
 *   · `position`：`retained_from_seq` / `turn_from` / `turn_to`（见 `CompactPosition`）。
 *   · `budget`：`budget_keep_turns`（手工压缩默认保留轮数）。
 *   · `origin` / `reason` / `source`：触发方（auto / manual）、原因、触发模块。
 *   · `dropped` + before/after 条数与字符数：压了多少。
 *   · `summary`：**只存是否生成 / 字符数 / 错误 / 用量，不存全文**（全文在 checkpoint
 *     首条 note 里，避免两份真源）。
 *
 * 无外键（与本库其余表一致）；删 chat 由 `deleteChat` 按 `chat_id` 点名清。
 * 历史压缩不回填（老账只在 app log 里，没有结构化来源）。
 */
export const migration: Migration = {
    id: 'context-compactions',
    title: '压缩结算落 `agent_context_compactions` 表（一行 = 关闭一个上下文段）',
    plan: {
        from: '表版日志 `recordCompact` 是 no-op（压缩只剩 app log 一行，after-the-fact 不可查）',
        to: '`agent_context_compactions(context_id, chat_id, bot_id, turn, turn_id, at, strategy, origin, reason, source, dropped, before/after, duration_ms, summarized, summary_*, budget_keep_turns, position)` 每次压缩一行',
        note: '只建表 + 索引；历史压缩不回填（没有结构化来源）',
        rows: (rt): number =>
            rt.hasTable('agent_context_compactions')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_context_compactions').get() as { n: number }).n
                : 0,
    },
    done: (rt): boolean => rt.hasTable('agent_context_compactions'),
    up: (rt): void => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS agent_context_compactions (
                id                         INTEGER PRIMARY KEY AUTOINCREMENT,
                context_id                 TEXT NOT NULL,
                chat_id                    TEXT NOT NULL,
                bot_id                     TEXT NOT NULL,
                turn                       INTEGER NOT NULL,
                turn_id                    TEXT NOT NULL,
                at                         INTEGER NOT NULL,
                strategy                   TEXT NOT NULL,
                origin                     TEXT,
                reason                     TEXT,
                source                     TEXT,
                dropped                    INTEGER NOT NULL DEFAULT 0,
                before_entries             INTEGER NOT NULL DEFAULT 0,
                before_chars               INTEGER NOT NULL DEFAULT 0,
                after_entries              INTEGER NOT NULL DEFAULT 0,
                after_chars                INTEGER NOT NULL DEFAULT 0,
                duration_ms                INTEGER NOT NULL DEFAULT 0,
                summarized                 INTEGER NOT NULL DEFAULT 0,
                summary_chars              INTEGER,
                summary_error              TEXT,
                summary_input_tokens       INTEGER,
                summary_output_tokens      INTEGER,
                summary_cache_read_tokens  INTEGER,
                summary_cache_write_tokens INTEGER,
                budget_keep_turns          INTEGER,
                retained_from_seq          INTEGER,
                turn_from                  INTEGER,
                turn_to                    INTEGER
            );
            CREATE INDEX IF NOT EXISTS agent_context_compactions_chat ON agent_context_compactions(chat_id, at);
            CREATE INDEX IF NOT EXISTS agent_context_compactions_bot ON agent_context_compactions(bot_id, at);
            CREATE INDEX IF NOT EXISTS agent_context_compactions_context ON agent_context_compactions(context_id);
        `);
    },
};
