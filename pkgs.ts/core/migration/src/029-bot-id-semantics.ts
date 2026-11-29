import type { Migration } from './types.js';

/**
 * 会话与投递改用**实例** bot id（`bot-<领域 id>`），2026-11-29。
 *
 * 028 建了 `bots` 表之后，`botId` 的语义要从「profile id」换成「bots.id」：
 * 一个任务一个 bot 才真正生效。但两个方向的存量必须一起改，否则一半新一半旧：
 *
 *   · **会话文件名**：`sessions/<room>__<profile>.jsonl` → `<room>__bot-<domain>.jsonl`
 *     只改库不改文件 = 新 bot 读不到旧会话（bot 失忆）
 *   · **`deliveries.bot_id`**：存的是收件人。留在 profile id 上 = 切完之后投递找不到人
 *
 * **历史消息一个字不改**：`entity_items` 的 `author.id` 记的是当时那个 bot，
 * 历史上是谁就是谁。UI 侧由 `profileOfBot()` 统一反查，两种 id 都能解析。
 *
 * 幂等：新文件已存在就跳过（保留 turn 大的那份，见 `renameSessionJournalInRoom`）；
 * `deliveries` 用 UPDATE 条件命中，跑第二遍不会重复改。
 */
export const migration: Migration = {
    id: 'bot-id-semantics',
    title: '会话与投递改用实例 bot id',
    plan: {
        from: '会话键 / 投递 bot_id = profile id（一个 profile 服务多个房间）',
        to: '会话键 / 投递 bot_id = bot-<领域 id>（一个领域一个）',
        note: '历史消息 author 不动；UI 用 profileOfBot 反查',
        rows: (rt) => {
            if (!rt.hasTable('bots')) return -1;
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM bots WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL")
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('bots') || !rt.hasTable('deliveries')) return true;
        // 还有「投递收件人仍写着 profile id」的就说明没改完
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM deliveries d
                 JOIN bots b ON b.domain_id = d.entity_id
                 WHERE b.domain_type IN ('task','project') AND d.bot_id = b.profile_id`,
            )
            .get() as { n: number };
        return row.n === 0;
    },
    up: (rt) => {
        if (!rt.hasTable('bots')) return;
        const bots = rt.db
            .prepare(
                `SELECT id, profile_id, domain_id FROM bots
                 WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL`,
            )
            .all() as Array<{ id: string; profile_id: string; domain_id: string }>;

        let renamed = 0;
        let retargeted = 0;
        const updateDeliveries = rt.db.prepare(
            'UPDATE deliveries SET bot_id = ? WHERE entity_id = ? AND bot_id = ?',
        );
        for (const bot of bots) {
            // 1) 会话文件：按房间改（一个 profile 服务多间房，每间的新 id 各不相同）
            const moved = rt.sessionStorage.renameBotKeyInRoom(bot.domain_id, bot.profile_id, bot.id);
            renamed += moved.renamed;
            // 2) 投递：同一房间内，收件人从 profile id 换成实例 id
            const changed = updateDeliveries.run(bot.id, bot.domain_id, bot.profile_id);
            retargeted += Number(changed.changes);
        }
        rt.log(`bot-id：会话文件改名 ${String(renamed)} 个、投递改收件人 ${String(retargeted)} 行`);
    },
};
