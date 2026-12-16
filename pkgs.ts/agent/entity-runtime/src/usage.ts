// usage.ts —— 用量花费的聚合查询（看板 / 命令出口 / 面板共用**同一份数**）。
//
// 为什么单独一个文件、只做聚合：`cost` 的正确性已经在写库时定死了（session 收尾按当时价
// 算好落 turn_settlements）。这里再算一遍「从 usage 推钱」就会有两份口径 —— 所以金额
// **只读 cost 列**，不重新计价。
//
// 但**按桶拆钱**必须重算：库里只存了总额，没人存「输入花了多少 / 缓存读花了多少」。
// 拆法照搬 `costOf` 的公式（provider/cost/index.ts）：三桶互不相交（inputTokens 含读写），
// 价从**写库时的 pricing 快照**取（rates + multiplier.factor），不是拿今天的价去重算历史。
// 没有 pricing 的轮（无价）四个桶花费都是 0，只计 token 与 `unpricedTurns`。
//
// 分桶维度：天（本地时区）/ 模型 / 房间 / bot。天用 `ended_at` 而不是 started_at ——
// 一轮跨零点时记在收尾那天，与「这一轮花了多少钱」的直觉一致。
//
// ⚠️ 「有 usage 但没有 cacheReadTokens」的轮次：**cost 已经是 NULL**（2026-11-30 用户裁）。
// 老采集没有缓存桶，缓存读会按普通输入价算 → 金额偏高一个量级。这种轮只计 token
// （token 数是真的）与 `unpricedTurns`，不参与金额合计 —— 否则统计出来的总额自带偏差。

import type { DatabaseSync } from 'node:sqlite';

export type UsageGroup = 'day' | 'model' | 'chat' | 'bot';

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
    /** 按 pricing 快照拆出来的四桶金额（无 pricing 的轮记 0，不进合计差异） */
    inputCost: number;
    outputCost: number;
    cacheReadCost: number;
    cacheWriteCost: number;
    /**
     * 所属房间（**只有 bot 维度有**）：一个 bot 可能出现在多个房间（老 profile id），
     * 取它最近出现的那间，够看板「这钱是在哪花的」用。
     */
    chatId?: string;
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
    /**
     * 只看这一个房间（`turn_settlements.entity_id`）。
     *
     * 为什么需要它（2026-12-08 用户报「bot 的消费统计有问题」）：`groupBy: 'bot'` 是
     * **全实例**按 bot 合，而一个 bot id 会出现在**多个房间**（任务房的主 bot 会被借到
     * 它名下每个工作流房里跑）。于是工作流页右栏名册拿到的那个数，其实是「这个 bot 在所有
     * 房间的总花费」——实测主 bot 在 fl-01a25142 名下显示 $14.5，而那 358 轮里只有 4 轮发生在
     * 工作流房。按房间收窄才能答「**这个 run** 花了多少」。
     */
    chatId?: string;
    groupBy?: UsageGroup;
}

/** 天按**本地时区**切：用户看的是「今天花了多少」，不是 UTC 的今天。 */
const KEY_EXPR: Record<UsageGroup, string> = {
    day: "date(ended_at / 1000, 'unixepoch', 'localtime')",
    model: "coalesce(json_extract(pricing, '$.modelId'), '(未定价)')",
    chat: 'entity_id',
    bot: 'bot_id',
};

const TOKEN_SUMS =
    "coalesce(sum(json_extract(usage, '$.inputTokens')), 0) AS input_tokens, " +
    "coalesce(sum(json_extract(usage, '$.outputTokens')), 0) AS output_tokens, " +
    "coalesce(sum(json_extract(usage, '$.cacheReadTokens')), 0) AS cache_read, " +
    "coalesce(sum(json_extract(usage, '$.cacheWriteTokens')), 0) AS cache_write";

/** pricing 里的倍率；没有快照的行按 1（但那种行 cost 也是 NULL，拆出来的钱不会进合计） */
const FACTOR = "coalesce(json_extract(pricing, '$.multiplier.factor'), 1)";

/**
 * 四桶金额之和（USD，/1e6 在最后统一除）。
 *
 * 与 `costOf` 同一套公式：输入桶先扣掉读写（三桶互不相交）；cacheWrite 没价时回退 input 价。
 */
