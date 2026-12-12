import type { Migration } from './types.js';

/**
 * 「上下文从表里读」的最后一块拼图：`bot_session_state` + `bot_messages` 的房间列（2026-12-12，u257）。
 *
 * ## 为什么要它
 *
 * u256 把条目落进了 `bot_messages`，但 `load()` 还要几样**旁证**才算得出 `JournalSnapshot`：
 * `turn`（轮次号）、`collapsed`（压过几次）、`logSeqs`（各房读到哪）、`closedTurnId`（最后一个
 * 收尾的轮）、`openTurnUsage`（没收尾那轮已花的量）。它们原来只活在 jsonl 的 `checkpoint` /
 * `usage` 记录里 —— 不搬过来，`load()` 就只能继续解析文件（用户 2026-12-12：**去掉文件重放**）。
 *
 * ## 顺带：房间序号独立成列
 *
 * u256 的 `source` 是 `room:seq` 一串，而房间 id 自己就可能带 `:`（`proj:xxx`）——
 * 反解不可靠。这里补 `room` / `room_seq` 两列并按 `source` 的**最后一个** `:` 回填
 * （seq 是数字，切分点唯一）。`in` 条目里非 `room:seq` 形状的（item id）留 NULL。
 *
 * ## 判据
 *
 * 每个有会话文件的 bot 都有一行状态；回填行数 = `kind='in'` 且 source 形如 `room:seq` 的行数。
 */
export const migration: Migration = {
    id: 'bot-session-state',
    title: '`bot_session_state` 旁证表 + `bot_messages` 房间列（load 只读表）',
    plan: {
        from: '`sessions/*.jsonl` 的 checkpoint / usage 记录（`turn`/`collapsed`/`logSeqs`/`closedTurnId`/`openTurnUsage`）',
        to: '`bot_session_state(bot_id, turn, collapsed, closed_turn_id, log_seqs, last_usage, open_usage)`；`bot_messages` 增 `room` / `room_seq`',
        note: '搬完之后 `load()` 只读表，日志文件只剩留档意义（写路径与删码在 u258）',
        detail: (rt): string => {
            if (!rt.hasTable('bot_session_state')) return '建状态表 + 回填房间列 + 导入各 bot 的旁证';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM bot_session_state').get() as { n: number };
            return `状态表已在（${String(row.n)} 个 bot），跳过`;
        },
    },
    done: (rt) => rt.hasTable('bot_session_state') && rt.columns('bot_messages').has('room'),
    up: (rt): void => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS bot_session_state (
                bot_id         TEXT PRIMARY KEY,
                turn           INTEGER NOT NULL DEFAULT 0,
                collapsed      INTEGER NOT NULL DEFAULT 0,
                closed_turn_id TEXT,
                log_seqs       TEXT,
                last_usage     TEXT,
                open_usage     TEXT,
                updated_at     INTEGER
            );
        `);
        const columns = rt.columns('bot_messages');
        if (!columns.has('room')) rt.db.exec('ALTER TABLE bot_messages ADD COLUMN room TEXT');
        if (!columns.has('room_seq')) rt.db.exec('ALTER TABLE bot_messages ADD COLUMN room_seq INTEGER');
        if (!columns.has('meta')) {
            /*
             * `meta` = 条目除 `message` 之外的整份。补列之后必须**重导一遍**：097 导进来的行
             * 只有 message，缺 `envelope` 的信封会被当成「老裸文本」再升级一次（from 变
             * `system:legacy`）。重导的源是日志文件，成本一次性（生产 78 个文件 ~16s）。
             */
            rt.db.exec('ALTER TABLE bot_messages ADD COLUMN meta TEXT');
            rt.db.exec('DELETE FROM bot_messages');
        }

        // 回填：`room:seq` → (room, seq)；按**最后一个** `:` 切（房间 id 自己可能带 `:`）
        const rows = rt.db
            .prepare("SELECT seq, source FROM bot_messages WHERE kind = 'in' AND source IS NOT NULL AND room IS NULL")
            .all() as Array<{ seq: number; source: string }>;
        const update = rt.db.prepare('UPDATE bot_messages SET room = ?, room_seq = ? WHERE seq = ?');
        let filled = 0;
        for (const row of rows) {
            const cut = row.source.lastIndexOf(':');
            if (cut <= 0) continue;
            const tail = row.source.slice(cut + 1);
            if (!/^\d+$/.test(tail)) continue;
            update.run(row.source.slice(0, cut), Number(tail), row.seq);
            filled += 1;
        }
        if (filled > 0) rt.log(`bot-session-state：回填 ${String(filled)} 行房间序号`);

        const { bots } = rt.importSessionsState();
        if (bots > 0) rt.log(`bot-session-state：${String(bots)} 个 bot 的旁证搬进状态表`);
    },
};
