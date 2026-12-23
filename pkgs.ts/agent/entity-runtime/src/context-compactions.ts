// context-compactions.ts —— `agent_context_compactions` 的读口（2026-12-22，任务 #179）。
//
// 表是「一次压缩 = 关一个上下文段」一条结算行（140 建）：表版日志 `recordCompact` 写它，
// 不依赖 OTel trace（trace 有保留期）。这里给两个读法：
//   · `readContextCompactions`       —— 逐行读（按 chat / bot / context_id 过滤，最近 N 条）；
//   · `aggregateContextCompactions`  —— 按 (chat, bot) 聚合（花费分析按 context 聚合的入口）。
//
// 与批 12（`agent_thread_contexts`）的对齐：等批 12 落地后，每行的 `context_id` 就是被关闭
// 那个上下文段的 id（现由压缩侧代发 `ctx-…`，span 属性 `diy2.compact.context_id` 同值）。
// 花费按 context 归集时：用这行的 `turn_id` / `turn_from..turn_to` 去对 `agent_turn_requests`，
// 或等批 12 的上下文段表直接 join。
import type { DbReader } from '@diy-agent/sqlite';

/** 摘要调用自己的用量（`summaryUsage`；没调模型 / 上游没报 ⇒ 整个 `null`） */
export interface ContextCompactionSummaryUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
}

/** 一行压缩结算（字段与 `CompactJournalDetail` 同形；见 140-context-compactions.ts） */
export interface ContextCompactionRow {
    readonly id: number;
    readonly contextId: string;
    readonly chatId: string;
    readonly botId: string;
    readonly turn: number;
    readonly turnId: string;
    readonly at: number;
    readonly strategy: string;
    readonly origin: 'auto' | 'manual' | null;
    readonly reason: string | null;
    readonly source: string | null;
    readonly dropped: number;
    readonly before: { entries: number; chars: number };
    readonly after: { entries: number; chars: number };
    readonly durationMs: number;
    readonly summarized: boolean;
    readonly summaryChars: number | null;
    readonly summaryError: string | null;
    readonly summaryUsage: ContextCompactionSummaryUsage | null;
    readonly budget: { keepTurns: number } | null;
    /** 位置：保留段从哪条开始 + 被丢段覆盖的轮号范围（缺省 = 不知道） */
    readonly position: { retainedFromSeq: number | null; turnFrom: number | null; turnTo: number | null };
}

export interface ContextCompactionsQuery {
    readonly chatId?: string;
    readonly botId?: string;
    readonly contextId?: string;
    /** 最多取最近多少行（缺省 200，上限 2000） */
    readonly limit?: number;
}

const num = (raw: unknown): number | null => (raw === null || raw === undefined ? null : Number(raw));
const str = (raw: unknown): string | null => (raw === null || raw === undefined ? null : String(raw));

/** 读行用列清单（`readContextCompactions` 与 `aggregateRequestsByContext` 共用同一批列） */
export const CONTEXT_COMPACTION_COLUMNS =
    'id, context_id, chat_id, bot_id, turn, turn_id, at, strategy, origin, reason, source, dropped, ' +
    'before_entries, before_chars, after_entries, after_chars, duration_ms, summarized, summary_chars, ' +
    'summary_error, summary_input_tokens, summary_output_tokens, summary_cache_read_tokens, ' +
    'summary_cache_write_tokens, budget_keep_turns, retained_from_seq, turn_from, turn_to';

