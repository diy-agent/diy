import type { Migration } from './types.js';

/**
 * 库列不再叫 room：列名回到「bot」这一个词上（2026-12-12，u267 / u270）。
 *
 * ## 为什么
 *
 * 词表是**一个 id 空间**（用户 2026-12-12 定）：`bots` 是父类型行（领域信息），
 * task / project / flow run 是它的子类型（同 id），`BotSession` 是这个 bot 的唯一会话日志。
 * 「房间」不参与运算、也不是实体，只是这个 bot 的地址 —— 库里的列名还停在旧词上，
 * 每读一次 SQL 都要翻译一遍「这个 room_id 到底是房间还是谁的日志」。
 *
 * ## 这条迁移做什么
 *
 * | 表 | 现在 | 之后 | 依据 |
 * |---|---|---|---|
 * | `journal` | `room_id` | `bot_id` | 纯改名；索引 `journal_room` 跟着重建成 `journal_bot_id` |
 * | `flow_runs` | `room_id` | **删列** | u247 之后它恒等于 `id`（生产 14/14 相等），留着就是第二份真相 |
 * | `bot_messages` | `room` / `room_seq` | `from_bot_id` / `from_bot_seq` | 纯改名：这条消息原文来自哪个 bot 的日志（`bot_id` 已是「谁的日志」） |
 *
 * `events.room_seq` **不动**：`events` 已停写（u254），它现在是历史归档表；
 * 为一个不写的表重建索引不值当，等归档表退役时一起消失。
 *
 * ## 判据
 *
 * `journal` 行数与 `seq / at / kind / text / unit` 逐条相等（只多一列新名字）；
 * `flow_runs` 行数与其余各列逐条相等、`room_id` 消失；`bot_messages` 行数相等、两列改名。
 */
export const migration: Migration = {
    id: 'bot-column',
    title: '库列不再叫 room：journal / flow_runs / bot_messages 换成 bot 口径',
    plan: {
        from: '`journal.room_id`、`flow_runs.room_id`、`bot_messages.room / room_seq`',
        to: '`journal.bot_id`、`flow_runs` 删 `room_id`（= `id`）、`bot_messages.from_bot_id / from_bot_seq`',
        note: '`events.room_seq` 不动（事件表已停写，跟着归档表一起退役）；`flow_runs` 删列前先验「每一行 room_id 都等于 id」，不相等就不删',
        detail: (rt): string => {
            const parts: string[] = [];
            if (rt.hasTable('journal') && rt.columns('journal').has('room_id')) parts.push('journal 改名 1 列');
            if (rt.hasTable('flow_runs') && rt.columns('flow_runs').has('room_id')) {
                const row = rt.db.prepare('SELECT COUNT(*) AS n FROM flow_runs').get() as { n: number };
                parts.push(`flow_runs 删列（${String(row.n)} 行）`);
            }
            if (rt.hasTable('bot_messages') && rt.columns('bot_messages').has('room')) parts.push('bot_messages 改名 2 列');
            return parts.length === 0 ? '已经没有要改的列' : parts.join('，');
        },
    },
    done: (rt): boolean => {
        const journalDone = !rt.hasTable('journal') || !rt.columns('journal').has('room_id');
        const flowDone = !rt.hasTable('flow_runs') || !rt.columns('flow_runs').has('room_id');
        const messagesDone = !rt.hasTable('bot_messages') || !rt.columns('bot_messages').has('room');
        return journalDone && flowDone && messagesDone;
    },
    up: (rt): void => {
        rt.transaction(() => {
            if (rt.hasTable('journal') && rt.columns('journal').has('room_id')) {
                rt.db.exec('ALTER TABLE journal RENAME COLUMN room_id TO bot_id');
                // 索引名是旧词，重建一次（RENAME COLUMN 会保住索引本身，但名字还叫 journal_room）
                rt.db.exec('DROP INDEX IF EXISTS journal_room');
                rt.db.exec('CREATE INDEX IF NOT EXISTS journal_bot_id ON journal(bot_id, seq)');
            }
            if (rt.hasTable('flow_runs') && rt.columns('flow_runs').has('room_id')) {
                // 删列不可逆：先确认它确实没有第二份真相（u247 之后 room_id 恒等于 id）
                const bad = rt.db
                    .prepare('SELECT COUNT(*) AS n FROM flow_runs WHERE room_id IS NOT NULL AND room_id <> id')
                    .get() as { n: number };
                if (Number(bad.n) > 0) {
                    throw new Error(`flow_runs.room_id 与 id 不相等的有 ${String(bad.n)} 行，先查清再删列`);
                }
                rt.db.exec('ALTER TABLE flow_runs DROP COLUMN room_id');
            }
            if (rt.hasTable('bot_messages') && rt.columns('bot_messages').has('room')) {
                rt.db.exec('ALTER TABLE bot_messages RENAME COLUMN room TO from_bot_id');
                if (rt.columns('bot_messages').has('room_seq')) {
                    rt.db.exec('ALTER TABLE bot_messages RENAME COLUMN room_seq TO from_bot_seq');
                }
            }
        });
    },
};
