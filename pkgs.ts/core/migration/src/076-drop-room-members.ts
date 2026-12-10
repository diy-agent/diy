import type { Migration } from './types.js';

/**
 * 删掉 `room_members`（2026-12-10，u235 步 D）。
 *
 * ## 为什么这张表不该存在
 *
 * 「谁在这个房里」是**派生**的：一个领域一个 bot（`bots.domain_type + domain_id`），
 * 宿主再按类型把名单算出来（`membersOf`）。`room_members` 只是那份派生结果的拷贝 ——
 * 而每多存一份，就多一处「忘了同步」：历史上的「幽灵成员」「@ 不出来」「成员重复导致进程起不来」
 * 全是它的现场记录（059 / 2026-12-05 / #781）。
 *
 * 用户 2026-12-10 的口径：「room 白板化」—— 不保留独立表，只保留「可对话的领域实体」这个概念。
 *
 * ## 存量
 *
 * 生产实测 91 行、全部是单成员，且每行的 `bot_id` 都能在 `bots.domain_id` 里找到对应关系 ——
 * 删掉没有任何信息损失。老库里那批 `bot_id` 还是 profile id 的行，064 已经先改写过了；
 * 即使有漏，删表之后也不会再有人读它。
 *
 * ## 判据
 *
 * - 表消失
 * - `bots.domain_id` 仍然能回答「这个房里是谁」（实测：91 个成员 ↔ 83 个 domain 非空的 bot）
 */
export const migration: Migration = {
    id: 'drop-room-members',
    title: '删 room_members —— 成员从 bots.domain_id 派生',
    plan: {
        from: '`room_members` 是成员关系的拷贝表（派生结果的第二份）',
        to: '只靠 `bots.domain_id` 派生；工作流房的名单由宿主按 `flow_runs` 现拼',
        note: 'DROP TABLE，不可逆；存量 91 行全是单成员且都能对上 bots，无信息损失',
        rows: (rt): number => {
            if (!rt.hasTable('room_members')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM room_members').get() as { n: number };
            return Number(row.n);
        },
    },
    done: (rt): boolean => !rt.hasTable('room_members'),
    up: (rt): void => {
        if (!rt.hasTable('room_members')) return;
        /*
         * 删之前把「对不上的成员」数出来念一句：那是真正会丢信息的行
         * （老库里有、但 `bots` 里没有这个 bot）。数完照删 —— 保留一张全是悬空引用的表
         * 只会让读端继续读到空成员。
         */
        const orphan = rt.db
            .prepare(
                'SELECT COUNT(*) AS n FROM room_members m LEFT JOIN bots b ON b.id = m.bot_id WHERE b.id IS NULL',
            )
            .get() as { n: number };
        const rows = rt.db.prepare('SELECT COUNT(*) AS n FROM room_members').get() as { n: number };
        rt.db.exec('DROP TABLE room_members');
        rt.log(
            `room_members 已删：${String(rows.n)} 行（其中 ${String(orphan.n)} 行指向已不存在的 bot）` +
                '，成员改由 bots.domain_id 派生',
        );
    },
};
