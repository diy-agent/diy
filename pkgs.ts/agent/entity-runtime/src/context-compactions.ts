// context-compactions.ts —— `agent_context_compactions` 的读口（2026-12-22，任务 #179）。
//
// 表是「一次压缩 = 关一个上下文段」一条结算行（140 建）：表版日志 `recordCompact` 写它，
// 不依赖 OTel trace（trace 有保留期）。这里给两个读法：
//   · `readContextCompactions`       —— 逐行读（按 chat / bot / context_id 过滤，最近 N 条）；
//   · `aggregateContextCompactions`  —— 按 (chat, bot) 聚合（花费分析按 context 聚合的入口）。
//
// 与批 12（`agent_thread_contexts`）的对齐：等批 12 落地后，每行的 `context_id` 就是被关闭
// 那个上下文段的 id（现由压缩侧代发 `ctx-…`，span 属性 `diy.compact.context_id` 同值）。
// 花费按 context 归集时：用这行的 `turn_id` / `turn_from..turn_to` 去对 `agent_turn_requests`，
// 或等批 12 的上下文段表直接 join。
import type { DbReader } from '@diy-agent/sqlite';
import { SELFCHECK_HEAVY_DROPPED } from '@diy-agent/agent';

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


// ---------- 压缩策略只读诊断（strategy-tuning，任务 #179 后续 ④） ----------
//
// 给人拿主意用：哪个 bot 压得最频繁、因为什么（origin / reason / source 分布）、
// 每次压掉多少、摘要自己花了多少。**只读，不自动改任何配置**（触发线 / keepTurns 仍由人定）。

export interface CompactionDiagnosisBot {
    readonly chatId: string;
    readonly botId: string;
    readonly compactions: number;
    /** 窗口内频率（次/小时；窗口 = 最早到最晚一次压缩，最短按 1 分钟算） */
    readonly perHour: number;
    readonly auto: number;
    readonly manual: number;
    readonly avgDropped: number;
    readonly avgBeforeEntries: number;
    readonly avgAfterEntries: number;
    readonly avgDurationMs: number;
    readonly summaryInputTokens: number;
    readonly summaryOutputTokens: number;
    readonly lastAt: number | null;
}

export interface CompactionDiagnosisCount {
    readonly key: string;
    readonly compactions: number;
}

/** 连续压缩（loop-guard）在数据面上的命中：同一 (chat,bot) 上一次压缩后不到窗口就又压了一次 */
export interface CompactionDiagnosisLoop {
    readonly chatId: string;
    readonly botId: string;
    readonly at: number;
    readonly prevAt: number;
    readonly gapMs: number;
}

