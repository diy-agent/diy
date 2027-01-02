// session-journal-table.ts —— 「上下文从表里读」的那一半（2026-12-12，u257）。
//
// 为什么要有这个文件：`session-journal.ts` 的 `load()` 是「读整份 jsonl + 逐行重放」
// （最小的一次 6.8MB、最大 101MB），而重启时多个房间各取一次句柄 —— 启动慢的主因。
// 现在条目已经落进 `bot_messages`（u256），旁证（水位 / 压缩计数 / 未闭合轮用量）落进
// `bot_session_state`，于是 `load()` 退化成两条 SELECT。
//
// 边界很清楚（用户 2026-12-12 定）：**core 业务读取不再碰日志文件**。文件继续写只是为了
// 留档与回滚，读的一侧一律走这里；删文件的代码在 u258。
import type { DbWriter } from '@diy-agent/sqlite';
import type { TranscriptEntry } from '@diy-agent/agent';
import { extractSessionText } from './history-text';
import type { BotMessageKind } from './db';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import type {
    CompactJournalDetail,
    JournalSnapshot,
    JournalStep,
    JournalTurn,
    JournalUsageRecord,
    PersistedContextState,
    SessionLog,
    TurnUsageTotal,
} from '@diy-agent/agent/session-journal';
import { localISOString } from '@diy-agent/time';

import { COMPACTION_LOOP_WINDOW_MS, detectCompactionLoop } from './context-compactions';

/** 日志句柄：业务包只碰 OTel 接口（装配层装了 provider 才落地：jsonl + 终端行 + OTLP） */
const journalLog = logs.getLogger('entity-runtime:session-journal');

/**
 * 表名（2026-12-16 表名前缀改名）：运行时用新名 `agent_*`；
 * 老库迁移途中（097/098 导入会话文件时）表还叫 `bot_*`，由迁移路径显式传 `LEGACY_SESSION_TABLES`。
 */
export interface SessionTableNames {
    messages: string;
    state: string;
}

export const SESSION_TABLES: SessionTableNames = {
    messages: 'agent_session_messages',
    state: 'agent_session_state',
};

export const LEGACY_SESSION_TABLES: SessionTableNames = {
    messages: 'bot_messages',
    state: 'bot_session_state',
};

/** `bot_session_state` 的一行（旁证都在这里；条目在 `bot_messages`） */
export interface BotSessionStateRow {
    turn: number;
    collapsed: number;
    closedTurnId?: string;
    logSeqs: Record<string, number>;
    usage?: unknown;
    openUsage?: TurnUsageTotal;
}

/** 一行的原始 JSON 解析（坏行不该让整个会话读不出来） */
function parseJson<T>(raw: unknown): T | undefined {
    if (typeof raw !== 'string' || raw === '') return undefined;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return undefined;
    }
}