export function parseContextCompactionRow(raw: Record<string, unknown>): ContextCompactionRow {
    const origin = raw['origin'] === 'auto' || raw['origin'] === 'manual' ? raw['origin'] : null;
    const summaryInput = num(raw['summary_input_tokens']);
    const summaryOutput = num(raw['summary_output_tokens']);
    const summaryUsage =
        summaryInput === null && summaryOutput === null
            ? null
            : {
                  inputTokens: summaryInput ?? 0,
                  outputTokens: summaryOutput ?? 0,
                  cacheReadTokens: num(raw['summary_cache_read_tokens']),
                  cacheWriteTokens: num(raw['summary_cache_write_tokens']),
              };
    const keepTurns = num(raw['budget_keep_turns']);
    return {
        id: Number(raw['id']),
        contextId: String(raw['context_id']),
        chatId: String(raw['chat_id']),
        botId: String(raw['bot_id']),
        turn: Number(raw['turn']),
        turnId: String(raw['turn_id']),
        at: Number(raw['at']),
        strategy: String(raw['strategy']),
        origin,
        reason: str(raw['reason']),
        source: str(raw['source']),
        dropped: Number(raw['dropped'] ?? 0),
        before: { entries: Number(raw['before_entries'] ?? 0), chars: Number(raw['before_chars'] ?? 0) },
        after: { entries: Number(raw['after_entries'] ?? 0), chars: Number(raw['after_chars'] ?? 0) },
        durationMs: Number(raw['duration_ms'] ?? 0),
        summarized: Number(raw['summarized'] ?? 0) !== 0,
        summaryChars: num(raw['summary_chars']),
        summaryError: str(raw['summary_error']),
        summaryUsage,
        budget: keepTurns === null ? null : { keepTurns },
        position: {
            retainedFromSeq: num(raw['retained_from_seq']),
            turnFrom: num(raw['turn_from']),
            turnTo: num(raw['turn_to']),
        },
    };
}

/** 读压缩结算行（按 id 升序 = 发生先后返回） */
export function readContextCompactions(db: DbReader, query: ContextCompactionsQuery = {}): ContextCompactionRow[] {
    const requested = query.limit ?? 200;
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(Math.floor(requested), 2000)) : 200;
    const where: string[] = [];
    const args: string[] = [];
    if (query.chatId !== undefined) {
        where.push('chat_id = ?');
        args.push(query.chatId);
    }
    if (query.botId !== undefined) {
        where.push('bot_id = ?');
        args.push(query.botId);
    }
    if (query.contextId !== undefined) {
        where.push('context_id = ?');
        args.push(query.contextId);
    }
    const rows = db
        .prepare(
            `SELECT ${CONTEXT_COMPACTION_COLUMNS} FROM agent_context_compactions` +
                (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
                ' ORDER BY id DESC LIMIT ?',
        )
        .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(parseContextCompactionRow).reverse();
}

// ---------- 花费按上下文段聚合（cost-by-context，任务 #179 后续 ①） ----------
//
// 切段口径：按 (chat_id, bot_id) 把 `agent_turn_requests` 按 `at` 排序，用压缩结算行的 `at` 分段：
//   · 段结束 = 下一次压缩的 `at`（不含）；段内 = 上一条结算行之后（含）→ 本条结算行之前（不含）；
//   · 首段从该 bot 最早一条请求起（fromAt = null）；末段到「现在」（toAt = null）；
//   · 一段 = 一个上下文段（被该段结尾的压缩关闭），`requests` 按段归属不重不漏；
//   · 两次压缩之间没有请求也照样出一段（requests = 0）：那段确实发生过、压了东西。

export interface ContextRequestRow {
    readonly chatId: string;
    readonly botId: string;
    readonly at: number;
    readonly cost: number | null;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
}

/** 一段结尾那次压缩的结算摘要（`agent_context_compactions` 的消费视图） */
export interface ContextSegmentCompaction {
    readonly contextId: string;
    readonly at: number;
    readonly turn: number;
    readonly turnId: string;
    readonly origin: 'auto' | 'manual' | null;
    readonly reason: string | null;
    readonly source: string | null;
    readonly dropped: number;
    readonly before: { entries: number; chars: number };
    readonly after: { entries: number; chars: number };
    readonly durationMs: number;
    readonly summarized: boolean;
    readonly summaryChars: number | null;
    readonly summaryError: string | null;
    readonly summaryUsage: ContextCompactionSummaryUsage | null;
}

/** 一个上下文段的花费聚合（= 两次压缩之间的请求之和；末段还没被压过） */
export interface ContextSegment {
    readonly chatId: string;
    readonly botId: string;
    /** 被关闭的上下文段 id；末段（还没被压过）= null */
    readonly contextId: string | null;
    /** 段起点（含）：上一条结算行 at；首段 = null（从最早一条请求起） */
    readonly fromAt: number | null;
    /** 段终点（不含）：本条结算行 at；末段 = null（到「现在」） */
    readonly toAt: number | null;
    readonly requests: number;
    readonly unpricedRequests: number;
    readonly cost: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    /** cacheReadTokens / inputTokens（无输入 = 0） */
    readonly hitRatio: number;
    /** 结束这一段的压缩（末段 null） */
    readonly compaction: ContextSegmentCompaction | null;
}

