import type { Migration } from './types.js';

/**
 * 079 漏掉的 bot id 引用：把**其余几张表**里的老 id 也换掉（2026-12-10，u238 收口）。
 *
 * ## 为什么还有这一条
 *
 * 079 `bot-parent` 只重写了四类引用（条目 JSON、事件 data、投递、工作流 JSON）+ 会话文件名。
 * 但在生产库上把**每张表每列**扫了一遍 `bot-<uuid>`，发现还漏着：
 *
 * | 位置 | 性质 |
 * |---|---|
 * | `turn_settlements.bot_id` | 每轮结算行按 bot 关联 —— 不换就再也对不上那一轮的结算 |
 * | `room_entries.entry`（JSON 文本） | 公共日志里的结论条目带 `botId` —— 时间线按它认人 |
 * | `bot_room_cursors.bot_id` | 读水位 —— 不换就丢了「读到哪」 |
 * | `turn_open.bot_id` | 未收尾轮标记 —— 不换就认不出「哪一轮没跑完」 |
 * | `entity_items.item` 剩余、`task_units.plan`、`flow_runs.history` | 正文里提到的真 id |
 *
 * ## 映射怎么来
 *
 * 079 之后老 id 与领域 id 的关系是**纯前缀**：`bot-<X>` ↔ `<X>`（82/83 个 bot 本来就叫
 * `bot-<domain_id>`）。所以判据写死成「前缀能在 `bots` 表里找到该 id 才换」——
 * 找不到的（那批 bot 早删了）原样保留，不猜。
 *
 * ## 冲突怎么办
 *
 * 三张表的主键里都含 bot_id，换 id 后可能与**已经存在的行**撞主键（迁移后新写的行就是新 id）：
 * - `turn_settlements` / `turn_open`：撞了就丢老行（新行是迁移后的事实，更可信）
 * - `bot_room_cursors`：撞了取 `MAX(last_seq)` 合并（水位只前进）
 */
