import type { Migration } from './types.js';

/**
 * `bots.deleted_at` —— bot 的软删除位（2026-12-06，u184）。
 *
 * ## 为什么需要它
 *
 * 用户 2026-12-06 报的故障（`fl-01a24a6c`）：spec 推送把 `pr` + `merge` 合成 `pr-merge` 之后，
 * 阶段表换了、bot 表没换，于是当前阶段 `pr-merge` 在 `run.bots` 里找不到 bot，`launch()` 静默返回，
 * run 永远停在 `running` 而没有人干活。
 *
 * 修这个问题时用户明确要求：「如果删了 node，但 bot 还留在 room，也不对。bot 应该被软删除，
 * 即不再 room 里出现，也许恢复的时候还能用得上。」
 *
 * 所以删除必须是**软删**：打时间戳、从房间成员里移出，但记录留着 —— 把阶段加回来时能复用同一个 bot，
 * 它的 session 历史（那是按 botId 索引的）也不会跟着断。
 *
 * ## 为什么 NULL 而不是 0
 *
 * `NULL` = 活着。用 0 的话「1970 年删的」和「没删」要靠 `> 0` 判断，而 SQL 里 `!= 0` 对 NULL
 * 是 unknown，任何一处忘了写 `IS NULL` 都会把死 bot 当成活的。NULL 语义原生支持 `IS NULL`。
 *
 * ## 谁要跟着改
 *
 * · `readBots()` —— 默认只读活的（`deleted_at IS NULL`），要读全部得显式要求；
 * · 房间成员 —— 删 bot 时同步移出 `room_members`，否则它还在 @ 列表里；
 * · 反向：阶段加回来时把 `deleted_at` 清掉、重新加回成员。
 */
export const migration: Migration = {
    id: 'bots-soft-delete',
    title: 'bots 加软删除位（spec 删了节点时 bot 退出房间但记录保留）',
    plan: {
        from: 'bot 只能硬删或变成孤儿：删了节点后它仍在房间里、@ 得到、但没有阶段属于它',
        to: 'bot 可以软删（deleted_at 打戳 + 移出房间成员），阶段加回来时还能复用同一个 bot',
        note: '存量 bot 一律 NULL = 活着（不猜谁该删）',
    },
    done: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(bots)').all() as { name?: string }[];
        return cols.some((col) => col.name === 'deleted_at');
    },
    up: (rt) => {
        rt.db.exec(`
            ALTER TABLE bots ADD COLUMN deleted_at INTEGER;
        `);
    },
};
