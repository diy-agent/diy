import type { Migration } from './types.js';

/**
 * 生命周期状态从**房间**搬到 **bot**（2026-12-10，u239 / u57）。
 *
 * ## 为什么
 *
 * `room_status` 是 2026-12-03 加的表（`active / paused / stopped`），本意是「容器自己说
 * 重启后要不要续跑」。但 room 这层壳正在被拆掉（用户 2026-12-10：「继续重构消除 room 简化 bot」），
 * 而「这一摊停没停」本来就是**这个 bot 的事** —— 领域就是 bot 之后，房间状态与 bot 状态是同一个人。
 *
 * 生产实测：这张表 **0 行**、没有任何调用方（`recover()` 读它，但没人写它）——
 * 也就是说「暂停 / 停止」这个能力从来没被真正接上过（u57 正是要它）。
 *
 * ## 做什么
 *
 * 1. `bots` 加 `state`（`active / paused / stopped`，缺省 active）
 * 2. 把 `room_status` 里的行按 id 搬过来（生产 0 行，老库可能有）
 * 3. `DROP TABLE room_status`
 * 4. 顺带归一：`entities` 里 bot 身份行的 `type` 还留在旧值 `bot` 的，改成它自己的领域类型
 *    （079 只给**换过名**的 bot 补身份，`bot-global` 这种没换名的漏在外面）
 */
export const migration: Migration = {
    id: 'bot-state',
    title: '生命周期状态搬到 bots.state；room_status 退役',
    plan: {
        from: '`room_status(entity_id, status)`：容器自己的 active / paused / stopped，生产 0 行',
        to: '`bots.state`（active / paused / stopped）：停不停是**这个 bot** 的事',
        note: '搬行 → 删表；顺带把身份行 type 还是 `bot` 的归一成领域类型',
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots';
            if (!rt.hasTable('room_status')) return '没有 room_status（已经做过）';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM room_status').get() as { n: number };
            return `${String(row.n)} 行房间状态要搬进 bots.state`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('bots')) return true;
        // 判据 = 列在、表没了（两条一起才叫做完）
        return rt.columns('bots').has('state') && !rt.hasTable('room_status');
    },
    up: (rt): void => {
        if (!rt.hasTable('bots')) return;
        rt.transaction(() => {
            if (!rt.columns('bots').has('state')) {
                rt.db.exec(
                    "ALTER TABLE bots ADD COLUMN state TEXT NOT NULL DEFAULT 'active' " +
                        "CHECK (state IN ('active','paused','stopped'))",
                );
            }
            let moved = 0;
            if (rt.hasTable('room_status')) {
                moved = Number(
                    rt.db
                        .prepare(
                            'UPDATE bots SET state = COALESCE((SELECT status FROM room_status r WHERE r.entity_id = bots.id), state) ' +
                                'WHERE EXISTS (SELECT 1 FROM room_status r WHERE r.entity_id = bots.id)',
                        )
                        .run().changes,
                );
                rt.db.exec('DROP TABLE room_status');
            }
            /*
             * 身份行归一（u238 的尾巴）：079 只给换过名的 bot 补身份行，`bot-global` 这类
             * 没换名的还留着 077 时代写的 `type = 'bot'` —— 与新口径（type 描述「哪种领域」）不一致。
             */
            const fixed = Number(
                rt.db
                    .prepare(
                        "UPDATE entities SET type = (SELECT b.type FROM bots b WHERE b.id = entities.id) " +
                            "WHERE entities.type = 'bot' AND EXISTS (SELECT 1 FROM bots b WHERE b.id = entities.id)",
                    )
                    .run().changes,
            );
            rt.log(`bot-state：搬 ${String(moved)} 行房间状态；身份行归一 ${String(fixed)} 行；room_status 已删`);
        });
    },
};