export const migration: Migration = {
    id: 'bot-id-refs',
    title: '其余表里的老 bot id 也换掉（079 的收口）',
    plan: {
        from: '`turn_settlements` / `room_entries` / `bot_room_cursors` / `turn_open` 里还是 `bot-<uuid>`',
        to: '与 079 同口径：`bot-<X>` → `<X>`（X 在 bots 表里才算）',
        note: '主键冲突的丢老行 / 水位取 MAX；找不到目标的原样保留',
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots';
            const count = (table: string, column: string): number => {
                if (!rt.hasTable(table)) return 0;
                const row = rt.db
                    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE 'bot-%'`)
                    .get() as { n: number };
                return Number(row.n);
            };
            return [
                `结算 ${String(count('turn_settlements', 'bot_id'))}`,
                `公共日志 ${String(count('room_entries', 'entry'))}`,
                `水位 ${String(count('bot_room_cursors', 'bot_id'))}`,
                `未收尾轮 ${String(count('turn_open', 'bot_id'))}`,
            ].join(' / ');
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('bots')) return true;
        const left = (table: string, column: string): number => {
            if (!rt.hasTable(table)) return 0;
            const row = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM ${table} t WHERE t.${column} LIKE 'bot-%' ` +
                        `AND EXISTS (SELECT 1 FROM bots b WHERE b.id = substr(t.${column}, 5))`,
                )
                .get() as { n: number };
            return Number(row.n);
        };
        return (
            left('turn_settlements', 'bot_id') === 0 &&
            left('bot_room_cursors', 'bot_id') === 0 &&
            left('turn_open', 'bot_id') === 0
        );
    },
    up: (rt): void => {
        if (!rt.hasTable('bots')) return;
        rt.transaction(() => {
            const known = new Set(
                (rt.db.prepare('SELECT id FROM bots').all() as Array<{ id: string }>).map((row) => row.id),
            );
            /** `bot-<X>` → `<X>`（X 必须是现存 bot；正文里的词不动） */
            const rewriteText = (text: string | null): string | null => {
                if (text === null) return null;
                return text.replace(/bot-[0-9a-z][0-9a-z:._-]*/g, (found) => {
                    const stripped = found.slice(4);
                    return known.has(stripped) ? stripped : found;
                });
            };

            /*
             * ① 主键含 bot_id 的两张表：撞主键的老行直接丢（迁移后新写的行才是当前事实）。
             *    逐行做，不用一条 UPDATE ... NOT EXISTS —— 那种写法在 SQLite 里要写两次自连接，
             *    出错也看不清哪一行。
             */
            const rebindByKey = (table: string, keyCols: string[]): number => {
                if (!rt.hasTable(table)) return 0;
                const rows = rt.db
                    .prepare(`SELECT rowid AS rid, bot_id, ${keyCols.join(', ')} FROM ${table} WHERE bot_id LIKE 'bot-%'`)
                    .all() as Array<Record<string, unknown>>;
                const existsSql =
                    `SELECT 1 AS x FROM ${table} WHERE bot_id = ? AND ` +
                    keyCols.map((col) => `${col} = ?`).join(' AND ');
                const update = rt.db.prepare(`UPDATE ${table} SET bot_id = ? WHERE rowid = ?`);
                const drop = rt.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
                let changed = 0;
                for (const row of rows) {
                    const oldId = String(row['bot_id']);
                    const next = oldId.slice(4);
                    if (!known.has(next)) continue;
                    const keyValues = keyCols.map((col) => row[col] as string | number);
                    const taken = rt.db.prepare(existsSql).get(next, ...keyValues) !== undefined;
                    if (taken) drop.run(Number(row['rid']));
                    else update.run(next, Number(row['rid']));
                    changed += 1;
                }
                return changed;
            };
            const settlements = rebindByKey('turn_settlements', ['entity_id', 'turn_id']);
            const turnOpen = rebindByKey('turn_open', ['entity_id']);

            /*
             * ② 读水位：撞了就取 MAX(last_seq) —— 水位只前进，丢了会让那个房重新「未读」。
             */
            let cursors = 0;
            if (rt.hasTable('bot_room_cursors')) {
                const rows = rt.db
                    .prepare("SELECT bot_id, room_id, last_seq, updated_at FROM bot_room_cursors WHERE bot_id LIKE 'bot-%'")
                    .all() as Array<{ bot_id: string; room_id: string; last_seq: number; updated_at: number }>;
                const upsert = rt.db.prepare(
                    'INSERT INTO bot_room_cursors (bot_id, room_id, last_seq, updated_at) VALUES (?,?,?,?) ' +
                        'ON CONFLICT(bot_id, room_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), ' +
                        'updated_at = MAX(updated_at, excluded.updated_at)',
                );
                const drop = rt.db.prepare('DELETE FROM bot_room_cursors WHERE bot_id = ? AND room_id = ?');
                for (const row of rows) {
                    const next = row.bot_id.slice(4);
                    if (!known.has(next)) continue;
                    upsert.run(next, row.room_id, row.last_seq, row.updated_at);
                    drop.run(row.bot_id, row.room_id);
                    cursors += 1;
                }
            }

            /*
             * ③ 纯文本：公共日志条目、条目正文、账本方案、工作流历史。只换「前缀查得到」的 id。
             */
            const rewriteColumn = (table: string, column: string): number => {
                if (!rt.hasTable(table) || !rt.columns(table).has(column)) return 0;
                /*
                 * 只按 **rowid** 更新 —— 不能用 `seq` 当键。
                 *
                 * `room_entries.seq` 是**每个房间各自从 1 数**的：拿它当 WHERE 条件，
                 * `UPDATE ... WHERE seq = 1` 会把所有房间的第 1 条一起改掉。
                 * 2026-12-10 实测（生产副本）：5224 行被邻居房间的内容覆盖 —— 一个 migraton
                 * 把日志写花了。`entity_items.seq` 恰好是全局自增主键（rowid 同值），
                 * 所以统一用 rowid 既对又简单。
                 */
                const rows = rt.db
                    .prepare(`SELECT rowid AS key, ${column} AS value FROM ${table} WHERE ${column} LIKE '%bot-%'`)
                    .all() as Array<{ key: number; value: string }>;
                const update = rt.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
                let changed = 0;
                for (const row of rows) {
                    const next = rewriteText(row.value);
                    if (next === null || next === row.value) continue;
                    update.run(next, row.key);
                    changed += 1;
                }
                return changed;
            };
            const entries = rewriteColumn('room_entries', 'entry');
            const items = rewriteColumn('entity_items', 'item');
            const plans = rewriteColumn('task_units', 'plan');
            const histories = rewriteColumn('flow_runs', 'history');

            rt.log(
                `bot-id-refs：结算 ${String(settlements)} / 未收尾轮 ${String(turnOpen)} / 水位 ${String(cursors)} / ` +
                    `公共日志 ${String(entries)} / 条目 ${String(items)} / 账本方案 ${String(plans)} / 工作流历史 ${String(histories)}`,
            );
        });
    },
};
