import type { Migration } from './types.js';

/**
 * `turn_settlements.retries` —— 一轮重试了几次、每次为什么（2026-12-06）。
 *
 * ## 为什么落到结算表而不是只发个事件
 *
 * 实时那份走 `StreamEvent.kind === 'retry'`（ephemeral，刷新即失 —— 它是「我马上再来」
 * 的宣告，不是历史）。但**已经重试过**这件事是这一轮的花费与耗时的解释：
 * 「为什么这轮用了 3 分钟」的答案常常就是「它重试了 5 次、每次退避 2~32s」。
 * 结算行要写「重试 2 次」、失败卡要把每次的原因列出来，两者都得在刷新后还查得到。
 *
 * ## 为什么一个 JSON 列而不是 `turn_retries` 表
 *
 * 它与这一轮是 1:N，但 N ≤ 5（`MAX_RETRIES`）且**从不单独查询** —— 永远是「连着这一轮一起读」。
 * 单开一张表要为它多一次 JOIN 和一次删除级联，换不来任何能力。
 * 形状归 `protocol` 的 `TurnRetries`（服务端写、客户端读，同一份定义）。
 *
 * 语义：`NULL` = 迁移前的历史轮次 / 这一轮没重试过。**两者不区分**：
 * 老数据本来就不知道，而「没重试」正是缺省值 —— 回填一个空对象只会让 `used: 0` 冒充事实。
 */
export const migration: Migration = {
    id: 'turn-retries',
    title: 'turn_settlements.retries（这一轮重试了几次、每次为什么）',
    plan: {
        from: '结算表只记结局；重试过程只活在 journal 的 trace 里，界面上看不到',
        to: '每轮一行 JSON：次数 / 上限 / 是否放弃 / 每次的原因与等待时长',
        note: '幂等：列存在就跳过；老行留 NULL（不猜）',
    },
    done: (rt) => {
        const columns = rt.db.prepare("PRAGMA table_info('turn_settlements')").all() as { name: string }[];
        return columns.some((column) => column.name === 'retries');
    },
    up: (rt) => {
        rt.db.exec('ALTER TABLE turn_settlements ADD COLUMN retries TEXT');
    },
};