const BUCKET_COST_SUMS =
    // 输入：(inputTokens - cacheRead - cacheWrite) × input 价 × factor
    'coalesce(sum(' +
    `max(0, coalesce(json_extract(usage, '$.inputTokens'), 0) ` +
    `- coalesce(json_extract(usage, '$.cacheReadTokens'), 0) ` +
    `- coalesce(json_extract(usage, '$.cacheWriteTokens'), 0)) ` +
    `* coalesce(json_extract(pricing, '$.rates.input'), 0) * ${FACTOR}), 0) / 1000000.0 AS input_cost, ` +
    // 输出：outputTokens × output 价 × factor
    'coalesce(sum(' +
    "coalesce(json_extract(usage, '$.outputTokens'), 0) " +
    `* coalesce(json_extract(pricing, '$.rates.output'), 0) * ${FACTOR}), 0) / 1000000.0 AS output_cost, ` +
    // 缓存读：cacheReadTokens × (cacheRead 价 ?? input 价) × factor
    'coalesce(sum(' +
    "coalesce(json_extract(usage, '$.cacheReadTokens'), 0) " +
    `* coalesce(json_extract(pricing, '$.rates.cacheRead'), json_extract(pricing, '$.rates.input'), 0) * ${FACTOR}), 0) / 1000000.0 AS cache_read_cost, ` +
    // 缓存写：cacheWriteTokens × (cacheWrite 价 ?? input 价) × factor（与 costOf 的回退一致）
    'coalesce(sum(' +
    "coalesce(json_extract(usage, '$.cacheWriteTokens'), 0) " +
    `* coalesce(json_extract(pricing, '$.rates.cacheWrite'), json_extract(pricing, '$.rates.input'), 0) * ${FACTOR}), 0) / 1000000.0 AS cache_write_cost`;

interface Row {
    key: string;
    cost: number | null;
    turns: number;
    unpriced: number;
    input_tokens: number;
    output_tokens: number;
    cache_read: number;
    cache_write: number;
    input_cost: number;
    output_cost: number;
    cache_read_cost: number;
    cache_write_cost: number;
    conversation_id?: string | null;
}

function bucketOf(row: Row, withChat: boolean): UsageBucket {
    return {
        key: String(row.key),
        cost: Number(row.cost ?? 0),
        turns: Number(row.turns),
        unpricedTurns: Number(row.unpriced),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
        cacheReadTokens: Number(row.cache_read),
        cacheWriteTokens: Number(row.cache_write),
        inputCost: Number(row.input_cost ?? 0),
        outputCost: Number(row.output_cost ?? 0),
        cacheReadCost: Number(row.cache_read_cost ?? 0),
        cacheWriteCost: Number(row.cache_write_cost ?? 0),
        ...(withChat && row.conversation_id !== null && row.conversation_id !== undefined
            ? { chatId: String(row.conversation_id) }
            : {}),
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
    // 时间范围是数字、`chatId` 是字符串 —— 都进同一组占位符，所以类型是两者的联合
    const params: Array<number | string> = [];
    if (query.from !== undefined) {
        where.push('ended_at >= ?');
        params.push(query.from);
    }
    if (query.to !== undefined) {
        where.push('ended_at < ?');
        params.push(query.to);
    }
    if (query.chatId !== undefined) {
        where.push('entity_id = ?');
        params.push(query.chatId);
    }
    const whereSql = where.join(' AND ');

    // bot 维度多带一列「最近出现的房间」；其它维度不带（`NULL AS conversation_id` 保持列数一致）
    const chatExpr = groupBy === 'bot' ? 'max(entity_id) AS conversation_id' : 'NULL AS conversation_id';

    const rows = db
        .prepare(
            `SELECT ${KEY_EXPR[groupBy]} AS key, ` +
                'coalesce(sum(cost), 0) AS cost, count(*) AS turns, ' +
                'sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unpriced, ' +
                `${TOKEN_SUMS}, ${BUCKET_COST_SUMS}, ${chatExpr} ` +
                `FROM agent_turns WHERE ${whereSql} GROUP BY key ORDER BY cost DESC`,
        )
        .all(...params) as unknown as Row[];

    const totalRow = db
        .prepare(
            `SELECT 'total' AS key, coalesce(sum(cost), 0) AS cost, count(*) AS turns, ` +
                'sum(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unpriced, ' +
                `${TOKEN_SUMS}, ${BUCKET_COST_SUMS}, NULL AS conversation_id ` +
                `FROM agent_turns WHERE ${whereSql}`,
        )
        .get(...params) as unknown as Row;

    return {
        groupBy,
        ...(query.from === undefined ? {} : { from: query.from }),
        ...(query.to === undefined ? {} : { to: query.to }),
        total: bucketOf(totalRow, false),
        buckets: rows.map((row) => bucketOf(row, groupBy === 'bot')),
    };
}