/** 状态表的「最后一步上下文占用」列名：124 起是 context_usage，老库/迁移途中还是 last_usage */
function contextUsageColumn(db: DbWriter, table: string): string {
    try {
        const cols = new Set(
            (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
        );
        return cols.has('context_usage') ? 'context_usage' : 'last_usage';
    } catch {
        return 'last_usage';
    }
}

export function readBotSessionState(
    db: DbWriter,
    botId: string,
    tables: SessionTableNames,
): BotSessionStateRow | undefined {
    const usageCol = contextUsageColumn(db, tables.state);
    const row = db
        .prepare(
            `SELECT turn, collapsed, closed_turn_id, log_seqs, ${usageCol}, open_usage FROM ${tables.state} WHERE bot_id = ?`,
        )
        .get(botId) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const parsedUsage = parseJson<unknown>(row[usageCol]);
    return {
        turn: Number(row['turn'] ?? 0),
        collapsed: Number(row['collapsed'] ?? 0),
        ...(typeof row['closed_turn_id'] === 'string' ? { closedTurnId: row['closed_turn_id'] } : {}),
        logSeqs: parseJson<Record<string, number>>(row['log_seqs']) ?? {},
        ...(parsedUsage === undefined ? {} : { usage: parsedUsage }),
        ...(parseJson<TurnUsageTotal>(row['open_usage']) === undefined
            ? {}
            : { openUsage: parseJson<TurnUsageTotal>(row['open_usage']) }),
    };
}

/** 写状态行（整行 UPSERT；字段少、调用点在轮边界，不值得做增量） */
export function writeBotSessionState(
    db: DbWriter,
    botId: string,
    state: BotSessionStateRow,
    tables: SessionTableNames,
): void {
    const usageCol = contextUsageColumn(db, tables.state);
    db.prepare(
        `INSERT INTO ${tables.state} (bot_id, turn, collapsed, closed_turn_id, log_seqs, ${usageCol}, open_usage, updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(bot_id) DO UPDATE SET
             turn = excluded.turn,
             collapsed = excluded.collapsed,
             closed_turn_id = excluded.closed_turn_id,
             log_seqs = excluded.log_seqs,
             ${usageCol} = excluded.${usageCol},
             open_usage = excluded.open_usage,
             updated_at = excluded.updated_at`,
    ).run(
        botId,
        state.turn,
        state.collapsed,
        state.closedTurnId ?? null,
        JSON.stringify(state.logSeqs),
        state.usage === undefined ? null : JSON.stringify(state.usage),
        state.openUsage === undefined ? null : JSON.stringify(state.openUsage),
        Date.now(),
    );
}

/** 把一条请求的用量累加进「未闭合轮」的账（与 `session-journal` 的 `addUsage` 同一口径） */
export function addOpenUsage(total: TurnUsageTotal | undefined, record: JournalUsageRecord): TurnUsageTotal {
    const base: TurnUsageTotal = total ?? {
        turnId: record.turnId,
        turn: record.turn,
        usage: { inputTokens: 0, outputTokens: 0 },
        requests: 0,
    };
    const usage = {
        inputTokens: base.usage.inputTokens + record.usage.inputTokens,
        outputTokens: base.usage.outputTokens + record.usage.outputTokens,
        ...(base.usage.cacheReadTokens === undefined || record.usage.cacheReadTokens === undefined
            ? {}
            : { cacheReadTokens: base.usage.cacheReadTokens + record.usage.cacheReadTokens }),
        ...(base.usage.cacheWriteTokens === undefined || record.usage.cacheWriteTokens === undefined
            ? {}
            : { cacheWriteTokens: base.usage.cacheWriteTokens + record.usage.cacheWriteTokens }),
    };
    return {
        ...base,
        usage,
        ...(record.cost === undefined && base.cost === undefined
            ? {}
            : { cost: (base.cost ?? 0) + (record.cost ?? 0) }),
        requests: base.requests + 1,
        modelKey: record.modelKey,
    };
}

/** 表里的一行 → transcript 条目（`kind` 反推 `origin`；房间序号从独立列取，不拆 `source`） */
function entryOfRow(row: Record<string, unknown>): TranscriptEntry | undefined {
    const message = parseJson<TranscriptEntry['message']>(row['message']);
    if (message === undefined) return undefined;
    const kind = String(row['kind']) as BotMessageKind;
    const origin: TranscriptEntry['origin'] = kind === 'in' ? 'public' : kind === 'out' ? 'self' : 'note';
    const chatOfRow = typeof row['from_bot_id'] === 'string' ? row['from_bot_id'] : undefined;
    const seq =
        row['from_bot_seq'] === null || row['from_bot_seq'] === undefined
            ? undefined
            : Number(row['from_bot_seq']);
    /*
     * `meta` 是条目除 `message` 之外的整份（`envelope` / `attachments` / `summary` …）：
     * 少读它就会把已经渲染成信封的内容再按「老裸文本」升级一遍 —— 实测 `from` 变成
     * `system:legacy`、跨房间重投丢掉 `chat`。所以 meta 里的字段优先。
     */
    const meta = parseJson<Record<string, unknown>>(row['meta']) ?? {};
    return {
        ...meta,
        message,
        origin: typeof meta['origin'] === 'string' ? (meta['origin'] as TranscriptEntry['origin']) : origin,
        ...(row['turn'] === null || row['turn'] === undefined ? {} : { turn: Number(row['turn']) }),
        ...(chatOfRow === undefined ? {} : { chat: chatOfRow }),
        ...(seq === undefined ? {} : { seq }),
    } as TranscriptEntry;
}

/**
 * `load()` 的表实现：条目 + 旁证各一条 SELECT，**不碰任何文件**。
 *
 * 返回 `undefined` 的条件与文件版一致：一行都没有且没有状态行（新 bot / 从没跑过）。
 */
export function loadSnapshotFromTable(db: DbWriter, botId: string): JournalSnapshot | undefined {
    const state = readBotSessionState(db, botId, SESSION_TABLES);
    const rows = db
        .prepare(
            'SELECT seq, at, turn, kind, from_bot_id, from_bot_seq, meta, message FROM agent_session_messages ' +
                'WHERE bot_id = ? AND retired_at IS NULL ORDER BY seq ASC',
        )
        .all(botId) as Array<Record<string, unknown>>;
    if (rows.length === 0 && state === undefined) return undefined;
    const entries: TranscriptEntry[] = [];
    let maxSeq = 0;
    for (const row of rows) {
        const entry = entryOfRow(row);
        if (entry === undefined) continue;
        entries.push(entry);
        const seq = Number(row['seq'] ?? 0);
        if (seq > maxSeq) maxSeq = seq;
    }
    /*
     * 水位兜底（与文件版同一条理由）：轮内 append 的用户消息可能早于轮末快照落盘，
     * 崩溃后若水位停在上一次 commit，回放会把同一句再塞一遍。所以「transcript 里出现过的、
     * 该房间的最大序号」也算进去 —— 按房间分组，别让一个房的大序号把别的房判成读过。
     */
    const logSeqs: Record<string, number> = { ...state?.logSeqs };
    for (const entry of entries) {
        if (entry.seq === undefined) continue;
        const key = entry.chat ?? entry.room ?? '';
        if (entry.seq > (logSeqs[key] ?? 0)) logSeqs[key] = entry.seq;
    }
    return {
        // `turn` 只由 `commit` 推进（与文件版的 checkpoint 同口径）：行里带的 turn 是「这条属于第几轮」，
        // 拿它兜会让「还没收尾的轮」被当成已推进 —— `db.test` 的未收尾轮用例正是钉这个。
        turn: state?.turn ?? 0,
        collapsed: state?.collapsed ?? 0,
        entries,
        logSeqs,
        ...(state?.usage === undefined ? {} : { usage: state.usage as JournalSnapshot['usage'] }),
        ...(state?.closedTurnId === undefined ? {} : { closedTurnId: state.closedTurnId }),
        ...(state?.openUsage === undefined ? {} : { openTurnUsage: state.openUsage }),
    };
}

/**
 * 压缩后的行同步：把「已不在 `snapshot.entries` 里的」老行打 `retired_at`。
 *
 * 语义等价于原来的「整份 checkpoint 重写」：压缩后的活条目 = 一条 `note` + 保留的尾巴，
 * 而那条 `note` 是 `recordNote` 刚插的（最新 seq）、尾巴是**最后 n 条**活行 —— 于是
 * 「留最后 n 条、其余作废」就够，不需要比对内容。
 *
 * **不删行**（用户 2026-12-12 定：不定期删除，不设 TTL）。作废行只是不再参与读取，
 * 定期/按需清理走显式命令（u258）。
 */
export function retireToSnapshot(db: DbWriter, botId: string, snapshot: JournalSnapshot): number {
    const live = db
        .prepare(
            'SELECT seq FROM agent_session_messages WHERE bot_id = ? AND retired_at IS NULL ORDER BY seq ASC',
        )
        .all(botId) as Array<{ seq: number }>;
    // 保留：snapshot 里的 note（刚插入）+ 压缩保留的尾巴 → 条数就是 snapshot.entries.length
    const keep = snapshot.entries.length;
    const drop = live.length - keep;
    if (drop <= 0) return 0;
    const cut = live[drop - 1];
    if (cut === undefined) return 0;
    const now = Date.now();
    db.prepare('UPDATE agent_session_messages SET retired_at = ? WHERE bot_id = ? AND retired_at IS NULL AND seq <= ?').run(
        now,
        botId,
        cut.seq,
    );
    return drop;
}

/** 轮开始：记下「这一轮还没闭合」（崩溃后靠它补一条结算行） */
export function beginTurnInState(db: DbWriter, botId: string, _turn: JournalTurn): void {
    const state = readBotSessionState(db, botId, SESSION_TABLES);
    if (state === undefined) return;
    const { openUsage: _cleared, ...rest } = state;
    writeBotSessionState(db, botId, rest, SESSION_TABLES);
}

/**
 * 行与快照对齐（`commit` 调用时）。
 *
 * 常态（每轮收尾）是「行数 = 快照条数」，直接返回；两种情况才动：
 *   · 快照比行少（行只增不减的旧库）→ 把最老的那些行作废（`retireToSnapshot`，**不删**）；
 *   · `rewritten`（压缩收尾）→ 整份重来：压缩后的**顺序变了**（摘要行从末尾跑到开头），
 *     只作废旧行会让 `load()` 把摘要读到最后一条 —— 那时上下文语义就错了；
 *   · 快照比行多（测试里直接 `commit({entries})`、迁移回填）→ 作废现有活行、整份重插，
 *     避免「快照是唯一真源」和「行只增不减」打架。
 */
export function syncRowsToSnapshot(
    db: DbWriter,
    botId: string,
    snapshot: JournalSnapshot,
    insert: (kind: BotMessageKind, entries: readonly TranscriptEntry[]) => void,
    /** 这次 commit 是压缩收尾 ⇒ 整份重写（顺序也变了：摘要行跑到了开头） */
    rewritten = false,
): void {
    const live = db
        .prepare('SELECT COUNT(*) AS n FROM agent_session_messages WHERE bot_id = ? AND retired_at IS NULL')
        .get(botId) as { n: number };
    const keep = snapshot.entries.length;
    if (!rewritten && live.n === keep) return;
    if (!rewritten && live.n > keep) {
        retireToSnapshot(db, botId, snapshot);
        return;
    }
    db.prepare('UPDATE agent_session_messages SET retired_at = ? WHERE bot_id = ? AND retired_at IS NULL').run(Date.now(), botId);
    // 逐条按快照顺序插：按 kind 分组插会把顺序打乱（压缩后摘要行必须排在最前）
    for (const entry of snapshot.entries) {
        const kind: BotMessageKind = entry.origin === 'public' ? 'in' : entry.origin === 'self' ? 'out' : 'note';
        insert(kind, [entry]);
    }
}


/**
 * 运行时的 `SessionLog`：**只写表、只读表**（2026-12-12，u258）。
 *
 * 文件版（`session-journal.ts` 的 `createSessionJournal`）从这一刻起只剩迁移在用：
 * 升级时把历史 jsonl 一次搬进 `bot_messages` / `bot_session_state`，之后运行时不再读写任何文件
 *（用户 2026-12-12：「都先改掉，先放弃文件，再看看什么东西真的需要文件」）。
 *
 * 三个旁证里的 `toolStart` / `step` **先降为 no-op**：它们本来就只给排查看
 * （工具调用留痕 / 重试过程），不进上下文、不影响任何判断。搬到 otel span 之后再补；
 * 现在写进文件反而会让人以为「文件还在用」。
 *
 * `recordCompact` 不再是 no-op（2026-12-22，任务 #179）：压缩价得查 —— 每次压缩（= 关一个
 * 上下文段）落一行 `agent_context_compactions`（位置 / 预算 / 来源 / 原因 / 丢了多少 / 摘要）。
 */
/** 表版日志的可选依赖（不传 = 不写 account_id，测试 / 无 model.yaml 环境） */
export interface TableSessionJournalOptions {
    /** 模型账号稳定身份（B1）：model_key → account_id；解析不了返回 null */
    readonly resolveAccountId?: (modelKey: string | null | undefined) => string | null;
}

export function createTableSessionJournal(
    db: DbWriter,
    botId: string,
    options: TableSessionJournalOptions = {},
): SessionLog {
    const insert = db.prepare(
        'INSERT OR IGNORE INTO agent_session_messages (bot_id, at, turn, kind, source, from_bot_id, from_bot_seq, meta, message, search_text) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    const insertRequest = db.prepare(
        'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, account_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at, started_at, app_version, prefix_verdict, reasoning_tokens, total_tokens, usage_raw, response_id, ttft_ms, error_code, http_status, usage_source) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    /** bot 归哪个 chat（`agent_bots.domain_id`；老 fixture 没有这行时留空串） */
    const chatIdOf = (): string => {
        try {
            const row = db.prepare('SELECT domain_id FROM agent_bots WHERE id = ?').get(botId) as
                | { domain_id?: string | null }
                | undefined;
            return typeof row?.domain_id === 'string' ? row.domain_id : '';
        } catch {
            return '';
        }
    };
    const insertRows = (kind: BotMessageKind, entries: readonly TranscriptEntry[]): void => {
        const at = Date.now();
        for (const entry of entries) {
            const anyEntry = entry as unknown as Record<string, unknown>;
            const source =
                kind !== 'in'
                    ? null
                    : (typeof anyEntry['messageId'] === 'string'
                          ? (anyEntry['messageId'] as string)
                          : (entry.chat ?? entry.room) === undefined || entry.seq === undefined
                            ? null
                            : `${entry.chat ?? entry.room}:${entry.seq}`);
            const meta: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(anyEntry)) {
                if (key === 'message' || key === 'messageId' || value === undefined) continue;
                meta[key] = value;
            }
            insert.run(
                botId,
                at,
                entry.turn ?? null,
                kind,
                source,
                (entry.chat ?? entry.room) ?? null,
                entry.seq ?? null,
                Object.keys(meta).length === 0 ? null : JSON.stringify(meta),
                JSON.stringify(entry.message ?? null),
                extractSessionText(entry.message, true),
            );
        }
    };
    return {
        load: (): JournalSnapshot | undefined => loadSnapshotFromTable(db, botId),
        begin(turn: JournalTurn): void {
            beginTurnInState(db, botId, turn);
        },
        append(entries: readonly TranscriptEntry[]): void {
            insertRows('out', entries);
        },
        recordIn(entries: readonly TranscriptEntry[]): void {
            insertRows('in', entries);
        },
        recordNote(entry: TranscriptEntry): void {
            insertRows('note', [entry]);
        },
        /* 排查用旁证：先不落（见上面注释）。搬 otel 之后再补，不写文件。 */
        toolStart(): void {},
        step(_record: JournalStep): void {},
        usage(record: JournalUsageRecord): void {
            /*
             * 2026-12-16（#17）：每请求一条账落 `agent_turn_requests`（花费统计真源）——
             * 与下面「未闭合轮累加」同一刻写：进程崩了这一步的账也还在，不用等轮末结算。
             * cache / cost 没报就写 NULL（「不知道」不写 0）。
             */
            const now = Date.now();
            insertRequest.run(
                chatIdOf(),
                botId,
                record.turn,
                record.turnId,
                record.step,
                record.kind ?? 'main',
                record.modelKey,
                // 双写（B1）：model_key 是展示快照，account_id 是稳定身份（解析不了 = NULL）
                options.resolveAccountId?.(record.modelKey) ?? null,
                record.usage.inputTokens,
                record.usage.outputTokens,
                record.usage.cacheReadTokens ?? null,
                record.usage.cacheWriteTokens ?? null,
                record.cost ?? null,
                record.durationMs ?? null,
                record.status ?? null,
                record.finishReason ?? null,
                now,
                // 请求起始时刻（#272）：`at` 仍是落账/结束时刻；老调用方不带 → NULL（读侧近似回填）
                record.startedAt ?? null,
                record.appVersion ?? null,
                record.prefixVerdict === undefined ? null : JSON.stringify(record.prefixVerdict),
                record.reasoningTokens ?? null,
                record.totalTokens ?? null,
                record.usageRaw === undefined ? null : JSON.stringify(record.usageRaw),
                record.responseId ?? null,
                record.ttftMs ?? null,
                record.errorCode ?? null,
                record.httpStatus ?? null,
                record.usageSource ?? null,
            );
            const state = readBotSessionState(db, botId, SESSION_TABLES) ?? {
                turn: record.turn,
                collapsed: 0,
                logSeqs: {},
            };
            writeBotSessionState(
                db,
                botId,
                { ...state, openUsage: addOpenUsage(state.openUsage, record) },
                SESSION_TABLES,
            );
        },
        commit(snapshot: JournalSnapshot): void {
            const before = readBotSessionState(db, botId, SESSION_TABLES);
            syncRowsToSnapshot(
                db,
                botId,
                snapshot,
                (kind, entries) => insertRows(kind, entries),
                (before?.collapsed ?? 0) !== snapshot.collapsed,
            );
            writeBotSessionState(
                db,
                botId,
                {
                    turn: snapshot.turn,
                    collapsed: snapshot.collapsed,
                    ...(snapshot.closedTurnId === undefined ? {} : { closedTurnId: snapshot.closedTurnId }),
                    logSeqs: snapshot.logSeqs,
                    ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
                },
                SESSION_TABLES,
            );
        },
        recordCompact(detail: CompactJournalDetail): void {
            /*
             * 一次压缩（= 关闭一个上下文段）= 一行结算（任务 #179）。
             *
             * 字段口径与 `CompactJournalDetail` 一一对应：
             *   · context_id / chat_id / bot_id / turn / turn_id：归属与对号（span 同值）；
             *   · strategy / origin / reason / source：谁因为什么触发；
             *   · dropped + before/after：压了多少；
             *   · summarized / summaryChars / summaryError / summary*：摘要成没成 + 它自己花的量
             *     （不存摘要全文 —— 全文在 checkpoint 首条 note 里，避免两份真源）；
             *   · budget_keep_turns / retained_from_seq / turn_from / turn_to：预算与位置。
             *
             * 写失败不挡对话（压缩已经生效，账只是审计）—— 与 saveContextState 同一个口径。
             */
            const parsed = Date.parse(detail.at);
            const at = Number.isFinite(parsed) ? parsed : Date.now();
            const usage = detail.summaryUsage;
            const chatId = chatIdOf();
            try {
                /*
                 * 连续压缩保护（loop-guard）：同一 (chat, bot) 10 分钟内压缩 ≥2 次 → 告警一行。
                 * 只记日志，不改压缩行为（触发线 / keepTurns 仍归人 / 配置）。
                 */
                const recent = db
                    .prepare(
                        'SELECT at FROM agent_context_compactions WHERE chat_id = ? AND bot_id = ? AND at >= ? AND at <= ?',
                    )
                    .all(chatId, botId, at - COMPACTION_LOOP_WINDOW_MS, at) as Array<{ at?: unknown }>;
                const hit = detectCompactionLoop(
                    [...recent.map((row) => Number(row.at ?? 0)), at],
                    { windowMs: COMPACTION_LOOP_WINDOW_MS },
                );
                if (hit.loop) {
                    // 走和压缩结算行同一个 app logger（不再用 console.warn：裸 stderr 行进不了 app log，
                    // 也没有 level / source / 字段可查）
                    journalLog.emit({
                        severityNumber: SeverityNumber.WARN,
                        body: `[compact-loop] 连续压缩：chat=${chatId} bot=${botId} ${String(hit.count)} 次 / ${String(
                            Math.round(hit.windowMs / 60_000),
                        )} 分钟（本次 turn=${detail.turnId} context=${detail.contextId ?? '-'}）`,
                        attributes: {
                            'diy.compact_loop.chat_id': chatId,
                            'diy.compact_loop.bot_id': botId,
                            'diy.compact_loop.count': hit.count,
                            'diy.compact_loop.window_ms': hit.windowMs,
                            'diy.compact_loop.at': localISOString(new Date(at)),
                            ...(hit.since === null ? {} : { 'diy.compact_loop.prev_at': localISOString(new Date(hit.since)) }),
                            'diy.compact_loop.turn_id': detail.turnId,
                            'diy.compact_loop.context_id': detail.contextId ?? '-',
                        },
                    });
                }
            } catch {
                /* 告警是旁证：查不到不挡落账 */
            }
            try {
                db.prepare(
                    'INSERT INTO agent_context_compactions (' +
                        'context_id, chat_id, bot_id, turn, turn_id, at, strategy, origin, reason, source, ' +
                        'dropped, before_entries, before_chars, after_entries, after_chars, duration_ms, summarized, ' +
                        'summary_chars, summary_error, summary_input_tokens, summary_output_tokens, ' +
                        'summary_cache_read_tokens, summary_cache_write_tokens, budget_keep_turns, ' +
                        'retained_from_seq, turn_from, turn_to' +
                        ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                ).run(
                    detail.contextId ?? `ctx-${detail.turnId}-${at}`,
                    chatId,
                    botId,
                    detail.turn,
                    detail.turnId,
                    at,
                    detail.strategy,
                    detail.origin ?? null,
                    detail.reason ?? null,
                    detail.source ?? null,
                    detail.dropped,
                    detail.before.entries,
                    detail.before.chars,
                    detail.after.entries,
                    detail.after.chars,
                    detail.durationMs,
                    detail.summarized ? 1 : 0,
                    detail.summaryChars ?? null,
                    detail.summaryError ?? null,
                    usage?.inputTokens ?? null,
                    usage?.outputTokens ?? null,
                    usage?.cacheReadTokens ?? null,
                    usage?.cacheWriteTokens ?? null,
                    detail.budget?.keepTurns ?? null,
                    detail.retainedFromSeq ?? null,
                    detail.turnFrom ?? null,
                    detail.turnTo ?? null,
                );
            } catch (error) {
                journalLog.emit({
                    severityNumber: SeverityNumber.WARN,
                    body: '压缩结算行写入失败',
                    attributes: { botId, turnId: detail.turnId },
                    exception: error,
                });
            }
        },
        loadContextState(): PersistedContextState | undefined {
            try {
                const row = db
                    .prepare('SELECT context_state FROM agent_session_state WHERE bot_id = ?')
                    .get(botId) as { context_state?: string | null } | undefined;
                if (typeof row?.context_state !== 'string' || row.context_state === '') return undefined;
                return JSON.parse(row.context_state) as PersistedContextState;
            } catch {
                return undefined;
            }
        },
        saveContextState(state: PersistedContextState): void {
            try {
                db.prepare(
                    'INSERT INTO agent_session_state (bot_id, context_state, updated_at) VALUES (?,?,?) ' +
                        'ON CONFLICT(bot_id) DO UPDATE SET context_state = excluded.context_state, updated_at = excluded.updated_at',
                ).run(botId, JSON.stringify(state), Date.now());
            } catch {
                /* 快照写失败不挡对话：下一次换段 / open 会重建 */
            }
        },
    };
}
