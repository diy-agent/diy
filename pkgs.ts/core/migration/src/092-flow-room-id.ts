import type { Migration } from './types.js';

/**
 * 会话 id **就是** run id：把存量的 `fl-xxx-room` 改名成 `fl-xxx`。
 *
 * ## 为什么
 *
 * 2026-12-11 用户：「继续精简 bot，消除 room」。room 不是一个独立实体，它只是**域实体的会话面**：
 * task 房的 id 早就等于 task id、project 房等于 project id，只有工作流房在启动时多拼了一截
 * `-room`（`flow.ts` 的 `roomId = \`${runId}-room\``）。那一截让「房」看起来自成一体 ——
 * 界面上要 `/workflow/<runId>` 与房 id 两张地址、库里要两边对得上、读代码时要心算去后缀。
 *
 * 改名之后：一个 run 只有**一个 id**，它既是 run 也是它的会话。
 *
 * ## 怎么搬
 *
 * 把所有 `entities.id like '%-room'` 的行（生产 14 条，全是 workflow）去掉后缀，并把引用它的
 * 列一起换：`entity_items` / `deliveries` / `entity_read` / `turns` / `asks` / `artifacts` /
 * `room_entries_v0`（已退役的留档表）的 `entity_id`、`flow_runs.room_id`。
 *
 * 会话文件名（`sessions/<bot>.jsonl`）不动 —— 它按 **bot id** 命名，与房 id 无关（一房一 bot 之后
 * bot id = 域 id，本来就不带 `-room`）。
 *
 * 目标 id 已存在时**跳过该条**（宁可留着旧 id，也不撞主键把两条 run 的数据搅在一起）。
 */
export const migration: Migration = {
    id: 'flow-room-id',
    title: '工作流房的 id = run id（去掉 -room 后缀）',
    plan: {
        from: '工作流房 id `fl-xxx-room`（多一截后缀，与 run id 两套地址）',
        to: '`fl-xxx`：一个 run 一个 id，它既是 run 也是它的会话',
        note: '引用列一起换（entity_items / deliveries / entity_read / turns / asks / artifacts / flow_runs.room_id）；目标 id 已存在时跳过',
        detail: (rt): string => {
            if (!rt.hasTable('entities')) return '没有 entities 表';
            const row = rt.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id LIKE '%-room'").get() as {
                n: number;
            };
            return `${String(row.n)} 个实体要去后缀`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('entities')) return true;
        const row = rt.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id LIKE '%-room'").get() as { n: number };
        return row.n === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('entities')) return;
        const rows = rt.db.prepare("SELECT id, type, created_at FROM entities WHERE id LIKE '%-room'").all() as Array<{
            id: string;
            type: string;
            created_at: number;
        }>;
        if (rows.length === 0) return;
        /*
         * 改的是**主键**，而 6 处外键指着它（`entity_items` / `deliveries` / `events.subject` /
         * `turns` / `asks` / `entity_links`）—— 直接 UPDATE 主键必然撞 FK（实测：事务内
         * `PRAGMA foreign_keys=OFF` 是空操作，079 那次把 tasks 整表清空了）。
         *
         * 所以走「**先建新行、再把引用搬过去、最后删旧行**」：任何一刻外键都指着一个存在的行，
         * 不靠 pragma、也不靠延迟检查。删旧行时已经没人指着它，级联不会带走任何东西。
         */
        const refColumns: Array<{ table: string; column: string }> = [
            { table: 'entity_items', column: 'entity_id' },
            { table: 'deliveries', column: 'entity_id' },
            { table: 'entity_read', column: 'entity_id' },
            { table: 'turns', column: 'entity_id' },
            { table: 'asks', column: 'entity_id' },
            { table: 'artifacts', column: 'entity_id' },
            { table: 'room_entries_v0', column: 'entity_id' },
            { table: 'events', column: 'subject' },
            { table: 'events', column: 'actor' },
            { table: 'entity_links', column: 'from_id' },
            { table: 'entity_links', column: 'to_id' },
        ];
        rt.transaction(() => {
            let renamed = 0;
            let skipped = 0;
            for (const row of rows) {
                const next = row.id.slice(0, -'-room'.length);
                if (next === '') continue;
                if (rt.db.prepare('SELECT 1 FROM entities WHERE id = ?').get(next) !== undefined) {
                    skipped += 1;
                    continue;
                }
                rt.db.prepare('INSERT INTO entities (id, type, created_at) VALUES (?,?,?)').run(
                    next,
                    row.type,
                    row.created_at,
                );
                for (const { table, column } of refColumns) {
                    if (!rt.hasTable(table) || !rt.columns(table).has(column)) continue;
                    rt.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(next, row.id);
                }
                if (rt.hasTable('flow_runs') && rt.columns('flow_runs').has('room_id')) {
                    rt.db.prepare('UPDATE flow_runs SET room_id = ? WHERE room_id = ?').run(next, row.id);
                }
                rt.db.prepare('DELETE FROM entities WHERE id = ?').run(row.id);
                renamed += 1;
            }
            /*
             * 还有一类**孤儿引用**：实体行早就没了（run 被删），但条目 / 投递还留着旧 id
             * （生产 11 条 items 挂在 `fl-01a25454-room` 上）。它们不会被上面的循环碰到，
             * 留着就是「新命名里独一份的旧后缀」—— 一并去掉后缀，让全库只剩一种写法。
             * 不删这些行：它们是历史数据，删不删是另一件事（自检会报 orphan，人再拍板）。
             */
            let leftovers = 0;
            for (const { table, column } of refColumns) {
                if (!rt.hasTable(table) || !rt.columns(table).has(column)) continue;
                const result = rt.db
                    .prepare(
                        `UPDATE ${table} SET ${column} = substr(${column}, 1, length(${column}) - 5)
                         WHERE ${column} LIKE '%-room'
                           AND NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = ${table}.${column})`,
                    )
                    .run();
                leftovers += Number(result.changes);
            }
            rt.log(
                `flow-room-id：改名 ${String(renamed)} 个，跳过 ${String(skipped)} 个（目标 id 已存在）；` +
                    `孤儿引用去后缀 ${String(leftovers)} 行`,
            );
        });
    },
};
