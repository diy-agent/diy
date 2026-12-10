import type { Migration } from './types.js';

/**
 * `asks` 表退役 —— 提问的生命周期完全由 `ask.*` 事件承载（2026-12-09，u233 第 4 步）。
 *
 * ## 为什么可以删
 *
 * 前面三步把每一条可能的反驳都堵上了：
 *
 * 1. **双写**（#825 第 1 步）：从那天起每次状态转换都留一条事件，新数据不再只住在表里
 * 2. **回填**（070）：存量 448 行折成 895 条事件
 * 3. **对账**（第 3 步）：`deriveAsks` 折出来的结果与表**逐条相等** ——
 *    真实生产库 56 个房间、450 条提问，**0 条不符**（含 `expired` / `cancelled` 的区分与
 *    「只留最近 50 条已收尾」的截断）
 *
 * 对账不相等就删表，等于凭感觉搬数据。所以这条迁移只在 3 成立之后才有意义。
 *
 * ## 删了之后，「已收尾只留 50 条」怎么保住
 *
 * 旧实现是真删（`pruneAsks(id, 50)`）—— 删了就找不回来。现在改成**读时截断**
 * （`deriveAsks` 里的 `ASK_KEEP_SETTLED`）：事件一条不少地留着，只是不都显示。
 * 行为与以前一致，而数据不再丢 —— 这本身就是这次改造的收益之一。
 *
 * ## 回滚代价（说清楚）
 *
 * 删表不可逆。回滚代码到 064~070 那段会读一张不存在的表 → 提问功能挂掉。
 * 但事件全在，重建表是可以做的（`INSERT ... SELECT` 从事件折回去，即 `deriveAsks` 的
 * SQL 版）。之所以不写那条「重建」迁移：真要回滚，应当先把 071 的记账删掉再说。
 */
export const migration: Migration = {
    id: 'drop-asks-table',
    title: 'asks 表退役：提问完全由 ask.* 事件承载',
    plan: {
        from: '`asks` 表（提问 + 状态机），与 `ask.*` 事件双份',
        to: '只有 `ask.*` 事件；提问状态由 `deriveAsks` 派生',
        note: '删表前必须在真实库上对过账（派生 === 表）；删表后「只留最近 50 条已收尾」改为读时截断',
        rows: (rt): number => {
            if (!rt.hasTable('asks')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM asks').get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('asks')) return '这个库没有 asks 表（已经退役）';
            const asks = rt.db.prepare('SELECT COUNT(*) AS n FROM asks').get() as { n: number };
            const events = rt.hasTable('events')
                ? (rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number })
                : { n: 0 };
            return `${String(asks.n)} 条提问要退役；事件流里已有 ${String(events.n)} 条 ask.* 事件`;
        },
    },
    done: (rt): boolean => !rt.hasTable('asks'),
    up: (rt): void => {
        if (!rt.hasTable('asks')) return;
        /*
         * 删之前最后一道闸：**表里的每条提问都必须在事件流里有 asked**。
         *
         * 070 保证了存量回填，但「迁移跑过」不等于「数据完整」——
         * 万一有人在 070 之后、071 之前手工往表里插过行，删表就把那条提问丢了。
         * 这时**不删表、直接返回**（`done()` 仍是 false，迁移页会一直提示），
         * 而不是抛错拦住整个启动：让人先进得去、看得见提示，再决定怎么补。
         */
        if (rt.hasTable('events')) {
            const missing = rt.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM asks a
                      WHERE NOT EXISTS (
                        SELECT 1 FROM events e
                         WHERE e.subject = a.entity_id
                           AND e.event = 'ask.asked'
                           AND json_extract(e.data, '$.askId') = a.ask_id
                      )`,
                )
                .get() as { n: number };
            if (Number(missing.n) > 0) {
                rt.log(
                    `asks 还不能退役：${String(missing.n)} 条提问在事件流里没有 asked（先跑回填，别删表）`,
                );
                return;
            }
        }
        rt.db.exec('DROP TABLE IF EXISTS asks;');
        rt.log('asks 表已退役（提问完全由 ask.* 事件承载）');
    },
};
