import type { Migration } from './types.js';

/**
 * 每个模型请求一条账：`agent_turn_requests`（2026-12-16，用户定「turn_requests 表可以」）。
 *
 * ## 为什么
 *
 * 每步的用量与金额原先只做了两件事：累加进 `bot_session_state.open_usage`（轮收尾即清），
 * 再从 `agent_turns` 记一个**整轮合计**。于是「第 N 步 / 这一次模型请求花了多少」只有
 * OTel span 里有 —— 花费统计是核心诉求，不该依赖 trace（trace 有保留期、只在运行期的环里）。
 *
 * ## 形状
 *
 * 一行 = 一次模型请求（主请求与 `vision` 子请求各一行；同一 step 重试会多行）。
 * `step` 是调用方给的步序号（分组用），行身份靠自增 `id`。
 * token 与金额都是**写库那一刻**算好的事实（价目改了也不回算）：
 *   · `cache_read_tokens` / `cache_write_tokens` / `cost` 缺省写 NULL —— 不写 0（「没报」不是「零」）；
 *   · `chat_id` / `bot_id` / `turn` / `turn_id` 记归属，按轮 / 按房 / 按 bot 聚合都不必再 join 别处。
 *
 * 只建表 + 两个索引；历史轮次不回填（`agent_turns` 里的整轮合计仍在）。
 * 写入点在 `session-journal-table.ts` 的 `usage()`（每次请求落库时同步插一行）。
 */
export const migration: Migration = {
    id: 'turn-requests',
    title: '每模型请求落 `agent_turn_requests` 表（每步用量 / 金额有行可查）',
    plan: {
        from: '每步用量只在 OTel span（`bot_session_state.open_usage` 只留未闭合轮累加，轮收尾即清）',
        to: '`agent_turn_requests(chat_id, bot_id, turn, turn_id, step, kind, model_key, 四个 token 列, cost, at)` 每请求一行',
        note: '只建表 + 索引；历史轮次不回填（`agent_turns` 的整轮合计仍在）',
        rows: (rt): number =>
            rt.hasTable('agent_turn_requests')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number }).n
                : 0,
    },
    done: (rt): boolean => rt.hasTable('agent_turn_requests'),
    up: (rt): void => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS agent_turn_requests (
                id                 INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id            TEXT NOT NULL,
                bot_id             TEXT NOT NULL,
                turn               INTEGER NOT NULL,
                turn_id            TEXT NOT NULL,
                step               INTEGER NOT NULL,
                kind               TEXT NOT NULL DEFAULT 'main',
                model_key          TEXT,
                input_tokens       INTEGER NOT NULL DEFAULT 0,
                output_tokens      INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens  INTEGER,
                cache_write_tokens INTEGER,
                cost               REAL,
                at                 INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS agent_turn_requests_turn ON agent_turn_requests(bot_id, turn_id, id);
            CREATE INDEX IF NOT EXISTS agent_turn_requests_chat ON agent_turn_requests(chat_id, at);
        `);
    },
};
