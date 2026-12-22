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

function rowOf(raw: Record<string, unknown>): ContextCompactionRow {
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
            'SELECT id, context_id, chat_id, bot_id, turn, turn_id, at, strategy, origin, reason, source, dropped, ' +
                'before_entries, before_chars, after_entries, after_chars, duration_ms, summarized, summary_chars, ' +
                'summary_error, summary_input_tokens, summary_output_tokens, summary_cache_read_tokens, ' +
                'summary_cache_write_tokens, budget_keep_turns, retained_from_seq, turn_from, turn_to ' +
                'FROM agent_context_compactions' +
                (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
                ' ORDER BY id DESC LIMIT ?',
        )
        .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(rowOf).reverse();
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
