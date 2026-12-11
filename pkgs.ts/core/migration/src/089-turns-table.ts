import type { Migration } from './types.js';

/**
 * 「一轮」合成一张表：`turn_open` + `turn_settlements` → `turns`（2026-12-11，u242 ③）。
 *
 * ## 为什么是一件事
 *
 * 两张表说的都是「某个 bot 的某一轮」：
 *   · `turn_open(entity_id, bot_id, turn, turn_id, at)` —— 开了头还没收尾的轮（一 bot 一行）
 *   · `turn_settlements(entity_id, turn_id, bot_id, …)` —— 收尾时的结算（用量 / 花费 / 结论）
 *
 * 于是「这一轮跑完了吗」要跨表问，而「哪一轮没收尾」还得靠另一张表专门记。
 * 合成 `turns` 之后：`ended_at IS NULL` = 还开着，收尾就是给同一行补字段（UPSERT 已在用）。
 *
 * ## 怎么搬
 *
 * 1. 建 `turns`（形状 = 结算表 + `ended_at` 允许空）
 * 2. 结算行照搬（`ended_at` 有值）
 * 3. `turn_open` 的行搬成「开着」的轮（`started_at = at`、`ended_at` 空）
 * 4. 删掉两张老表；最后建索引（含「一个 bot 同时只有一轮没收尾」的部分唯一索引）
 *
 * 判据：老表不在、`turns` 行数 = 结算数 + 未收尾数；`openTurns()` / `turnSettlements()` /
 * `usageSummary()` 三个读端在生产副本上逐条等于搬家前。
 */
export const migration: Migration = {
    id: 'turns-table',
    title: '轮合成一张表：turn_open + turn_settlements → turns',
    plan: {
        from: '`turn_open`（没收尾的轮）+ `turn_settlements`（收尾的结算）两张',
        to: '`turns`：一行一轮，`ended_at IS NULL` = 还开着',
        note: '只搬不改数据；老表删掉（留档表由调用方决定，这里不留 —— 内容全在 turns）',
        detail: (rt): string => {
            const parts: string[] = [];
            if (rt.hasTable('turn_settlements')) {
                const row = rt.db.prepare('SELECT COUNT(*) AS n FROM turn_settlements').get() as { n: number };
                parts.push(`结算 ${String(row.n)} 行`);
            }
            if (rt.hasTable('turn_open')) {
                const row = rt.db.prepare('SELECT COUNT(*) AS n FROM turn_open').get() as { n: number };
                parts.push(`未收尾 ${String(row.n)} 行`);
            }
            return parts.length === 0 ? '没有老表（已经搬过或新库）' : parts.join(' + ');
        },
    },
    done: (rt): boolean => !rt.hasTable('turn_settlements') && !rt.hasTable('turn_open'),
    up: (rt): void => {
        if (!rt.hasTable('turn_settlements') && !rt.hasTable('turn_open')) return;
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS turns (
                    entity_id TEXT NOT NULL,
                    turn_id TEXT NOT NULL,
                    bot_id TEXT NOT NULL,
                    turn INTEGER NOT NULL,
                    started_at INTEGER,
                    ended_at INTEGER,
                    usage TEXT,
                    model_key TEXT,
                    cost REAL,
                    pricing TEXT,
                    tool_calls INTEGER,
                    reason TEXT,
                    retries TEXT,
                    PRIMARY KEY (entity_id, turn_id, bot_id)
                );
            `);
            let settled = 0;
            if (rt.hasTable('turn_settlements')) {
                const before = rt.db.prepare('SELECT COUNT(*) AS n FROM turn_settlements').get() as { n: number };
                settled = Number(before.n);
                rt.db.exec(`
                    INSERT OR IGNORE INTO turns
                        (entity_id, turn_id, bot_id, turn, started_at, ended_at, usage, model_key, cost, pricing, tool_calls, reason)
                    SELECT entity_id, turn_id, bot_id, turn, started_at, ended_at, usage, model_key, cost, pricing, tool_calls, reason
                      FROM turn_settlements;
                `);
            }
            let open = 0;
            if (rt.hasTable('turn_open')) {
                const before = rt.db.prepare('SELECT COUNT(*) AS n FROM turn_open').get() as { n: number };
                open = Number(before.n);
                // 未收尾的轮：`at` 就是这一轮的开始时刻，结算字段全空
                rt.db.exec(`
                    INSERT OR IGNORE INTO turns (entity_id, turn_id, bot_id, turn, started_at)
                    SELECT entity_id, turn_id, bot_id, turn, at FROM turn_open;
                `);
            }
            if (rt.hasTable('turn_open')) rt.db.exec('DROP TABLE turn_open');
            if (rt.hasTable('turn_settlements')) rt.db.exec('DROP TABLE turn_settlements');
            rt.db.exec(`
                CREATE INDEX IF NOT EXISTS turns_entity ON turns(entity_id, turn);
                CREATE UNIQUE INDEX IF NOT EXISTS turns_open_one ON turns(entity_id, bot_id) WHERE ended_at IS NULL;
            `);
            rt.log(`turns-table：搬 ${String(settled)} 条结算 + ${String(open)} 条未收尾，老表已删`);
        });
    },
};
