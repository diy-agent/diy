import type { Migration } from './types.js';

/**
 * bot 上下文落库：建 `bot_messages`，并把现有会话日志的**活条目**导进来（2026-12-12，u256）。
 *
 * ## 为什么要这张表
 *
 * 用户的存储口径（2026-12-11）是「页面要什么存什么、调试走 otel」，而 bot 的上下文长期只有
 * 一个 jsonl：每轮重建要靠「读全文件 + 解析 + 重放」（最大 101MB/文件，重启时多个房间各取一次）。
 * 其中唯一不可替代的是 **thinking** —— `entity_items` 从不存 reasoning，所以 jsonl 一直是
 * bot 记忆的唯一真源。把条目原样落表之后，重放就不再必要（u257），jsonl 也就能退役（u258）。
 *
 * ## 表长什么样
 *
 * `kind` 是「谁的角度」：`in` = 这个 bot 收到的（去 room 化之后不叫 public）、
 * `out` = 它产出的（assistant / tool，含 thinking）、`note` = 压缩占位。
 * `source` 只给 `in` 用：今天是 `room:seq`（上游 item 的 id），做**幂等去重** ——
 * 崩溃重投 / 重启回放会把同一条再喂一次，靠 `(bot_id, source)` 的部分唯一索引挡住第二行。
 *
 * ## 导入口径
 *
 * 与 `load()` 的重放一致：**最新那份 checkpoint 的 entries + 它之后所有 append**。
 * 更早的 checkpoint 是历史快照（内容已被覆盖），导进来只会让同一句话有 N 份。
 *
 * 判据：导入行数 = 各文件「最新 checkpoint + 之后 append」的条目数之和；一个 bot 一个文件。
 */
export const migration: Migration = {
    id: 'bot-messages-table',
    title: 'bot 上下文落 `bot_messages` 表（jsonl 的活条目导入）',
    plan: {
        from: '`sessions/<botId>.jsonl`（每 bot 一份，靠 checkpoint 快照 + append）',
        to: '`bot_messages(bot_id, at, turn, kind, source, message, retired_at)`，jsonl 暂时继续双写',
        note: '只导「最新 checkpoint + 之后的 append」；`public→in`、`self→out`、`note→note`',
        detail: (rt): string => {
            if (!rt.hasTable('bot_messages')) return '建表 + 导入现有会话';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM bot_messages').get() as { n: number };
            return `表已在（${String(row.n)} 行），跳过`;
        },
    },
    done: (rt) => rt.hasTable('bot_messages'),
    up: (rt): void => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS bot_messages (
                seq        INTEGER PRIMARY KEY AUTOINCREMENT,
                bot_id     TEXT NOT NULL,
                at         INTEGER NOT NULL,
                turn       INTEGER,
                kind       TEXT NOT NULL,
                source     TEXT,
                room       TEXT,
                room_seq   INTEGER,
                meta       TEXT,
                message    TEXT NOT NULL,
                retired_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS bot_messages_bot ON bot_messages(bot_id, seq);
            CREATE UNIQUE INDEX IF NOT EXISTS bot_messages_source
                ON bot_messages(bot_id, source) WHERE source IS NOT NULL;
        `);
        const result = rt.importSessions();
        if (result.files > 0) {
            rt.log(`bot-messages-table：${String(result.files)} 个会话文件、${String(result.rows)} 条导入`);
        }
    },
};
