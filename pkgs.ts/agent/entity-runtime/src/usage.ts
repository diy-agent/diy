// usage.ts —— 用量花费的聚合查询（看板 / 命令出口 / 面板共用**同一份数**）。
//
// 为什么单独一个文件、只做聚合：`cost` 的正确性已经在写库时定死了（session 收尾按当时价
// 算好落 turn_settlements）。这里再算一遍「从 usage 推钱」就会有两份口径 —— 所以这里
// **只读 cost 列**，不重新计价；没有 cost 的轮（老数据 / 无价目）单列 `unpricedTurns`，
// 不当 0（否则总额静默少算，而少算的钱没人会来纠正）。
//
// 分桶维度：天（本地时区）/ 模型 / 房间 / bot。天用 `ended_at` 而不是 started_at ——
// 一轮跨零点时记在收尾那天，与「这一轮花了多少钱」的直觉一致。
//
// ⚠️ 「有 usage 但没有 cacheReadTokens」的轮次：**cost 已经是 NULL**（2026-11-30 用户裁）。
// 老采集没有缓存桶，缓存读会按普通输入价算 → 金额偏高一个量级。这种轮只计 token
// （token 数是真的）与 `unpricedTurns`，不参与金额合计 —— 否则统计出来的总额自带偏差。

import type { DatabaseSync } from 'node:sqlite';

export type UsageGroup = 'day' | 'model' | 'room' | 'bot';

export interface UsageBucket {
    /** 桶名：`2026-11-30` / `deepseek-v4.1-flash` / 房间 id / bot id / `total` */
    key: string;
    /** 有价轮次金额之和（USD） */
    cost: number;
    /** 轮次数（含无价的） */
    turns: number;
    /** 其中没有金额的轮数 */
    unpricedTurns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}

export interface UsageSummary {
    groupBy: UsageGroup;
    from?: number;
    to?: number;
    /** 与 where 同范围的合计（`key = 'total'`） */
    total: UsageBucket;
    buckets: UsageBucket[];
}

export interface UsageQuery {
    /** 起点（含），epoch 毫秒 */
    from?: number;
    /** 终点（不含），epoch 毫秒 */
    to?: number;
    groupBy?: UsageGroup;
}

/** 天按**本地时区**切：用户看的是「今天花了多少」，不是 UTC 的今天。 */
const KEY_EXPR: Record<UsageGroup, string> = {
    day: "date(ended_at / 1000, 'unixepoch', 'localtime')",
    model: "coalesce(json_extract(pricing, '$.modelId'), '(未定价)')",
    room: 'entity_id',
    bot: 'bot_id',
};

const TOKEN_SUMS =
    "coalesce(sum(json_extract(usage, '$.inputTokens')), 0) AS input_tokens, " +
    "coalesce(sum(json_extract(usage, '$.outputTokens')), 0) AS output_tokens, " +
    "coalesce(sum(json_extract(usage, '$.cacheReadTokens')), 0) AS cache_read, " +
    "coalesce(sum(json_extract(usage, '$.cacheWriteTokens')), 0) AS cache_write";

interface Row {
    key: string;
    cost: number | null;
    turns: number;
    unpriced: number;
    input_tokens: number;
    output_tokens: number;
    cache_read: number;
    cache_write: number;
}

function bucketOf(row: Row): UsageBucket {
    return {
        key: String(row.key),
        cost: Number(row.cost ?? 0),
        turns: Number(row.turns),
        unpricedTurns: Number(row.unpriced),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
        cacheReadTokens: Number(row.cache_read),
        cacheWriteTokens: Number(row.cache_write),
    };
}

/**
 * 汇总某个时间范围内的用量花费。
 *
 * 没跑过任何轮 → `buckets: []`、`total.turns = 0`（与「有轮但没价」区分开：
 * 后者 `turns > 0 && unpricedTurns === turns`）。
 */
export function usageSummary(db: DatabaseSync, query: UsageQuery = {}): UsageSummary {
    const groupBy = query.groupBy ?? 'day';
    const where = ['ended_at IS NOT NULL'];
    const params: number[] = [];
    if (query.from !== undefined) {
        where.push('ended_at >= ?');
        params.push(query.from);
    }
    if (query.to !== undefined) {
        where.push('ended_at < ?');
        params.push(query.to);
    }
    const whereSql = where.join(' AND ');

    const rows = db
        .prepare(
            `SELECT ${KEY_EXPR[groupBy]} AS key, ` +
                'coalesce(sum(cost), 0) AS cost, count(*) AS turns, ' +
                'sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unpriced, ' +
                `${TOKEN_SUMS} ` +
                `FROM turn_settlements WHERE ${whereSql} GROUP BY key ORDER BY cost DESC`,
        )
        .all(...params) as unknown as Row[];

    const totalRow = db
        .prepare(
            `SELECT 'total' AS key, coalesce(sum(cost), 0) AS cost, count(*) AS turns, ` +
                'sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unpriced, ' +
                `${TOKEN_SUMS} ` +
                `FROM turn_settlements WHERE ${whereSql}`,
        )
        .get(...params) as unknown as Row;

    return {
        groupBy,
        ...(query.from === undefined ? {} : { from: query.from }),
        ...(query.to === undefined ? {} : { to: query.to }),
        total: bucketOf(totalRow),
        buckets: rows.map(bucketOf),
    };
}