function segmentCompactionOf(c: ContextCompactionRow): ContextSegmentCompaction {
    return {
        contextId: c.contextId,
        at: c.at,
        turn: c.turn,
        turnId: c.turnId,
        origin: c.origin,
        reason: c.reason,
        source: c.source,
        dropped: c.dropped,
        before: c.before,
        after: c.after,
        durationMs: c.durationMs,
        summarized: c.summarized,
        summaryChars: c.summaryChars,
        summaryError: c.summaryError,
        summaryUsage: c.summaryUsage,
    };
}

const groupKeyOf = (row: { chatId: string; botId: string }): string => `${row.chatId}\u0000${row.botId}`;

/** 纯函数：请求 + 压缩结算 → 按上下文段聚合（不查库，可单测） */
export function segmentRequestsByContext(
    requests: readonly ContextRequestRow[],
    compactions: readonly ContextCompactionRow[],
): ContextSegment[] {
    const compByGroup = new Map<string, ContextCompactionRow[]>();
    for (const c of compactions) {
        const key = groupKeyOf(c);
        const list = compByGroup.get(key);
        if (list === undefined) compByGroup.set(key, [c]);
        else list.push(c);
    }
    const reqByGroup = new Map<string, ContextRequestRow[]>();
    for (const r of requests) {
        const key = groupKeyOf(r);
        const list = reqByGroup.get(key);
        if (list === undefined) reqByGroup.set(key, [r]);
        else list.push(r);
    }
    const keys = [...new Set([...compByGroup.keys(), ...reqByGroup.keys()])].sort();
    const out: ContextSegment[] = [];
    for (const key of keys) {
        const cs = [...(compByGroup.get(key) ?? [])].sort((a, b) => a.at - b.at || a.id - b.id);
        const rs = [...(reqByGroup.get(key) ?? [])].sort((a, b) => a.at - b.at);
        const chatId = cs[0]?.chatId ?? rs[0]!.chatId;
        const botId = cs[0]?.botId ?? rs[0]!.botId;
        const make = (
            fromAt: number | null,
            toAt: number | null,
            slice: readonly ContextRequestRow[],
            compaction: ContextCompactionRow | undefined,
        ): ContextSegment => {
            let unpricedRequests = 0;
            let cost = 0;
            let inputTokens = 0;
            let outputTokens = 0;
            let cacheReadTokens = 0;
            let cacheWriteTokens = 0;
            for (const r of slice) {
                if (r.cost === null) unpricedRequests += 1;
                else cost += r.cost;
                inputTokens += r.inputTokens;
                outputTokens += r.outputTokens;
                cacheReadTokens += r.cacheReadTokens ?? 0;
                cacheWriteTokens += r.cacheWriteTokens ?? 0;
            }
            return {
                chatId,
                botId,
                contextId: compaction?.contextId ?? null,
                fromAt,
                toAt,
                requests: slice.length,
                unpricedRequests,
                cost,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                hitRatio: inputTokens > 0 ? cacheReadTokens / inputTokens : 0,
                compaction: compaction === undefined ? null : segmentCompactionOf(compaction),
            };
        };
        let cursor = 0;
        let prevAt: number | null = null;
        for (const c of cs) {
            const start = cursor;
            while (cursor < rs.length && rs[cursor]!.at < c.at) cursor += 1;
            out.push(make(prevAt, c.at, rs.slice(start, cursor), c));
            prevAt = c.at;
        }
        if (cursor < rs.length) out.push(make(prevAt, null, rs.slice(cursor), undefined));
    }
    return out;
}

