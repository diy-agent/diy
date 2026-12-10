import type { Migration } from './types.js';

/**
 * 给 `events` 补**房内序号**（2026-12-10，重构步 A）。
 *
 * ## 为什么需要
 *
 * `events.seq` 是全局 rowid（跨房共享一个序列），而「这间房里谁先谁后」只能按房算 ——
 * `saved.logSeqs` / `hasInContext(room, seq)` 要的正是后者。今天这个号只存在于
 * `room_entries.seq`（一张正在降级的投影表），于是同一个问题有两个答案，谁都可能晚一拍。
 *
 * 事件流自己持有一个房内号之后，会话只要一套号就能回答「我读到哪了」。
 *
 * ## 回填
 *
 * 按 `(subject, seq)` 顺序给每房从 1 编号。判据：每房 `room_seq` 连续、`MAX(room_seq)` 等于该房事件数。
 */
export const migration: Migration = {
    id: 'events-room-seq',
    title: 'events 补房内序号（room_seq）',
    plan: {
        from: '`events.seq` 是全局 rowid，房内先后只能靠推断',
        to: '每房一套从 1 递增的 `room_seq`（与 room_entries 各自的号暂时并存）',
        note: '只加列 + 回填；写端统一走 store 的 insertEvent（分号器 MAX+1）',
        rows: (rt): number => {
            if (!rt.hasTable('events')) return -1;
            if (!rt.columns('events').has('room_seq')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM events WHERE room_seq = 0').get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('events')) return '这个库没有 events';
            const all = rt.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number };
            const subjects = rt.db.prepare('SELECT COUNT(DISTINCT subject) AS n FROM events').get() as { n: number };
            return `${String(all.n)} 条事件、${String(subjects.n)} 个领域要编号`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('events')) return true;
        if (!rt.columns('events').has('room_seq')) return false;
        const row = rt.db.prepare('SELECT COUNT(*) AS n FROM events WHERE room_seq = 0').get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('events')) return;

        rt.transaction(() => {
            if (!rt.columns('events').has('room_seq')) {
                rt.db.exec('ALTER TABLE events ADD COLUMN room_seq INTEGER NOT NULL DEFAULT 0');
            }
            /*
             * 回填用**相关子查询**数「同一房、不大于自己的条数」—— 8k 行量级一次跑完（实测毫秒级）。
             * 不用窗口函数是为了老 sqlite 也能跑（`ROW_NUMBER()` 要 3.25+，而 `INSERT OR IGNORE` 那套
             * 写法我们已经在别处踩过版本坑）。
             */
            const row = rt.db
                .prepare('UPDATE events SET room_seq = (SELECT COUNT(*) FROM events e2 WHERE e2.subject = events.subject AND e2.seq <= events.seq) WHERE room_seq = 0')
                .run();
            rt.db.exec('CREATE INDEX IF NOT EXISTS events_subject_room_seq ON events(subject, room_seq)');
            rt.log(`events.room_seq 回填：${String(row.changes)} 条`);
        });
    },
};
