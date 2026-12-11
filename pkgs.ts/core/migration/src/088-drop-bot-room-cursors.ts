import type { Migration } from './types.js';

/**
 * 删掉 `bot_room_cursors`（2026-12-11，u242 ②）。
 *
 * ## 它是什么
 *
 * 2026-12（迁移 035「会话按 bot 拆」）那阵，bot 的「读到哪」单独记在一张表里：
 * `bot_room_cursors(bot_id, room_id, last_seq)`。后来读水位的真源搬进了会话文件
 * （transcript 的 `logSeqs`），运行时代码**一处都不再读写这张表** ——
 * `rg bot_room_cursors` 只剩两个迁移文件（035 建表 / 081 换 bot id）。
 *
 * ## 为什么删
 *
 * 它是「同一件事的第二份」：谁读到哪，今天由会话 journal 的 `logSeqs` +
 * 人的 `entity_read` 两处回答，这张表既不参与读也不参与写，只会在库越铺越厚时
 * 让人误以为「bot 的水位在这里」。
 *
 * ## 判据
 *
 * 生产副本实测 55 行，全是 2026-11/12 的旧值（`last_seq` 是当时的 `entity_items.seq`）；
 * 代码 0 引用。删它不改变任何行为。
 */
export const migration: Migration = {
    id: 'drop-bot-room-cursors',
    title: '删 bot_room_cursors（bot 读水位的旧表，代码已无引用）',
    plan: {
        from: '`bot_room_cursors`：bot 的「读到哪」（迁移 035 建的，代码已不读写）',
        to: '表不存在；水位只看会话 `logSeqs`（bot）与 `entity_read`（人）',
        note: '只删表；不搬数据（历史值早已过期，搬过去只会让水位倒退）',
        detail: (rt): string => {
            if (!rt.hasTable('bot_room_cursors')) return '没有 bot_room_cursors（新库或已删过）';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM bot_room_cursors').get() as { n: number };
            return `${String(row.n)} 行历史水位一起删掉`;
        },
    },
    done: (rt): boolean => !rt.hasTable('bot_room_cursors'),
    up: (rt): void => {
        if (!rt.hasTable('bot_room_cursors')) return;
        rt.transaction(() => {
            rt.db.exec('DROP TABLE bot_room_cursors');
            rt.log('drop-bot-room-cursors：旧水位表已删（真源是会话 logSeqs + entity_read）');
        });
    },
};
