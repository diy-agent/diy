import type { Migration } from './types.js';

/**
 * 会话从「每个房间一份」改成「每个 bot 一条」（2026-11-30，确认稿的 `session-per-bot`）。
 *
 * ## 为什么
 *
 * bot 只有一个脑子：它在任务房说过的话、以后在会议室说过的话，是同一条会话的连续内容。
 * 以前按 `<房间>__<bot>` 切，同一个 bot 在 N 个房有 N 份记忆，各说各的 —— 换模型要改 N 处，
 * 压缩也各压各的，而且它「不记得刚才在哪个房干过什么」。
 *
 * ## 这一步做什么
 *
 * 1. **会话文件名**：`sessions/<房间>__<bot>.jsonl` → `sessions/<bot>.jsonl`（撞名保留 turn 大的）
 * 2. **读水位独立成表** `bot_room_cursors(bot_id, room_id, last_seq)` ——
 *    「它在每个房读到哪」与「上下文里还留着什么」是两件事（后者会被压缩折掉）
 *
 * entries 里的「这句来自哪个房」暂时没有加 `source{roomId, seq}`：现在一个 bot 只服务一个房间，
 * 房间是可推的；等 `meeting-room`（把别人的 bot 拉进会议室）落地时再补，那时才有第二个来源。
 *
 * 幂等：新文件名已存在就跳过；cursors 用 INSERT OR REPLACE。
 */
export const migration: Migration = {
    id: 'session-per-bot',
    title: '会话改成每个 bot 一条（+ 读水位表 bot_room_cursors）',
    plan: {
        from: 'sessions/<房间>__<bot>.jsonl（一个 bot 在 N 个房有 N 份记忆）',
        to: 'sessions/<bot>.jsonl + bot_room_cursors(每房读到哪)',
        note: 'bot 只有一个脑子；房间维度改记在读水位表',
        rows: (rt) => {
            if (!rt.hasTable('bots')) return -1;
            // 079 之后没有 domain_type 这一列（bot id 就是领域 id），这条统计无从查起
            if (!rt.columns('bots').has('domain_type')) return -1;
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM bots WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL")
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        // 表在就算做完；文件改名是幂等的，重跑无害（新名已存在就跳过）
        return rt.hasTable('bot_room_cursors');
    },
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS bot_room_cursors (
                bot_id   TEXT NOT NULL,
                room_id  TEXT NOT NULL,
                -- 这个 bot 在这个房间读到哪（entity_items.seq）；与「上下文里还留着什么」无关
                last_seq INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (bot_id, room_id)
            );
        `);
        if (!rt.hasTable('bots') || !rt.hasTable('entity_items')) return;

        // 0) 先补齐「有房间没 bot」的（2026-11-30 真库实测：有一个任务是在 ensureBot 生效前建的，
        //    没有 bots 行 → 它的会话文件没法改名 → 切完全键之后那个房间直接失忆）。
        //    这就是「数据重构的小尾巴」，顺手在这条迁移里收掉。
        if (rt.hasTable('bot_profiles')) {
            const templateOf = (type: string): string | undefined => {
                const row = rt.db
                    .prepare('SELECT id FROM bot_profiles WHERE type = ? ORDER BY created_at ASC, rowid ASC LIMIT 1')
                    .get(type) as { id: string } | undefined;
                return row?.id;
            };
            const insert = rt.db.prepare(
                'INSERT OR IGNORE INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)',
            );
            const missing = rt.db
                .prepare(
                    `SELECT e.id, e.type FROM entities e
                     WHERE e.type IN ('task','project')
                       AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.domain_id = e.id)`,
                )
                .all() as Array<{ id: string; type: string }>;
            let filled = 0;
            for (const row of missing) {
                const profile = templateOf(row.type);
                if (profile === undefined) continue;
                insert.run(`bot-${row.id}`, profile, row.type, row.id, Date.now());
                filled += 1;
            }
            if (filled > 0) rt.log(`补建缺失的领域 bot：${String(filled)} 个`);
        }

        const bots = rt.db
            .prepare(
                `SELECT id, domain_id FROM bots
                 WHERE domain_type IN ('task','project') AND domain_id IS NOT NULL`,
            )
            .all() as Array<{ id: string; domain_id: string }>;

        const now = Date.now();
        const upsert = rt.db.prepare(
            'INSERT OR REPLACE INTO bot_room_cursors (bot_id, room_id, last_seq, updated_at) VALUES (?,?,?,?)',
        );
        const lastSeq = rt.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM entity_items WHERE entity_id = ?');

        let renamed = 0;
        let cursors = 0;
        for (const bot of bots) {
            // 1) 去房间前缀
            const moved = rt.sessionStorage.collapseRoomKey(bot.domain_id, bot.id);
            renamed += moved.renamed;
            // 2) 读水位：这个房间里已有的最大 seq（= 它已经消费到哪）
            const seq = (lastSeq.get(bot.domain_id) as { n: number }).n;
            upsert.run(bot.id, bot.domain_id, seq, now);
            cursors += 1;
        }
        rt.log(`会话改成每个 bot 一条：改名 ${String(renamed)} 个文件、落 ${String(cursors)} 条读水位`);
    },
};