/** 读库聚合：按 (chat, bot) 读 `agent_turn_requests` + `agent_context_compactions` 切段（旧库缺表 → 当无压缩、全归一段） */
export function aggregateRequestsByContext(
    db: DbReader,
    query: Pick<ContextCompactionsQuery, 'chatId' | 'botId'> = {},
): ContextSegment[] {
    const where: string[] = [];
    const args: string[] = [];
    if (query.chatId !== undefined) {
        where.push('chat_id = ?');
        args.push(query.chatId);
    }
    if (query.botId !== undefined) {
        where.push('bot_id = ?');
        args.push(query.botId);
    }
    const whereSql = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
    let reqRows: Array<Record<string, unknown>> = [];
    try {
        reqRows = db
            .prepare(
                'SELECT chat_id, bot_id, at, cost, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens ' +
                    `FROM agent_turn_requests${whereSql}`,
            )
            .all(...args) as Array<Record<string, unknown>>;
    } catch {
        reqRows = [];
    }
    let compRows: ContextCompactionRow[] = [];
    try {
        compRows = (
            db
                .prepare(`SELECT ${CONTEXT_COMPACTION_COLUMNS} FROM agent_context_compactions${whereSql} ORDER BY at, id`)
                .all(...args) as Array<Record<string, unknown>>
        ).map(parseContextCompactionRow);
    } catch {
        // 旧库 / 单测 fixture 没有 `agent_context_compactions`：当没有压缩，请求全归一段
        compRows = [];
    }
    const requests: ContextRequestRow[] = reqRows.map((row) => ({
        chatId: String(row['chat_id']),
        botId: String(row['bot_id'] ?? ''),
        at: Number(row['at'] ?? 0),
        cost: row['cost'] === null || row['cost'] === undefined ? null : Number(row['cost']),
        inputTokens: Number(row['input_tokens'] ?? 0),
        outputTokens: Number(row['output_tokens'] ?? 0),
        cacheReadTokens: num(row['cache_read_tokens']),
        cacheWriteTokens: num(row['cache_write_tokens']),
    }));
    return segmentRequestsByContext(requests, compRows);
}

/** 按 (chat_id, bot_id) 聚合的一行（花费分析按 context 聚合的入口） */
export interface ContextCompactionAggregate {
    readonly chatId: string;
    readonly botId: string;
    /** 压缩次数 */
    readonly compactions: number;
    /** 累计折叠掉的条目数 */
    readonly dropped: number;
    /** 其中新生成过摘要的次数 */
    readonly summarized: number;
    /** 摘要调用累计用量（没调过模型 ⇒ 0） */
    readonly summaryInputTokens: number;
    readonly summaryOutputTokens: number;
    /** 压缩自身累计耗时（毫秒） */
    readonly durationMs: number;
    /** 最近一次压缩的时刻（epoch ms） */
    readonly lastAt: number;
    /** 最近一次关闭的上下文段 id */
    readonly lastContextId: string;
}

/** 按 bot / 会话聚合压缩账（`chatId` / `botId` 可选过滤；分组键 = (chat_id, bot_id)） */
export function aggregateContextCompactions(
    db: DbReader,
    query: Pick<ContextCompactionsQuery, 'chatId' | 'botId'> = {},
): ContextCompactionAggregate[] {
    const where: string[] = [];
    const args: string[] = [];
    if (query.chatId !== undefined) {
        where.push('chat_id = ?');
        args.push(query.chatId);
    }
    if (query.botId !== undefined) {
        where.push('bot_id = ?');
        args.push(query.botId);
    }
    const rows = db
        .prepare(
            'SELECT chat_id, bot_id, COUNT(*) AS compactions, ' +
                'SUM(dropped) AS dropped, SUM(summarized) AS summarized, ' +
                'SUM(COALESCE(summary_input_tokens, 0)) AS summary_input_tokens, ' +
                'SUM(COALESCE(summary_output_tokens, 0)) AS summary_output_tokens, ' +
                'SUM(duration_ms) AS duration_ms, MAX(at) AS last_at, MAX(id) AS last_id ' +
                'FROM agent_context_compactions' +
                (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
                ' GROUP BY chat_id, bot_id ORDER BY last_at DESC',
        )
        .all(...args) as Array<Record<string, unknown>>;
    return rows.map((row): ContextCompactionAggregate => {
        const lastId = Number(row['last_id']);
        const last = db
            .prepare('SELECT context_id FROM agent_context_compactions WHERE id = ?')
            .get(lastId) as { context_id?: string } | undefined;
        return {
            chatId: String(row['chat_id']),
            botId: String(row['bot_id']),
            compactions: Number(row['compactions'] ?? 0),
            dropped: Number(row['dropped'] ?? 0),
            summarized: Number(row['summarized'] ?? 0),
            summaryInputTokens: Number(row['summary_input_tokens'] ?? 0),
            summaryOutputTokens: Number(row['summary_output_tokens'] ?? 0),
            durationMs: Number(row['duration_ms'] ?? 0),
            lastAt: Number(row['last_at'] ?? 0),
            lastContextId: last?.context_id ?? '',
        };
    });
}
