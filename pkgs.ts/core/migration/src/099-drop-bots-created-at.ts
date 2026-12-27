import type { Migration } from './types.js';

/**
 * 删掉 `bots.created_at`（2026-12-12，u249 c6「每一列都要能指出读端」的收尾）。
 *
 * ## 它是什么
 *
 * 035 之前 `entities`（身份行）带 `created_at`，`bots` 表是 028 建的实体表，
 * 也从身份表继承了这一列 —— 当时用来给「同类型 bot」排个稳定顺序。
 *
 * ## 为什么现在能删（逐条核过读端，2026-12-12）
 *
 * 1. `botsOf()` 把它读成 `BotRow.createdAt`，而**没有任何消费方**：协议里下发的
 *    `Bot` 只有 id / name / color / persona / modelKey，UI 的 `useBotRows` 也不读它
 *    （`rg '\.createdAt'` 在 entity-chat / apps 的 bot 形状里 0 命中）；
 * 2. 唯一一处 SQL 引用是 `readMembers()` 的 `ORDER BY created_at, rowid` ——
 *    而它只是把 `bots.id` 逐行塞进 map（一房一个 bot，每个房间的数组只有一项），
 *    排序结果不参与任何判断；换成 `SELECT id FROM bots` 后结果逐条相同；
 * 3. 迁移侧只有历史迁移在用它搬家（028 / 064 / 077），跑过的库不会再跑。
 *
 * ## 判据
 *
 * 新库建出来没有这一列；老库跑完这里也没有。`bots` 剩下的八列都能指名读端，
 * 清单在 `~/.diy2/docs-archive/plans/2026-12-10-session-model-and-domain-bot.md` §8.5。
 */
export const migration: Migration = {
    id: 'drop-bots-created-at',
    title: '删掉 bots.created_at（零读端：只剩一处不影响结果的排序）',
    plan: {
        from: '`bots.created_at`（身份表时代继承下来的列）',
        to: '不存在；bot 的顺序由 `type, id` 决定（与 `botsOf()` 的 ORDER BY 同口径）',
        note: '`ALTER TABLE … DROP COLUMN`：SQLite 3.35+ 支持，本列无索引、无约束引用',
        rows: (rt) =>
            rt.columns('bots').has('created_at')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number }).n
                : -1,
    },
    done: (rt) => !rt.columns('bots').has('created_at'),
    up: (rt): void => {
        if (!rt.columns('bots').has('created_at')) return;
        rt.transaction(() => {
            rt.db.exec('ALTER TABLE bots DROP COLUMN created_at');
        });
    },
};