export interface CompactionDiagnosis {
    /** 窗口：最早 / 最晚压缩时刻 + 小时数（空 = null） */
    readonly window: { readonly from: number | null; readonly to: number | null; readonly hours: number | null };
    readonly total: number;
    readonly auto: number;
    readonly manual: number;
    /** origin 分布（auto / manual / unknown） */
    readonly byOrigin: readonly CompactionDiagnosisCount[];
    /** reason 分布（缺省归 `(无)`），按次数降序 */
    readonly byReason: readonly CompactionDiagnosisCount[];
    /** source 分布（触发模块），按次数降序 */
    readonly bySource: readonly CompactionDiagnosisCount[];
    /** 每 (chat, bot) 一行，按压缩次数降序 */
    readonly perBot: readonly CompactionDiagnosisBot[];
    readonly avgDropped: number;
    readonly avgBeforeEntries: number;
    readonly avgAfterEntries: number;
    readonly summarized: number;
    readonly summaryInputTokens: number;
    readonly summaryOutputTokens: number;
    /** 连续压缩命中：同 (chat,bot) 短窗口内 ≥2 次（数据面可查，不依赖日志） */
    readonly loops: {
        readonly windowMs: number;
        readonly count: number;
        /** 最近若干条（最多 20 条）；count 为全部命中数 */
        readonly items: readonly CompactionDiagnosisLoop[];
    };
    /** 给人看的建议（只读：不自动改配置） */
    readonly advice: readonly string[];
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** 纯函数：压缩结算行 → 只读诊断（不查库、不改配置，可单测） */
export function diagnoseCompactions(rows: readonly ContextCompactionRow[]): CompactionDiagnosis {
    const sorted = [...rows].sort((a, b) => a.at - b.at || a.id - b.id);
    const total = sorted.length;
    const originCount = new Map<string, number>();
    const reasonCount = new Map<string, number>();
    const sourceCount = new Map<string, number>();
    const botAgg = new Map<
        string,
        {
            chatId: string;
            botId: string;
            compactions: number;
            auto: number;
            manual: number;
            dropped: number;
            before: number;
            after: number;
            durationMs: number;
            summaryInputTokens: number;
            summaryOutputTokens: number;
            lastAt: number | null;
        }
    >();
    let auto = 0;
    let manual = 0;
    let dropped = 0;
    let before = 0;
    let after = 0;
    let summarized = 0;
    let summaryInputTokens = 0;
    let summaryOutputTokens = 0;
    for (const row of sorted) {
        const originKey = row.origin ?? 'unknown';
        originCount.set(originKey, (originCount.get(originKey) ?? 0) + 1);
        if (row.origin === 'auto') auto += 1;
        if (row.origin === 'manual') manual += 1;
        const reasonKey = row.reason ?? '(无)';
        reasonCount.set(reasonKey, (reasonCount.get(reasonKey) ?? 0) + 1);
        const sourceKey = row.source ?? '(无)';
        sourceCount.set(sourceKey, (sourceCount.get(sourceKey) ?? 0) + 1);
        dropped += row.dropped;
        before += row.before.entries;
        after += row.after.entries;
        if (row.summarized) summarized += 1;
        summaryInputTokens += row.summaryUsage?.inputTokens ?? 0;
        summaryOutputTokens += row.summaryUsage?.outputTokens ?? 0;
        const botKey = groupKeyOf(row);
        const existing = botAgg.get(botKey);
        if (existing === undefined) {
            botAgg.set(botKey, {
                chatId: row.chatId,
                botId: row.botId,
                compactions: 1,
                auto: row.origin === 'auto' ? 1 : 0,
                manual: row.origin === 'manual' ? 1 : 0,
                dropped: row.dropped,
                before: row.before.entries,
                after: row.after.entries,
                durationMs: row.durationMs,
                summaryInputTokens: row.summaryUsage?.inputTokens ?? 0,
                summaryOutputTokens: row.summaryUsage?.outputTokens ?? 0,
                lastAt: row.at,
            });
        } else {
            botAgg.set(botKey, {
                ...existing,
                compactions: existing.compactions + 1,
                auto: existing.auto + (row.origin === 'auto' ? 1 : 0),
                manual: existing.manual + (row.origin === 'manual' ? 1 : 0),
                dropped: existing.dropped + row.dropped,
                before: existing.before + row.before.entries,
                after: existing.after + row.after.entries,
                durationMs: existing.durationMs + row.durationMs,
                summaryInputTokens: existing.summaryInputTokens + (row.summaryUsage?.inputTokens ?? 0),
                summaryOutputTokens: existing.summaryOutputTokens + (row.summaryUsage?.outputTokens ?? 0),
                lastAt: existing.lastAt === null ? row.at : Math.max(existing.lastAt, row.at),
            });
        }
    }
    const from = sorted.length === 0 ? null : sorted[0]!.at;
    const to = sorted.length === 0 ? null : sorted[sorted.length - 1]!.at;
    const hours = from === null || to === null ? null : Math.max(1 / 60, (to - from) / 3_600_000);
    // 连续压缩（loop-guard）命中：按 (chat,bot) 时间序比相邻两次（与 recordCompact 里的告警同一窗口）
    const loopHits: CompactionDiagnosisLoop[] = [];
    {
        const byBot = new Map<string, ContextCompactionRow[]>();
        for (const row of sorted) {
            const key = `${row.chatId}|${row.botId}`;
            const list = byBot.get(key);
            if (list === undefined) byBot.set(key, [row]);
            else list.push(row);
        }
        for (const list of byBot.values()) {
            for (let i = 1; i < list.length; i += 1) {
                const prev = list[i - 1]!;
                const cur = list[i]!;
                const gapMs = cur.at - prev.at;
                if (gapMs >= 0 && gapMs <= COMPACTION_LOOP_WINDOW_MS) {
                    loopHits.push({ chatId: cur.chatId, botId: cur.botId, at: cur.at, prevAt: prev.at, gapMs });
                }
            }
        }
    }
    const loops = {
        windowMs: COMPACTION_LOOP_WINDOW_MS,
        count: loopHits.length,
        items: loopHits.slice(0, 20),
    };
    const countList = (map: Map<string, number>): CompactionDiagnosisCount[] =>
        [...map.entries()]
            .map(([key, compactions]) => ({ key, compactions }))
            .sort((a, b) => b.compactions - a.compactions || a.key.localeCompare(b.key));
    const perBot: CompactionDiagnosisBot[] = [...botAgg.values()]
        .map((entry) => ({
            chatId: entry.chatId,
            botId: entry.botId,
            compactions: entry.compactions,
            perHour: round2(hours === null ? 0 : entry.compactions / hours),
            auto: entry.auto,
            manual: entry.manual,
            avgDropped: round2(entry.dropped / entry.compactions),
            avgBeforeEntries: round2(entry.before / entry.compactions),
            avgAfterEntries: round2(entry.after / entry.compactions),
            avgDurationMs: round2(entry.durationMs / entry.compactions),
            summaryInputTokens: entry.summaryInputTokens,
            summaryOutputTokens: entry.summaryOutputTokens,
            lastAt: entry.lastAt,
        }))
        .sort((a, b) => b.compactions - a.compactions || a.chatId.localeCompare(b.chatId) || a.botId.localeCompare(b.botId));
    const avgDropped = total === 0 ? 0 : round2(dropped / total);
    const avgBeforeEntries = total === 0 ? 0 : round2(before / total);
    const avgAfterEntries = total === 0 ? 0 : round2(after / total);

    const advice: string[] = [];
    if (total === 0) {
        advice.push('窗口内没有压缩记录（压缩后这里会给出诊断）');
    } else {
        for (const bot of perBot.slice(0, 3)) {
            if (bot.perHour >= 3 || bot.compactions >= 10) {
                advice.push(
                    `${bot.botId} 压缩偏频繁（${String(bot.compactions)} 次 / ${bot.perHour} 次每小时）：可检查触发比例 ceilingRatio / foldToRatio 或 keepTurns`,
                );
            }
        }
        if (avgDropped < 2) {
            advice.push(`平均每次只压掉 ${String(avgDropped)} 条：触发线可能偏低 / keepTurns 偏大（压缩收益小但代价照付）`);
        }
        if (summarized > 0) {
            advice.push(
                `有 ${String(summarized)} 次生成过摘要，累计 ${String(summaryInputTokens)} 输入 / ${String(summaryOutputTokens)} 输出 token（评估默认不摘要是否够用）`,
            );
        }
        const manualShare = manual / total;
        if (manualShare >= 0.5 && total >= 2) {
            advice.push(`手动压缩占 ${String(Math.round(manualShare * 100))}%：多为轮内水位 / 超窗前的主动干预，可看原因分布调触发线`);
        }
        if (loops.count > 0) {
            const latest = loops.items[loops.items.length - 1];
            advice.push(
                `有 ${String(loops.count)} 次连续压缩（同 (chat,bot) ${String(Math.round(loops.windowMs / 60_000))} 分钟内 ≥2 次）` +
                    (latest === undefined
                        ? ''
                        : `，最近一次 chat=${latest.chatId} bot=${latest.botId} 间隔 ${String(Math.round(latest.gapMs / 1000))} 秒`) +
                    '：看 byReason 是不是前缀（help / 工具定义）反复变，或触发线偏低',
            );
        }
    }
    return {
        window: { from, to, hours: hours === null ? null : round2(hours) },
        total,
        auto,
        manual,
        byOrigin: countList(originCount),
        byReason: countList(reasonCount),
        bySource: countList(sourceCount),
        perBot,
        avgDropped,
        avgBeforeEntries,
        avgAfterEntries,
        summarized,
        summaryInputTokens,
        summaryOutputTokens,
        loops,
        advice,
    };
}


// ---------- 连续压缩保护（loop-guard，任务 #179 后续 ⑤） ----------
//
// 同一 (chat_id, bot_id) 在短窗口（缺省 10 分钟）内压缩 ≥2 次 = 「刚换完段又立刻换」：
// 常见于触发线过低 / tools/静态段反复变；只记告警（app log），不改任何压缩行为（降级可选，暂不做）。

export const COMPACTION_LOOP_WINDOW_MS = 10 * 60_000;
export const COMPACTION_LOOP_THRESHOLD = 2;

export interface CompactionLoopOptions {
    /** 观察窗口（毫秒；缺省 10 分钟） */
    readonly windowMs?: number;
    /** 窗口内达到几次算连续压缩（缺省 2） */
    readonly threshold?: number;
}

export interface CompactionLoopHit {
    /** 窗口内（含本次）是否达到阈值 */
    readonly loop: boolean;
    /** 窗口内侧（含本次）的次数 */
    readonly count: number;
    readonly windowMs: number;
    readonly threshold: number;
    /** 窗口内最早一次的时间（没达到 = null） */
    readonly since: number | null;
}

/**
 * 纯函数：把「刚发生这次压缩的时间」和窗口内已有压缩时间一起判是否连续压缩。
 *
 * @param ats 窗口附近的压缩时间（含本次；顺序无所谓）
 * @param options 窗口 / 阈值覆盖（测试用）
 */
export function detectCompactionLoop(
    ats: readonly number[],
    options: CompactionLoopOptions = {},
): CompactionLoopHit {
    const windowMs = options.windowMs ?? COMPACTION_LOOP_WINDOW_MS;
    const threshold = options.threshold ?? COMPACTION_LOOP_THRESHOLD;
    const sorted = [...ats].sort((a, b) => a - b);
    const latest = sorted.at(-1);
    if (latest === undefined) {
        return { loop: false, count: 0, windowMs, threshold, since: null };
    }
    const inWindow = sorted.filter((at) => at >= latest - windowMs && at <= latest);
    const loop = inWindow.length >= threshold;
    return {
        loop,
        count: inWindow.length,
        windowMs,
        threshold,
        since: loop ? (inWindow[0] ?? null) : null,
    };
}


// ---------- 压缩后召回策略与指标（recall-metrics，任务 #179 后续 ⑥） ----------
//
// 「压缩后 N 轮内 bot 有没有调 history.timeline / history.messages」——只看 `agent_session_messages`
// 里 kind='out' 的消息（模型侧的 tool-call；自查指令本身是 note / 不算），按压缩记录的 at + turn 起窗口。
// 只读统计（不改任何行为）；给评估「折叠 + 自查」有没有真把人拉回原文用。

export const COMPACTION_RECALL_WITHIN_TURNS = 3;

export interface CompactionRecallRow {
    readonly contextId: string;
    readonly chatId: string;
    readonly botId: string;
    readonly at: number;
    readonly turn: number;
    readonly dropped: number;
    /** 窗口内调了 history.timeline */
    readonly timelineCalled: boolean;
    /** 窗口内调了 history.messages */
    readonly messagesCalled: boolean;
    /** 窗口内至少调了其中一个（= 召回了） */
    readonly recalled: boolean;
    /** 窗口内扫到的 out 消息条数 */
    readonly outMessages: number;
}

export interface CompactionRecallSummary {
    readonly total: number;
    readonly recalled: number;
    /** recalled / total（空 = 0） */
    readonly recallRate: number;
    readonly timelineCalled: number;
    readonly messagesCalled: number;
    /** 折叠多（≥ SELFCHECK_HEAVY_DROPPED，自查会硬性要求拉 timeline）vs 折叠少 两组 */
    readonly heavy: { readonly total: number; readonly recalled: number };
    readonly light: { readonly total: number; readonly recalled: number };
}

export interface CompactionRecallReport {
    readonly withinTurns: number;
    readonly rows: readonly CompactionRecallRow[];
    readonly summary: CompactionRecallSummary;
}

export interface CompactionRecallQuery {
    readonly chatId?: string;
    readonly botId?: string;
    /** 最多看最近多少条压缩（缺省 50，上限 500） */
    readonly limit?: number;
    /** 压缩后看多少轮（缺省 3，上限 20） */
    readonly withinTurns?: number;
}

/**
 * 从一条会话消息里取全部 tool-call 片段的可读串（toolName + 入参）。
 *
 * 只看 `tool-call`，**不看 `tool-result`**：结果文本里出现 `history.timeline` 字样
 * （例如 search 回显了自查指令 / 文档）不代表调过它 —— 否则指标会假阳性。
 */
function toolCallTextsOfMessage(message: unknown): string[] {
    let parsed: unknown = message;
    if (typeof message === 'string') {
        try {
            parsed = JSON.parse(message) as unknown;
        } catch {
            return [];
        }
    }
    if (parsed === null || typeof parsed !== 'object') return [];
    const content = (parsed as Record<string, unknown>)['content'];
    if (!Array.isArray(content)) return [];
    const out: string[] = [];
    for (const part of content) {
        if (part === null || typeof part !== 'object') continue;
        const rec = part as Record<string, unknown>;
        if (rec['type'] !== 'tool-call') continue;
        try {
            out.push(JSON.stringify(rec));
        } catch {
            /* 循环引用之类：跳过 */
        }
    }
    return out;
}

/**
 * 读压缩后召回指标（只读）：最近若干次压缩，每条看压缩后 `withinTurns` 轮内 `kind='out'` 的
 * 工具调用有没有 `history.timeline` / `history.messages`；汇总召回率 + 折叠多 / 少两组。
 */
export function readCompactionRecallMetrics(
    db: DbReader,
    query: CompactionRecallQuery = {},
): CompactionRecallReport {
    const requestedLimit = query.limit ?? 50;
    const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(Math.floor(requestedLimit), 500)) : 50;
    const requestedTurns = query.withinTurns ?? COMPACTION_RECALL_WITHIN_TURNS;
    const withinTurns = Number.isFinite(requestedTurns)
        ? Math.max(1, Math.min(Math.floor(requestedTurns), 20))
        : COMPACTION_RECALL_WITHIN_TURNS;
    const compactions = readContextCompactions(db, {
        ...(query.chatId === undefined ? {} : { chatId: query.chatId }),
        ...(query.botId === undefined ? {} : { botId: query.botId }),
        limit,
    });
    let messageStmt: ReturnType<DbReader['prepare']> | null = null;
    try {
        messageStmt = db.prepare(
            "SELECT message FROM agent_session_messages WHERE bot_id = ? AND kind = 'out' AND at >= ? AND turn >= ? AND turn <= ? ORDER BY at, seq",
        );
    } catch {
        messageStmt = null;
    }
    const rows: CompactionRecallRow[] = [];
    let timelineCount = 0;
    let messagesCount = 0;
    let recalledCount = 0;
    const heavy = { total: 0, recalled: 0 };
    const light = { total: 0, recalled: 0 };
    for (const c of compactions) {
        let msgs: Array<{ message?: unknown }> = [];
        if (messageStmt !== null) {
            try {
                msgs = messageStmt.all(c.botId, c.at, c.turn, c.turn + withinTurns) as Array<{ message?: unknown }>;
            } catch {
                msgs = [];
            }
        }
        let timelineCalled = false;
        let messagesCalled = false;
        for (const row of msgs) {
            for (const text of toolCallTextsOfMessage(row.message)) {
                if (text.includes('history.timeline')) timelineCalled = true;
                if (text.includes('history.messages')) messagesCalled = true;
            }
        }
        const recalled = timelineCalled || messagesCalled;
        rows.push({
            contextId: c.contextId,
            chatId: c.chatId,
            botId: c.botId,
            at: c.at,
            turn: c.turn,
            dropped: c.dropped,
            timelineCalled,
            messagesCalled,
            recalled,
            outMessages: msgs.length,
        });
        if (timelineCalled) timelineCount += 1;
        if (messagesCalled) messagesCount += 1;
        if (recalled) recalledCount += 1;
        if (c.dropped >= SELFCHECK_HEAVY_DROPPED) {
            heavy.total += 1;
            if (recalled) heavy.recalled += 1;
        } else {
            light.total += 1;
            if (recalled) light.recalled += 1;
        }
    }
    const total = rows.length;
    return {
        withinTurns,
        rows,
        summary: {
            total,
            recalled: recalledCount,
            recallRate: total === 0 ? 0 : Math.round((recalledCount / total) * 1000) / 1000,
            timelineCalled: timelineCount,
            messagesCalled: messagesCount,
            heavy,
            light,
        },
    };
}
