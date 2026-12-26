// history.ts —— 历史检索与还原系统（RFC v2 / 批 8）的数据层原语。
//
// 四个原语：overview（工作单元目录）/ search（跨源定位：过滤 + 游标 + 预算 + coverage）/
// get（按 Resource Ref 取原文，切片续读）/ related（关系追踪）。
//
// 设计真源：`docs/plans/2026-12-19-history-lookup-design.md`。
// 关键取舍：
//   · 原文不搬迁（各源表仍是 SoT）；这里只做派生索引与统一协议（ref 对 bot 不透明）。
//   · 搜索匹配 `search_text`（抽取后的纯文本），不再 LIKE 原始 JSON（修「搜 user 命中所有 role」）。
//   · 游标是 opaque cursor：服务端编码查询指纹 + 各源位置；查询条件变了就报 cursor-mismatch。
//   · 搜索只返回片段 + 坐标 + contentLength；全文由 get 分片续读（nextOffset 不断链）。
//   · 搜索无结果 ≠ 不存在：响应带 coverage（哪些源查了 / 索引状态 / 是否还有更多）。

import { estimateTokensOf } from '@diy-agent/compaction';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { DbReader, DbWriter } from '@diy-agent/sqlite';
import type { SQLInputValue } from 'node:sqlite';

import { localDateKey } from '@diy-agent/time';

import { extractItemText, extractSessionText, sessionMessageRole, toolOutputPreview } from './history-text.js';

// ─── 类型 ────────────────────────────────────────────────

export type HistoryScope = 'conversation' | 'decision' | 'execution' | 'work' | 'artifact' | 'memory';

export type HistorySource = 'chat' | 'session' | 'journal' | 'work' | 'artifact';

export interface HistoryBudget {
    maxResults?: number;
    maxOutputChars?: number;
    maxSnippetChars?: number;
}

export interface HistoryCursor {
    v: 1;
    kind: 'overview' | 'search';
    q: string;
    snapshotAt: number;
    /** search 排序位置（(at, rank, seq) 降序） */
    at?: number;
    rank?: number;
    seq?: number;
    /** overview(work) 的 offset 游标 */
    offset?: number;
    /** overview(turn) 的 beforeTurn */
    beforeTurn?: number;
}

export interface HistoryLocation {
    chatId?: string;
    botId?: string;
    turn?: number | null;
    seq?: number;
    turnId?: string;
    entryId?: string;
    requirementId?: string;
    batchId?: string;
    [key: string]: unknown;
}

export interface HistoryRow {
    ref: string;
    category: HistoryScope;
    source: HistorySource;
    type: string;
    at: number;
    title: string;
    snippet: string;
    contentLength: number;
    score?: number;
    location: HistoryLocation;
    evidenceLevel: 'E0' | 'E1' | 'E2' | 'E3';
    status?: string;
    supersededBy?: string;
    /** 已被压缩折叠的会话行（`retired_at IS NOT NULL`）；只在 session 源上有 */
    retired?: boolean;
    relatedCount: number;
    /** 内部排序依据（不出现在响应里） */
    _sort?: { at: number; rank: number; seq: number; table: string };
}

interface HistoryRowPublic extends Omit<HistoryRow, '_sort'> {
    /* 输出前把 _sort 剔掉 */
}

export interface HistoryCoverage {
    sourcesQueried: string[];
    sourcesAvailable: string[];
    complete: boolean;
    missingSources: string[];
    indexStatus: Record<string, string>;
    searchedThrough: Record<string, number | null>;
    snapshotAt: number;
}

export interface HistorySearchInput {
    q?: string;
    scope?: HistoryScope[];
    filters?: {
        time?: { from?: number; to?: number };
        chatId?: string;
        chatIds?: string[];
        agentId?: string;
        kinds?: string[];
        source?: HistorySource[];
        status?: string[];
        batchId?: string;
        requirementId?: string;
        tool?: string;
        /** 轮号 / seq 区间（兼容 `chat.sessionHistory` 的旧参数） */
        turnFrom?: number;
        turnTo?: number;
        seqFrom?: number;
        seqTo?: number;
        /** session 源是否含已折叠的退休行（缺省 true）；别的源忽略 */
        includeRetired?: boolean;
    };
    order?: 'time' | 'relevance';
    cursor?: string;
    limit?: number;
    snippet?: { before?: number; after?: number };
    snippetChars?: number;
    budget?: HistoryBudget;
}

// ─── ref 规范 ────────────────────────────────────────────

export const HISTORY_REF_PREFIX = 'history://';

export interface ParsedRef {
    category: string;
    source: string;
    /** `history://` 之后按 `/` 切开的全部分段（含 category/source） */
    segments: string[];
}

export function buildRef(category: string, source: string, ...locator: Array<string | number>): string {
    return `${HISTORY_REF_PREFIX}${[category, source, ...locator.map(String)].join('/')}`;
}

export function parseRef(ref: string): ParsedRef {
    if (!ref.startsWith(HISTORY_REF_PREFIX)) {
        throw new Error(`history/ref-invalid：ref 必须以 ${HISTORY_REF_PREFIX} 开头（收到：${ref.slice(0, 80)}）`);
    }
    const body = ref.slice(HISTORY_REF_PREFIX.length);
    const segments = body.split('/').filter((s) => s !== '');
    if (segments.length < 2) throw new Error(`history/ref-invalid：缺少 category/source（收到：${ref}）`);
    return { category: segments[0] ?? '', source: segments[1] ?? '', segments };
}

// ─── 小工具 ──────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
}

function num(value: unknown): number | undefined {
    if (value === null || value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

function ceilLimit(value: number | undefined, fallback: number, max: number): number {
    const n = value === undefined ? fallback : Math.floor(value);
    return Math.min(max, Math.max(1, n));
}

function tableExists(db: DbReader, name: string): boolean {
    return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function columnsOf(db: DbReader, table: string): Set<string> {
    try {
        return new Set(
            (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
        );
    } catch {
        return new Set();
    }
}

function parseJson(value: unknown): unknown {
    if (typeof value !== 'string' || value === '') return undefined;
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

function flat(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

function titleOf(text: string, fallback: string): string {
    const line = flat(text).slice(0, 80);
    return line === '' ? fallback : line;
}

function snippetOf(text: string, q: string, before: number, after: number, hardMax?: number): string {
    const flatText = flat(text);
    const max = hardMax ?? before + after;
    if (flatText === '') return '';
    if (flatText.length <= max) return flatText;
    if (q !== '') {
        for (const term of q.split(/\s+/).filter((t) => t !== '')) {
            const idx = flatText.toLowerCase().indexOf(term.toLowerCase());
            if (idx >= 0) {
                const start = Math.max(0, idx - before);
                const end = Math.min(flatText.length, start + max);
                return `${start > 0 ? '…' : ''}${flatText.slice(start, end)}${end < flatText.length ? '…' : ''}`;
            }
        }
    }
    return `${flatText.slice(0, max)}…`;
}

// ─── 游标编码（opaque）───────────────────────────────────

function encodeCursor(cursor: HistoryCursor): string {
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string | undefined): HistoryCursor | undefined {
    if (raw === undefined || raw === '') return undefined;
    try {
        const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<HistoryCursor>;
        if (parsed.v !== 1 || (parsed.kind !== 'overview' && parsed.kind !== 'search')) {
            throw new Error('bad cursor shape');
        }
        return parsed as HistoryCursor;
    } catch {
        throw new Error('history/cursor-invalid：游标无效（传回上一页返回的 nextCursor 即可，不要自己拼）');
    }
}

function queryFingerprint(kind: string, payload: unknown): string {
    return createHash('sha1')
        .update(JSON.stringify([kind, payload]))
        .digest('hex')
        .slice(0, 16);
}

function checkCursor(
    input: { cursor?: string } | undefined,
    kind: HistoryCursor['kind'],
    fingerprint: string,
): HistoryCursor | undefined {
    const cursor = decodeCursor(input?.cursor);
    if (cursor === undefined) return undefined;
    if (cursor.kind !== kind || cursor.q !== fingerprint) {
        throw new Error(
            'history/cursor-mismatch：游标属于另一次查询（查询条件变了）。请去掉 cursor 从头搜，不要混用两页',
        );
    }
    return cursor;
}

// ─── 迁移期重算（130 / 批 21 u36）────────────────────────

/**
 * 把三张源表里 `search_text IS NULL` 的行重算一遍（**迁移期一次性**调用，见迁移 130）。
 *
 * 不再有启动后台回填：回填只在数据移植里做（一次、跟迁移事务走）；平时的写入路径
 * （appendItem / 会话日志 / appendJournal）自带 `search_text`。没有老库的新库上三表
 * 没有 NULL 行 → 零次 UPDATE、零成本。
 */
export function reindexHistorySearch(db: DbWriter): { chat: number; session: number; journal: number } {
    const out = { chat: 0, session: 0, journal: 0 };
    const hasSearchText = (table: string): boolean => tableExists(db, table) && columnsOf(db, table).has('search_text');
    const update = (table: string, rawColumn: string, toText: (raw: unknown) => string): number => {
        if (!hasSearchText(table)) return 0;
        const rows = db
            .prepare(`SELECT seq, ${rawColumn} AS raw FROM ${table} WHERE search_text IS NULL ORDER BY seq`)
            .all() as Array<{ seq: number; raw: unknown }>;
        if (rows.length === 0) return 0;
        const stmt = db.prepare(`UPDATE ${table} SET search_text = ? WHERE seq = ?`);
        for (const row of rows) {
            let text = '';
            try {
                text = toText(row.raw);
            } catch {
                text = '';
            }
            stmt.run(text, row.seq);
        }
        return rows.length;
    };
    out.chat = update('chat_entries', 'item', (raw) => {
        const parsed = parseJson(raw);
        return extractItemText(parsed ?? raw, true);
    });
    out.session = update('agent_session_messages', 'message', (raw) => {
        const parsed = parseJson(raw);
        return extractSessionText(parsed ?? raw, true);
    });
    out.journal = update('work_journal', 'text', (raw) =>
        extractItemText({ type: 'chat', data: { text: raw ?? '' } }, true),
    );
    return out;
}

// ─── coverage ────────────────────────────────────────────

const ALL_SOURCES = ['chat', 'session', 'journal', 'work', 'artifact'] as const;

function indexStateOf(db: DbReader): {
    indexStatus: Record<string, string>;
    searchedThrough: Record<string, number | null>;
} {
    const indexStatus: Record<string, string> = {};
    const searchedThrough: Record<string, number | null> = {};
    if (tableExists(db, 'agent_history_index_state')) {
        for (const row of db.prepare('SELECT source, state FROM agent_history_index_state').all() as Array<{
            source: string;
            state: string;
        }>) {
            indexStatus[row.source] = row.state;
        }
    }
    const maxOf = (table: string): number | null => {
        if (!tableExists(db, table)) return null;
        return (db.prepare(`SELECT MAX(seq) AS m FROM ${table}`).get() as { m: number | null }).m;
    };
    searchedThrough['chat'] = maxOf('chat_entries');
    searchedThrough['session'] = maxOf('agent_session_messages');
    searchedThrough['journal'] = maxOf('work_journal');
    for (const source of ALL_SOURCES) indexStatus[source] = indexStatus[source] ?? 'indexed';
    return { indexStatus, searchedThrough };
}

function coverageOf(db: DbReader, queried: string[], snapshotAt: number, missing: string[]): HistoryCoverage {
    // 可用源由各 Source Adapter 自己回答（新来源注册进 HISTORY_SOURCE_ADAPTERS 就自动进 coverage）
    const available = HISTORY_SOURCE_ADAPTERS.filter((adapter) => adapter.available(db)).map(
        (adapter) => adapter.source,
    );
    const { indexStatus, searchedThrough } = indexStateOf(db);
    const missingSet = new Set([
        ...missing,
        ...queried.filter((s) => !available.includes(s as (typeof ALL_SOURCES)[number])),
    ]);
    const complete = missingSet.size === 0 && queried.every((s) => (indexStatus[s] ?? 'indexed') === 'indexed');
    return {
        sourcesQueried: queried,
        sourcesAvailable: available,
        complete,
        missingSources: [...missingSet],
        indexStatus,
        searchedThrough,
        snapshotAt,
    };
}

// ─── 源标识 / 映射 ───────────────────────────────────────

const SCOPE_ALL: HistoryScope[] = ['conversation', 'decision', 'execution', 'work', 'artifact', 'memory'];

/** 物理源排序权重（值越大越新优先；仅用于同一毫秒内的稳定次序与游标比较） */
const RANK = {
    artifact: 1,
    requirement: 2,
    batch: 3,
    task: 4,
    journal: 5,
    session: 6,
    chat: 7,
} as const;

function beforeCond(
    rank: number,
    cursor: HistoryCursor | undefined,
    alias: string,
): { sql: string; params: SQLInputValue[] } {
    if (cursor === undefined || cursor.at === undefined || cursor.rank === undefined || cursor.seq === undefined) {
        return { sql: '', params: [] };
    }
    const { at, rank: curRank, seq } = cursor;
    // 降序：(at, rank, seq)；位于游标之后（更旧/更小）的行
    if (rank < curRank) {
        return { sql: ` AND ${alias}.at <= ?`, params: [at] };
    }
    if (rank > curRank) {
        return { sql: ` AND ${alias}.at < ?`, params: [at] };
    }
    return { sql: ` AND (${alias}.at < ? OR (${alias}.at = ? AND ${alias}.seq < ?))`, params: [at, at, seq] };
}

function qMatchesFts(terms: string[]): boolean {
    return terms.every((t) => [...t].length >= 3);
}

function escapeLike(term: string): string {
    return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 给某张表的 search_text 构造 q 条件（FTS trigram，<3 字词回退 LIKE） */
function qCond(
    alias: string,
    termList: string[],
    ftsTable: string | undefined,
): { sql: string; params: SQLInputValue[] } {
    if (termList.length === 0) return { sql: '', params: [] };
    if (ftsTable !== undefined && qMatchesFts(termList)) {
        const match = termList.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
        return {
            sql: ` AND ${alias}.seq IN (SELECT rowid FROM ${ftsTable} WHERE ${ftsTable} MATCH ?)`,
            params: [match],
        };
    }
    return {
        sql: termList.map(() => ` AND COALESCE(${alias}.search_text, '') LIKE ? ESCAPE '\\'`).join(''),
        params: termList.map((t) => `%${escapeLike(t)}%`),
    };
}

// ─── overview ────────────────────────────────────────────

export interface HistoryOverviewInput {
    id?: string;
    scope?: 'all' | 'turn' | 'work';
    from?: number;
    to?: number;
    topic?: string;
    cursor?: string;
    limit?: number;
    budget?: HistoryBudget;
}

export interface HistoryOverviewItem {
    ref: string;
    kind: 'turn' | 'requirement' | 'batch' | 'task';
    date?: string;
    at: number;
    turn?: number;
    turnId?: string;
    chatId?: string;
    topic?: string;
    number?: number;
    title?: string;
    userIntent?: string;
    result?: string;
    status?: string;
    sources: string[];
    related: number;
    tools?: Array<{ name: string; count: number; errors: number }>;
    cost?: number;
    tokensIn?: number;
    tokensOut?: number;
    steps?: number;
    compacted?: boolean;
    sessionBotId?: string;
    sessionSeq?: [number, number];
    entrySeq?: [number, number];
}

export interface HistoryOverviewResult {
    items: HistoryOverviewItem[];
    nextCursor: string | null;
    hasMore: boolean;
    /** 统一响应协议（RFC §6）：每次响应必带 budget */
    budget: HistoryOverviewBudget;
    coverage: HistoryCoverage;
}

export interface HistoryOverviewBudget {
    maxResults: number;
    maxOutputChars: number;
    usedChars: number;
}

function overviewBudgetOf(
    items: HistoryOverviewItem[],
    limit: number,
    input: HistoryOverviewInput,
): HistoryOverviewBudget {
    return {
        maxResults: limit,
        maxOutputChars: Math.max(500, Math.floor(input.budget?.maxOutputChars ?? 4000)),
        usedChars: JSON.stringify(items).length,
    };
}

function resolveBotIdOfChat(db: DbReader, chatId: string): string | undefined {
    if (!tableExists(db, 'agent_bots')) return undefined;
    const row = db
        .prepare('SELECT id FROM agent_bots WHERE domain_id = ? AND deleted_at IS NULL ORDER BY rowid LIMIT 1')
        .get(chatId) as { id?: string } | undefined;
    return typeof row?.id === 'string' ? row.id : undefined;
}

function overviewTurns(db: DbReader, input: HistoryOverviewInput, id: string): HistoryOverviewResult {
    const limit = ceilLimit(input.budget?.maxResults ?? input.limit, 20, 50);
    const fp = queryFingerprint('overview-turn', {
        id,
        scope: input.scope ?? 'turn',
        from: input.from,
        to: input.to,
        topic: input.topic,
        order: 'turn-desc',
    });
    const cursor = checkCursor(input, 'overview', fp);
    const snapshotAt = cursor?.snapshotAt ?? Date.now();
    const beforeTurn = cursor?.beforeTurn;
    if (!tableExists(db, 'chat_entries')) {
        return {
            items: [],
            nextCursor: null,
            hasMore: false,
            budget: overviewBudgetOf([], limit, input),
            coverage: coverageOf(db, ['chat'], snapshotAt, []),
        };
    }
    const params: SQLInputValue[] = [id];
    let where = 'chat_id = ? AND turn IS NOT NULL';
    if (beforeTurn !== undefined) {
        where += ' AND turn < ?';
        params.push(beforeTurn);
    }
    if (input.from !== undefined) {
        where += ' AND at >= ?';
        params.push(input.from);
    }
    if (input.to !== undefined) {
        where += ' AND at <= ?';
        params.push(input.to);
    }
    if (input.topic !== undefined && input.topic !== '') {
        where += " AND COALESCE(search_text,'') LIKE ? ESCAPE '\\'";
        params.push(`%${escapeLike(input.topic)}%`);
    }
    const groups = db
        .prepare(
            `SELECT turn, MAX(turn_id) AS turn_id, MIN(at) AS started, MAX(at) AS ended ` +
                `FROM chat_entries WHERE ${where} GROUP BY turn ORDER BY turn DESC LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<{ turn: number; turn_id: string | null; started: number; ended: number }>;
    const hasMore = groups.length > limit;
    const page = groups.slice(0, limit);
    if (page.length === 0) {
        return {
            items: [],
            nextCursor: null,
            hasMore: false,
            budget: overviewBudgetOf([], limit, input),
            coverage: coverageOf(
                db,
                ['chat', ...(tableExists(db, 'agent_session_messages') ? ['session'] : [])],
                snapshotAt,
                [],
            ),
        };
    }
    const turns = page.map((g) => g.turn);
    const questions = turns.map(() => '?').join(',');
    const entries = db
        .prepare(
            `SELECT seq, turn, type, author_role, at, item_id, COALESCE(search_text,'') AS text, ` +
                `json_extract(item,'$.data.name') AS tool_name, json_extract(item,'$.data.kind') AS notice_kind ` +
                `FROM chat_entries WHERE chat_id = ? AND turn IN (${questions}) ORDER BY seq ASC`,
        )
        .all(id, ...turns) as Array<Record<string, unknown>>;
    const botId = resolveBotIdOfChat(db, id);
    const sessionRange = new Map<number, [number, number]>();
    const sessionCount = new Map<number, number>();
    if (botId !== undefined && tableExists(db, 'agent_session_messages')) {
        const rows = db
            .prepare(
                `SELECT turn, MIN(seq) AS a, MAX(seq) AS b, COUNT(*) AS n FROM agent_session_messages ` +
                    `WHERE bot_id = ? AND turn IN (${questions}) GROUP BY turn`,
            )
            .all(botId, ...turns) as Array<{ turn: number; a: number; b: number; n: number }>;
        for (const row of rows) {
            sessionRange.set(row.turn, [row.a, row.b]);
            sessionCount.set(row.turn, row.n);
        }
    }
    const turnFact = new Map<number, Record<string, unknown>>();
    if (tableExists(db, 'agent_turns')) {
        const facts = db
            .prepare(
                `SELECT turn, cost, usage, tool_calls FROM agent_turns WHERE chat_id = ? AND turn IN (${questions})`,
            )
            .all(id, ...turns) as Array<Record<string, unknown>>;
        for (const f of facts) {
            const t = num(f['turn']);
            if (t !== undefined) turnFact.set(t, f);
        }
    }
    const items: HistoryOverviewItem[] = page.map((g) => {
        const list = entries.filter((e) => num(e['turn']) === g.turn);
        const chats = list.filter((e) => str(e['type']) === 'chat');
        const userRow = chats.find((e) => str(e['author_role']) === 'human');
        const botRows = chats.filter((e) => str(e['author_role']) === 'bot');
        const replyRow = botRows[botRows.length - 1];
        const toolCount = new Map<string, { count: number; errors: number }>();
        for (const e of list) {
            if (str(e['type']) === 'tool') {
                const name = str(e['tool_name']) || 'tool';
                const cur = toolCount.get(name) ?? { count: 0, errors: 0 };
                cur.count += 1;
                toolCount.set(name, cur);
            }
        }
        const errorCount = list.filter((e) => str(e['type']) === 'error').length;
        const compacted = list.some((e) => {
            if (str(e['type']) !== 'notice') return false;
            return str(e['notice_kind']).includes('compact') || /折叠|压缩/.test(str(e['text']));
        });
        const fact = turnFact.get(g.turn);
        const usage = parseJson(fact?.['usage']);
        const usageRec = asRecord(usage);
        const seqs = list.map((e) => num(e['seq'])).filter((n): n is number => n !== undefined);
        const item: HistoryOverviewItem = {
            ref: buildRef('work', 'turn', id, g.turn),
            kind: 'turn',
            at: g.ended,
            turn: g.turn,
            chatId: id,
            topic: `第 ${g.turn} 轮`,
            userIntent: userRow === undefined ? '' : titleOf(str(userRow['text']), ''),
            result: replyRow === undefined ? '' : titleOf(str(replyRow['text']), ''),
            sources: [
                'chat',
                ...(sessionCount.get(g.turn) !== undefined ? ['session'] : []),
                ...(errorCount + toolCount.size > 0 ? ['execution'] : []),
                ...(compacted ? ['memory'] : []),
            ],
            related: (sessionCount.get(g.turn) ?? 0) + list.length,
            tools: [...toolCount.entries()].map(([name, v]) => ({ name, count: v.count, errors: v.errors })),
            ...(errorCount > 0 ? { status: `${String(errorCount)} errors` } : {}),
            ...(compacted ? { compacted: true } : {}),
            ...(fact?.['cost'] !== null && fact?.['cost'] !== undefined ? { cost: num(fact['cost']) ?? 0 } : {}),
            ...(num(usageRec['inputTokens']) !== undefined ? { tokensIn: num(usageRec['inputTokens']) } : {}),
            ...(num(usageRec['outputTokens']) !== undefined ? { tokensOut: num(usageRec['outputTokens']) } : {}),
            ...(num(fact?.['tool_calls']) !== undefined ? { steps: num(fact?.['tool_calls']) } : {}),
            ...(g.turn_id === null || g.turn_id === undefined ? {} : { turnId: g.turn_id }),
            ...(botId === undefined ? {} : { sessionBotId: botId }),
            ...(sessionRange.has(g.turn) ? { sessionSeq: sessionRange.get(g.turn) as [number, number] } : {}),
            ...(seqs.length > 0 ? { entrySeq: [Math.min(...seqs), Math.max(...seqs)] as [number, number] } : {}),
            // 本地日期键：`toISOString().slice(0,10)` 是 UTC 日期，东八区 0~8 点会差一天
            date: localDateKey(new Date(g.ended)),
        };
        return item;
    });
    const lastTurn = page[page.length - 1]?.turn;
    const nextCursor =
        hasMore && lastTurn !== undefined
            ? encodeCursor({ v: 1, kind: 'overview', q: fp, snapshotAt, beforeTurn: lastTurn })
            : null;
    return {
        items,
        nextCursor,
        hasMore,
        budget: overviewBudgetOf(items, limit, input),
        coverage: coverageOf(
            db,
            ['chat', ...(tableExists(db, 'agent_session_messages') ? ['session'] : [])],
            snapshotAt,
            [],
        ),
    };
}

function overviewWork(db: DbReader, input: HistoryOverviewInput, id?: string): HistoryOverviewResult {
    const limit = ceilLimit(input.budget?.maxResults ?? input.limit, 20, 50);
    const fp = queryFingerprint('overview-work', {
        id,
        scope: input.scope ?? 'all',
        from: input.from,
        to: input.to,
        topic: input.topic,
    });
    const cursor = checkCursor(input, 'overview', fp);
    const snapshotAt = cursor?.snapshotAt ?? Date.now();
    const offset = cursor?.offset ?? 0;
    const items: HistoryOverviewItem[] = [];
    if (tableExists(db, 'work_tasks') && id === undefined) {
        // from / to / topic 要真的过滤（codex review：之前收了入参、也进了 cursor 指纹，但 SQL 没用）
        const conds: string[] = [];
        const params: SQLInputValue[] = [];
        if (input.from !== undefined) {
            conds.push('COALESCE(updated_at, created_at) >= ?');
            params.push(input.from);
        }
        if (input.to !== undefined) {
            conds.push('COALESCE(updated_at, created_at) <= ?');
            params.push(input.to);
        }
        if (input.topic !== undefined && input.topic.trim() !== '') {
            conds.push("COALESCE(title,'') LIKE ? ESCAPE '\\'");
            const pat = `%${escapeLike(input.topic.trim())}%`;
            params.push(pat);
        }
        const whereSql = conds.length === 0 ? '' : ` WHERE ${conds.join(' AND ')}`;
        const rows = db
            .prepare(
                `SELECT id, number, title, status, updated_at, created_at FROM work_tasks${whereSql} ` +
                    'ORDER BY updated_at DESC LIMIT ? OFFSET ?',
            )
            .all(...params, limit + 1, offset) as Array<Record<string, unknown>>;
        for (const row of rows.slice(0, limit)) {
            items.push({
                ref: buildRef('work', 'task', str(row['id'])),
                kind: 'task',
                chatId: str(row['id']),
                at: num(row['updated_at']) ?? num(row['created_at']) ?? 0,
                number: num(row['number']),
                title: str(row['title']),
                topic: str(row['title']),
                userIntent: '',
                result: '',
                status: str(row['status']),
                sources: ['work'],
                related: 0,
            });
        }
        const hasMore = rows.length > limit;
        return {
            items,
            nextCursor: hasMore
                ? encodeCursor({ v: 1, kind: 'overview', q: fp, snapshotAt, offset: offset + limit })
                : null,
            hasMore,
            budget: overviewBudgetOf(items, limit, input),
            coverage: coverageOf(db, ['work'], snapshotAt, []),
        };
    }
    // 工作单元目录：需求 + 批次统一按时间倒序混排（RFC §7.1：一行 = 一个工作单元，不拆两张表看）
    if (id !== undefined && (tableExists(db, 'work_requirements') || tableExists(db, 'work_batches'))) {
        const units: Array<{ item: HistoryOverviewItem; order: number; tie: string }> = [];
        if (tableExists(db, 'work_requirements')) {
            const rows = db
                .prepare(
                    'SELECT task_id, id, number, status, requirement, updated_at, created_at FROM work_requirements ' +
                        'WHERE task_id = ?',
                )
                .all(id) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const number = num(row['number']);
                units.push({
                    item: {
                        ref: buildRef('work', 'requirement', str(row['task_id']), str(row['id'])),
                        kind: 'requirement',
                        chatId: str(row['task_id']),
                        at: num(row['updated_at']) ?? num(row['created_at']) ?? 0,
                        ...(number === undefined ? {} : { number }),
                        topic: `#${String(number ?? '')} ${titleOf(str(row['requirement']), '')}`.trim(),
                        title: str(row['requirement']),
                        result: str(row['status']),
                        status: str(row['status']),
                        sources: ['work'],
                        related: 0,
                    },
                    order: num(row['updated_at']) ?? num(row['created_at']) ?? 0,
                    tie: `r:${String(number ?? 0).padStart(8, '0')}`,
                });
            }
        }
        if (tableExists(db, 'work_batches')) {
            const rows = db
                .prepare(
                    'SELECT task_id, id, title, requirements, status, created_at FROM work_batches WHERE task_id = ?',
                )
                .all(id) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const reqs = parseJson(row['requirements']);
                const title = str(row['title']);
                units.push({
                    item: {
                        ref: buildRef('work', 'batch', str(row['task_id']), str(row['id'])),
                        kind: 'batch',
                        chatId: str(row['task_id']),
                        at: num(row['created_at']) ?? 0,
                        topic: titleOf(`批 ${str(row['id'])} ${title}`, ''),
                        title,
                        userIntent: '',
                        result: str(row['status']),
                        status: str(row['status']),
                        sources: ['work'],
                        related: Array.isArray(reqs) ? reqs.length : 0,
                    },
                    order: num(row['created_at']) ?? 0,
                    tie: `b:${str(row['id'])}`,
                });
            }
        }
        const topic = (input.topic ?? '').trim().toLowerCase();
        const filtered = units.filter((u) => {
            if (input.from !== undefined && u.order < input.from) return false;
            if (input.to !== undefined && u.order > input.to) return false;
            if (topic === '') return true;
            return `${u.item.topic ?? ''} ${u.item.title ?? ''} ${u.item.userIntent ?? ''} ${u.item.result ?? ''}`
                .toLowerCase()
                .includes(topic);
        });
        filtered.sort((a, b) => b.order - a.order || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
        const page = filtered.slice(offset, offset + limit);
        const hasMore = filtered.length > offset + limit;
        const pageItems = page.map((u) => u.item);
        return {
            items: pageItems,
            nextCursor: hasMore
                ? encodeCursor({ v: 1, kind: 'overview', q: fp, snapshotAt, offset: offset + limit })
                : null,
            hasMore,
            budget: overviewBudgetOf(pageItems, limit, input),
            coverage: coverageOf(db, ['work'], snapshotAt, []),
        };
    }
    return {
        items,
        nextCursor: null,
        hasMore: false,
        budget: overviewBudgetOf(items, limit, input),
        coverage: coverageOf(db, ['work'], snapshotAt, []),
    };
}

export function historyOverview(db: DbReader, input: HistoryOverviewInput): HistoryOverviewResult {
    if (input.scope === 'work' || input.id === undefined) return overviewWork(db, input, input.id);
    if (input.scope === 'turn') return overviewTurns(db, input, input.id);
    // scope=all / 缺省：有 id 时先给该房间的轮目录（有界），不带 id 时给任务目录
    return overviewTurns(db, input, input.id);
}

// ─── search ──────────────────────────────────────────────

/**
 * 过滤 kinds 映射到 timeline（chat_entries）的 type 集合。
 *
 * 三种返回值别搞混（2026-12-19 codex review 抓到的）：
 *   · `undefined` —— 没给 kinds（不按 kind 过滤）；
 *   · `null` —— 给了 kinds 但里面**没有一个适用于 timeline**（journal-only 如 `decision`）→
 *     不能退回「不过滤」（那会返回全部 chat 行，比要的更宽）；调用方直接不查 chat 源；
 *   · `string[]` —— 要过滤的 type 列表。
 */
function mapTimelineKinds(kinds: string[] | undefined): string[] | null | undefined {
    if (kinds === undefined || kinds.length === 0) return undefined;
    const known = new Set(['chat', 'notice', 'tool', 'reasoning', 'error']);
    const out = new Set<string>();
    for (const k of kinds) {
        if (known.has(k)) out.add(k);
        else if (k === 'user_message' || k === 'user') out.add('chat');
        else if (k === 'assistant_message' || k === 'assistant') out.add('chat');
        else if (k === 'tool_call' || k === 'tool_result') out.add('tool');
        else if (k === 'summary') out.add('notice');
        else if (k === 'decision' || k === 'review' || k === 'pitfall' || k === 'progress' || k === 'learn')
            out.add('');
    }
    out.delete('');
    return out.size === 0 ? null : [...out];
}

function timelineTypeOf(row: Record<string, unknown>): string {
    const type = str(row['type']);
    if (type === 'chat') return str(row['author_role']) === 'human' ? 'user_message' : 'assistant_message';
    if (type === 'tool') return 'tool_call';
    if (type === 'notice') return str(row['notice_kind']).includes('compact') ? 'summary' : 'notice';
    return type;
}

interface SearchDraft {
    rows: HistoryRow[];
    queried: string[];
    missing: string[];
}

function snippetFor(text: string, input: HistorySearchInput): string {
    const before = input.snippet?.before ?? 100;
    const after = input.snippet?.after ?? 200;
    const cap = input.budget?.maxSnippetChars ?? input.snippetChars;
    const max = cap !== undefined && cap > 0 ? cap : before + after;
    if (max <= 0) return '';
    return snippetOf(text, (input.q ?? '').trim(), before, after, max);
}

function beforeCondExpr(
    rank: number,
    cursor: HistoryCursor | undefined,
    atExpr: string,
    seqExpr: string,
): { sql: string; params: SQLInputValue[] } {
    if (cursor === undefined || cursor.at === undefined || cursor.rank === undefined || cursor.seq === undefined) {
        return { sql: '', params: [] };
    }
    const { at, rank: curRank, seq } = cursor;
    if (rank < curRank) return { sql: ` AND ${atExpr} <= ?`, params: [at] };
    if (rank > curRank) return { sql: ` AND ${atExpr} < ?`, params: [at] };
    return { sql: ` AND (${atExpr} < ? OR (${atExpr} = ? AND ${seqExpr} < ?))`, params: [at, at, seq] };
}

function withWhere(where: string[], cur: { sql: string; params: SQLInputValue[] }): void {
    if (cur.sql !== '') {
        where.push(cur.sql.replace(/^ AND /, ''));
    }
}

function chatIdsOf(input: HistorySearchInput): string[] {
    return [...(input.filters?.chatId ? [input.filters.chatId] : []), ...(input.filters?.chatIds ?? [])];
}

function searchTimeline(
    db: DbReader,
    input: HistorySearchInput,
    terms: string[],
    cursor: HistoryCursor | undefined,
    limit: number,
    scopes: Set<HistoryScope>,
): SearchDraft {
    const result: SearchDraft = { rows: [], queried: [], missing: [] };
    if (!tableExists(db, 'chat_entries')) {
        if (scopes.has('conversation') || scopes.has('execution') || scopes.has('memory')) result.missing.push('chat');
        return result;
    }
    const categories = new Set<HistoryScope>();
    if (scopes.has('conversation')) categories.add('conversation');
    if (scopes.has('execution')) categories.add('execution');
    if (scopes.has('memory')) categories.add('memory');
    if (categories.size === 0) return result;
    if (input.filters?.source !== undefined && !input.filters.source.includes('chat')) return result;
    result.queried.push('chat');

    const where: string[] = ['1=1'];
    const params: SQLInputValue[] = [];
    const chatIds = chatIdsOf(input);
    if (chatIds.length > 0) {
        where.push(`e.chat_id IN (${chatIds.map(() => '?').join(',')})`);
        params.push(...chatIds);
    }
    if (input.filters?.time?.from !== undefined) {
        where.push('e.at >= ?');
        params.push(input.filters.time.from);
    }
    if (input.filters?.time?.to !== undefined) {
        where.push('e.at <= ?');
        params.push(input.filters.time.to);
    }
    if (input.filters?.agentId !== undefined) {
        where.push('e.author_id = ?');
        params.push(input.filters.agentId);
    }
    const kinds = mapTimelineKinds(input.filters?.kinds);
    // null = kinds 全是 journal-only（如 decision）：timeline 一条都不该命中（不能退回不过滤）
    if (kinds === null) return result;
    if (kinds !== undefined) {
        where.push(`e.type IN (${kinds.map(() => '?').join(',')})`);
        params.push(...kinds);
    }
    if (input.filters?.tool !== undefined) {
        where.push("e.type = 'tool' AND json_extract(e.item,'$.data.name') = ?");
        params.push(input.filters.tool);
    }
    if (input.filters?.turnFrom !== undefined) {
        where.push('e.turn >= ?');
        params.push(input.filters.turnFrom);
    }
    if (input.filters?.turnTo !== undefined) {
        where.push('e.turn <= ?');
        params.push(input.filters.turnTo);
    }
    if (input.filters?.seqFrom !== undefined) {
        where.push('e.seq >= ?');
        params.push(input.filters.seqFrom);
    }
    if (input.filters?.seqTo !== undefined) {
        where.push('e.seq <= ?');
        params.push(input.filters.seqTo);
    }
    const itemTypes: string[] = [];
    if (categories.has('conversation')) itemTypes.push('chat', 'reasoning', 'notice');
    if (categories.has('execution')) itemTypes.push('tool', 'error');
    const compactNotice = "(e.type = 'notice' AND json_extract(e.item,'$.data.kind') LIKE '%compact%')";
    if (categories.has('memory') && !categories.has('conversation') && !categories.has('execution')) {
        where.push(compactNotice);
    } else if (categories.has('memory') && itemTypes.length > 0) {
        where.push(`(e.type IN (${itemTypes.map(() => '?').join(',')}) OR ${compactNotice})`);
        params.push(...itemTypes);
    } else if (itemTypes.length > 0) {
        where.push(`e.type IN (${itemTypes.map(() => '?').join(',')})`);
        params.push(...itemTypes);
    }
    const q = qCond('e', terms, 'chat_entries_fts');
    if (q.sql !== '') {
        where.push(q.sql.replace(/^ AND /, ''));
        params.push(...q.params);
    }
    const cur = beforeCond(RANK.chat, cursor, 'e');
    withWhere(where, cur);
    params.push(...cur.params);
    const rows = db
        .prepare(
            `SELECT e.seq, e.chat_id, e.type, e.turn, e.turn_id, e.at, e.author_id, e.author_role, e.item_id, ` +
                `COALESCE(e.search_text,'') AS text, json_extract(e.item,'$.data.name') AS tool_name, ` +
                `json_extract(e.item,'$.data.kind') AS notice_kind ` +
                `FROM chat_entries e WHERE ${where.join(' AND ')} ORDER BY e.at DESC, e.seq DESC LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<Record<string, unknown>>;
    for (const row of rows) {
        const type = str(row['type']);
        const noticeKind = str(row['notice_kind']);
        const text = str(row['text']);
        const mapped = timelineTypeOf(row);
        const isCompactNotice = type === 'notice' && noticeKind.includes('compact');
        const category: HistoryScope =
            type === 'tool' || type === 'error' ? 'execution' : isCompactNotice ? 'memory' : 'conversation';
        // 当 scope 只含 conversation/execution 时，压缩 notice 不该混进来（除非 memory 也在 scope 里）
        if (isCompactNotice && !categories.has('memory')) continue;
        if (category === 'memory' && !categories.has('memory')) continue;
        if (category === 'execution' && !categories.has('execution')) continue;
        if (category === 'conversation' && !categories.has('conversation')) continue;
        const at = num(row['at']) ?? 0;
        const seq = num(row['seq']) ?? 0;
        const chatId = str(row['chat_id']);
        const authorRole = str(row['author_role']);
        const evidenceLevel: HistoryRow['evidenceLevel'] =
            type === 'tool' || type === 'error' || (type === 'chat' && authorRole === 'human')
                ? 'E0'
                : isCompactNotice
                  ? 'E3'
                  : 'E1';
        result.rows.push({
            ref: buildRef(category, 'chat', chatId, 'entry', seq),
            category,
            source: 'chat',
            type: mapped,
            at,
            title:
                type === 'tool'
                    ? `工具 ${str(row['tool_name']) || 'tool'}`
                    : titleOf(text, `${mapped} #${String(seq)}`),
            snippet: snippetFor(text, input),
            contentLength: text.length,
            location: {
                chatId,
                seq,
                turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
                ...(str(row['turn_id']) === '' ? {} : { turnId: str(row['turn_id']) }),
                ...(str(row['item_id']) === '' ? {} : { entryId: str(row['item_id']) }),
                ...(authorRole === '' ? {} : { author: authorRole }),
            },
            evidenceLevel,
            relatedCount: 0,
            _sort: { at, rank: RANK.chat, seq, table: 'chat' },
        });
    }
    return result;
}

function searchSession(
    db: DbReader,
    input: HistorySearchInput,
    terms: string[],
    cursor: HistoryCursor | undefined,
    limit: number,
    scopes: Set<HistoryScope>,
): SearchDraft {
    const result: SearchDraft = { rows: [], queried: [], missing: [] };
    if (!tableExists(db, 'agent_session_messages')) {
        if (scopes.has('conversation') || scopes.has('execution') || scopes.has('memory'))
            result.missing.push('session');
        return result;
    }
    const categories = new Set<HistoryScope>();
    if (scopes.has('conversation')) categories.add('conversation');
    if (scopes.has('execution')) categories.add('execution');
    if (scopes.has('memory')) categories.add('memory');
    if (categories.size === 0) return result;
    if (input.filters?.source !== undefined && !input.filters.source.includes('session')) return result;
    result.queried.push('session');
    const where: string[] = ['1=1'];
    const params: SQLInputValue[] = [];
    const chatIds = chatIdsOf(input);
    if (chatIds.length > 0) {
        where.push(`b.domain_id IN (${chatIds.map(() => '?').join(',')})`);
        params.push(...chatIds);
    }
    if (input.filters?.time?.from !== undefined) {
        where.push('m.at >= ?');
        params.push(input.filters.time.from);
    }
    if (input.filters?.time?.to !== undefined) {
        where.push('m.at <= ?');
        params.push(input.filters.time.to);
    }
    if (input.filters?.agentId !== undefined) {
        where.push('(m.bot_id = ? OR b.domain_id = ?)');
        params.push(input.filters.agentId, input.filters.agentId);
    }
    const roleExpr = "json_extract(m.message,'$.role')";
    if (input.filters?.includeRetired === false) where.push('m.retired_at IS NULL');
    if (input.filters?.turnFrom !== undefined) {
        where.push('m.turn >= ?');
        params.push(input.filters.turnFrom);
    }
    if (input.filters?.turnTo !== undefined) {
        where.push('m.turn <= ?');
        params.push(input.filters.turnTo);
    }
    if (input.filters?.seqFrom !== undefined) {
        where.push('m.seq >= ?');
        params.push(input.filters.seqFrom);
    }
    if (input.filters?.seqTo !== undefined) {
        where.push('m.seq <= ?');
        params.push(input.filters.seqTo);
    }
    if (input.filters?.tool !== undefined) {
        where.push("COALESCE(m.search_text,'') LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(input.filters.tool)}%`);
    }
    // 会话里的工具调用是 `role='assistant'` 消息里的 `tool-call` content part（codex review 抓到的：
    // 之前 execution 只看 `role='tool'` 行，漏了 invocation，只剩工具结果）
    const tcExpr = `instr(m.message, '"tool-call"') > 0`;
    // kinds：user/assistant/tool/note 的映射
    if (input.filters?.kinds !== undefined && input.filters.kinds.length > 0) {
        const roles = new Set<string>();
        let wantNote = false;
        let wantToolCall = false;
        let wantToolResult = false;
        for (const k of input.filters.kinds) {
            if (k === 'user_message' || k === 'user') roles.add('user');
            else if (k === 'assistant_message' || k === 'assistant') roles.add('assistant');
            else if (k === 'tool_call') wantToolCall = true;
            else if (k === 'tool_result') wantToolResult = true;
            else if (k === 'tool') {
                wantToolCall = true;
                wantToolResult = true;
            } else if (k === 'summary' || k === 'note' || k === 'memory') wantNote = true;
            else if (k === 'chat') {
                roles.add('user');
                roles.add('assistant');
            }
        }
        if (roles.size === 0 && !wantNote && !wantToolCall && !wantToolResult) return result; // kinds 不适用于 session
        const parts: string[] = [];
        if (roles.size > 0) {
            parts.push(`${roleExpr} IN (${[...roles].map(() => '?').join(',')})`);
            params.push(...roles);
        }
        if (wantToolCall) parts.push(`(${roleExpr} = 'assistant' AND ${tcExpr})`);
        if (wantToolResult) parts.push(`${roleExpr} = 'tool'`);
        if (wantNote) parts.push("m.kind = 'note'");
        where.push(`(${parts.join(' OR ')})`);
    }
    // scope 类别
    const catParts: string[] = [];
    if (categories.has('memory')) catParts.push("m.kind = 'note'");
    if (categories.has('conversation')) catParts.push(`${roleExpr} IN ('user','assistant')`);
    if (categories.has('execution'))
        catParts.push(`(${roleExpr} = 'tool' OR (${roleExpr} = 'assistant' AND ${tcExpr}))`);
    if (catParts.length > 0) where.push(`(${catParts.join(' OR ')})`);
    if (input.filters?.batchId !== undefined || input.filters?.requirementId !== undefined) return result;
    const q = qCond('m', terms, 'agent_session_messages_fts');
    if (q.sql !== '') {
        where.push(q.sql.replace(/^ AND /, ''));
        params.push(...q.params);
    }
    const cur = beforeCond(RANK.session, cursor, 'm');
    withWhere(where, cur);
    params.push(...cur.params);
    const rows = db
        .prepare(
            `SELECT m.seq, m.bot_id, b.domain_id AS chat_id, m.turn, m.at, m.kind, m.retired_at, ` +
                `COALESCE(m.search_text,'') AS text, ${roleExpr} AS role, ${tcExpr} AS has_tc ` +
                `FROM agent_session_messages m LEFT JOIN agent_bots b ON b.id = m.bot_id ` +
                `WHERE ${where.join(' AND ')} ORDER BY m.at DESC, m.seq DESC LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<Record<string, unknown>>;
    for (const row of rows) {
        const kind = str(row['kind']);
        const role = str(row['role']);
        const text = str(row['text']);
        const isNote = kind === 'note';
        const hasTc = Number(row['has_tc'] ?? 0) === 1;
        // assistant 里带 tool-call part 的消息：既有「对话」属性又是执行调用；
        // 只查 execution 时归 execution，否则归 conversation（两者都查时进 conversation）
        const isExec = role === 'tool' || (role === 'assistant' && hasTc);
        // 同时查 conversation + execution 时带 tool-call 的 assistant 消息仍算 conversation（不改变默认结果）；
        // 只查 execution 时它才归 execution（之前只看 role='tool'，漏了 invocation）
        const category: HistoryScope = isNote
            ? 'memory'
            : isExec && !categories.has('conversation')
              ? 'execution'
              : 'conversation';
        if (!categories.has(category)) continue;
        const at = num(row['at']) ?? 0;
        const seq = num(row['seq']) ?? 0;
        const botId = str(row['bot_id']);
        const chatId = str(row['chat_id']);
        const type = isNote
            ? 'summary'
            : role === 'user'
              ? 'user_message'
              : role === 'tool'
                ? 'tool_call'
                : role === 'assistant'
                  ? hasTc && categories.has('execution')
                      ? 'tool_call'
                      : 'assistant_message'
                  : kind;
        const evidenceLevel: HistoryRow['evidenceLevel'] = isNote ? 'E3' : role === 'user' ? 'E0' : 'E1';
        result.rows.push({
            ref: buildRef(category, 'session', botId, 'msg', seq),
            category,
            source: 'session',
            type,
            at,
            title: titleOf(text, `${type} #${String(seq)}`),
            snippet: snippetFor(text, input),
            contentLength: text.length,
            location: {
                ...(chatId === '' ? {} : { chatId }),
                botId,
                seq,
                turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
                ...(str(row['kind']) === '' ? {} : { sessionKind: str(row['kind']) }),
                ...(role === '' ? {} : { role }),
            },
            evidenceLevel,
            ...(row['retired_at'] === null || row['retired_at'] === undefined ? {} : { retired: true }),
            relatedCount: 0,
            _sort: { at, rank: RANK.session, seq, table: 'session' },
        });
    }
    return result;
}

const JOURNAL_KINDS = new Set(['decision', 'review', 'pitfall', 'progress', 'learn']);

function searchJournal(
    db: DbReader,
    input: HistorySearchInput,
    terms: string[],
    cursor: HistoryCursor | undefined,
    limit: number,
    scopes: Set<HistoryScope>,
): SearchDraft {
    const result: SearchDraft = { rows: [], queried: [], missing: [] };
    if (!tableExists(db, 'work_journal')) {
        if (scopes.has('decision')) result.missing.push('journal');
        return result;
    }
    if (!scopes.has('decision')) return result;
    if (input.filters?.source !== undefined && !input.filters.source.includes('journal')) return result;
    result.queried.push('journal');
    const where: string[] = ['1=1'];
    const params: SQLInputValue[] = [];
    const chatIds = chatIdsOf(input);
    if (chatIds.length > 0) {
        where.push(`j.chat_id IN (${chatIds.map(() => '?').join(',')})`);
        params.push(...chatIds);
    }
    if (input.filters?.time?.from !== undefined) {
        where.push('j.at >= ?');
        params.push(input.filters.time.from);
    }
    if (input.filters?.time?.to !== undefined) {
        where.push('j.at <= ?');
        params.push(input.filters.time.to);
    }
    if (input.filters?.requirementId !== undefined) {
        where.push('j.requirement = ?');
        params.push(input.filters.requirementId);
    }
    if (input.filters?.kinds !== undefined && input.filters.kinds.length > 0) {
        const jk = input.filters.kinds.filter((k) => JOURNAL_KINDS.has(k));
        if (jk.length === 0) return result;
        where.push(`j.kind IN (${jk.map(() => '?').join(',')})`);
        params.push(...jk);
    }
    const q = qCond('j', terms, 'work_journal_fts');
    if (q.sql !== '') {
        where.push(q.sql.replace(/^ AND /, ''));
        params.push(...q.params);
    }
    const cur = beforeCond(RANK.journal, cursor, 'j');
    withWhere(where, cur);
    params.push(...cur.params);
    const rows = db
        .prepare(
            `SELECT j.seq, j.chat_id, j.at, j.kind, j.requirement, COALESCE(j.search_text, j.text) AS text ` +
                `FROM work_journal j WHERE ${where.join(' AND ')} ORDER BY j.at DESC, j.seq DESC LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<Record<string, unknown>>;
    for (const row of rows) {
        const text = str(row['text']);
        const at = num(row['at']) ?? 0;
        const seq = num(row['seq']) ?? 0;
        const chatId = str(row['chat_id']);
        const ref = buildRef('decision', 'journal', chatId, seq);
        const requirement = str(row['requirement']);
        // 权威状态（RFC §9）：旧决策不装当前决策 —— supersededBy 指向取代它的那条
        let supersededBy: string | undefined;
        if (str(row['kind']) === 'decision') {
            if (tableExists(db, 'agent_history_relations')) {
                const rel = db
                    .prepare(
                        "SELECT from_ref FROM agent_history_relations WHERE to_ref = ? AND relation = 'supersedes' LIMIT 1",
                    )
                    .get(ref) as { from_ref?: string } | undefined;
                if (typeof rel?.from_ref === 'string') supersededBy = rel.from_ref;
            }
            if (supersededBy === undefined && requirement !== '') {
                const later = db
                    .prepare(
                        "SELECT seq FROM work_journal WHERE chat_id = ? AND requirement = ? AND kind = 'decision' AND seq > ? ORDER BY seq ASC LIMIT 1",
                    )
                    .get(chatId, requirement, seq) as { seq?: number } | undefined;
                if (later?.seq !== undefined) supersededBy = buildRef('decision', 'journal', chatId, later.seq);
            }
        }
        result.rows.push({
            ref,
            category: 'decision',
            source: 'journal',
            type: str(row['kind']),
            at,
            title: titleOf(text, `journal #${String(seq)}`),
            snippet: snippetFor(text, input),
            contentLength: text.length,
            location: {
                chatId,
                seq,
                ...(str(row['requirement']) === '' ? {} : { requirementId: str(row['requirement']) }),
            },
            evidenceLevel: 'E2',
            ...(supersededBy === undefined ? {} : { status: 'superseded', supersededBy }),
            relatedCount: 0,
            _sort: { at, rank: RANK.journal, seq, table: 'journal' },
        });
    }
    return result;
}

function searchWork(
    db: DbReader,
    input: HistorySearchInput,
    terms: string[],
    cursor: HistoryCursor | undefined,
    limit: number,
    scopes: Set<HistoryScope>,
): SearchDraft {
    const result: SearchDraft = { rows: [], queried: [], missing: [] };
    if (!scopes.has('work')) return result;
    if (input.filters?.source !== undefined && !input.filters.source.includes('work')) return result;
    const hasReq = tableExists(db, 'work_requirements');
    const hasBatch = tableExists(db, 'work_batches');
    const hasTask = tableExists(db, 'work_tasks');
    if (!hasReq && !hasBatch && !hasTask) {
        result.missing.push('work');
        return result;
    }
    result.queried.push('work');
    const likeSql = (expr: string, termParams: unknown[]): string => {
        const sql = terms.map(() => ` AND ${expr} LIKE ? ESCAPE '\\'`).join('');
        termParams.push(...terms.map((t) => `%${escapeLike(t)}%`));
        return sql;
    };
    const chatIds = chatIdsOf(input);
    const kinds = (input.filters?.kinds ?? []).filter((k) => ['requirement', 'batch', 'task'].includes(k));
    const typeAllowed = (t: string): boolean => kinds.length === 0 || kinds.includes(t);
    const addCommon = (
        ref: string,
        category: HistoryScope,
        source: HistorySource,
        type: string,
        at: number,
        rank: number,
        seq: number,
        text: string,
        title: string,
        location: HistoryLocation,
        status?: string,
    ): void => {
        result.rows.push({
            ref,
            category,
            source,
            type,
            at,
            title: title === '' ? titleOf(text, `${type} #${String(seq)}`) : title,
            snippet: snippetFor(text, input),
            contentLength: text.length,
            location,
            evidenceLevel: 'E2',
            ...(status === undefined ? {} : { status }),
            relatedCount: 0,
            _sort: { at, rank, seq, table: type },
        });
    };
    // 1) requirements
    if (hasReq && typeAllowed('requirement')) {
        const where: string[] = ['1=1'];
        const params: SQLInputValue[] = [];
        if (chatIds.length > 0) {
            where.push(`r.task_id IN (${chatIds.map(() => '?').join(',')})`);
            params.push(...chatIds);
        }
        if (input.filters?.requirementId !== undefined) {
            where.push('r.id = ?');
            params.push(input.filters.requirementId);
        }
        if (input.filters?.batchId !== undefined && hasBatch) {
            const b = db
                .prepare('SELECT task_id, requirements FROM work_batches WHERE id = ?')
                .get(input.filters.batchId) as { task_id?: string; requirements?: string } | undefined;
            const reqs = parseJson(b?.requirements);
            if (Array.isArray(reqs) && reqs.length > 0 && typeof b?.task_id === 'string') {
                where.push(`r.task_id = ? AND r.id IN (${reqs.map(() => '?').join(',')})`);
                params.push(b.task_id, ...reqs.map(String));
            } else {
                return result;
            }
        }
        if (input.filters?.status !== undefined && input.filters.status.length > 0) {
            where.push(`r.status IN (${input.filters.status.map(() => '?').join(',')})`);
            params.push(...input.filters.status);
        }
        if (input.filters?.time?.from !== undefined) {
            where.push('COALESCE(r.updated_at, r.created_at) >= ?');
            params.push(input.filters.time.from);
        }
        if (input.filters?.time?.to !== undefined) {
            where.push('COALESCE(r.updated_at, r.created_at) <= ?');
            params.push(input.filters.time.to);
        }
        if (terms.length > 0)
            where.push(
                '1=1' +
                    likeSql(
                        "COALESCE(r.requirement,'') || ' ' || COALESCE(r.id,'') || ' #' || COALESCE(r.number,0)",
                        params,
                    ),
            );
        const cur = beforeCondExpr(RANK.requirement, cursor, 'COALESCE(r.updated_at, r.created_at)', 'r.seq');
        withWhere(where, cur);
        params.push(...cur.params);
        const rows = db
            .prepare(
                `SELECT r.task_id, r.id, r.number, r.status, r.requirement, r.seq, ` +
                    `COALESCE(r.updated_at, r.created_at) AS at FROM work_requirements r ` +
                    `WHERE ${where.join(' AND ')} ORDER BY at DESC, r.seq DESC LIMIT ?`,
            )
            .all(...params, limit + 1) as Array<Record<string, unknown>>;
        for (const row of rows) {
            const taskId = str(row['task_id']);
            const id = str(row['id']);
            const at = num(row['at']) ?? 0;
            addCommon(
                buildRef('work', 'requirement', taskId, id),
                'work',
                'work',
                'requirement',
                at,
                RANK.requirement,
                num(row['seq']) ?? 0,
                str(row['requirement']),
                `#${String(num(row['number']) ?? '')} ${titleOf(str(row['requirement']), '')}`,
                { chatId: taskId, requirementId: id, number: num(row['number']) },
                str(row['status']),
            );
        }
    }
    // 2) batches
    if (hasBatch && typeAllowed('batch')) {
        const where: string[] = ['1=1'];
        const params: SQLInputValue[] = [];
        if (chatIds.length > 0) {
            where.push(`b.task_id IN (${chatIds.map(() => '?').join(',')})`);
            params.push(...chatIds);
        }
        if (input.filters?.batchId !== undefined) {
            where.push('b.id = ?');
            params.push(input.filters.batchId);
        }
        if (input.filters?.status !== undefined && input.filters.status.length > 0) {
            where.push(`b.status IN (${input.filters.status.map(() => '?').join(',')})`);
            params.push(...input.filters.status);
        }
        if (input.filters?.time?.from !== undefined) {
            where.push('b.created_at >= ?');
            params.push(input.filters.time.from);
        }
        if (input.filters?.time?.to !== undefined) {
            where.push('b.created_at <= ?');
            params.push(input.filters.time.to);
        }
        if (terms.length > 0) {
            where.push(
                '1=1' +
                    likeSql(
                        "COALESCE(b.title,'') || ' ' || COALESCE(b.plan,'') || ' ' || COALESCE(b.id,'') || ' ' || COALESCE(b.task_id,'') || ' ' || COALESCE(b.requirements,'') || ' ' || COALESCE(b.git,'') || ' ' || COALESCE(b.todos,'') || ' ' || COALESCE(b.notes,'')",
                        params,
                    ),
            );
        }
        const cur = beforeCondExpr(RANK.batch, cursor, 'b.created_at', 'b.rowid');
        withWhere(where, cur);
        params.push(...cur.params);
        const rows = db
            .prepare(
                `SELECT b.task_id, b.id, b.title, b.plan, b.status, b.created_at, b.rowid AS seq FROM work_batches b ` +
                    `WHERE ${where.join(' AND ')} ORDER BY b.created_at DESC, b.rowid DESC LIMIT ?`,
            )
            .all(...params, limit + 1) as Array<Record<string, unknown>>;
        for (const row of rows) {
            const taskId = str(row['task_id']);
            const id = str(row['id']);
            const header = `批 ${id} ${str(row['title'])}`;
            const text = `${header}\n${str(row['plan'])}`;
            addCommon(
                buildRef('work', 'batch', taskId, id),
                'work',
                'work',
                'batch',
                num(row['created_at']) ?? 0,
                RANK.batch,
                num(row['rowid']) ?? 0,
                text,
                header,
                { chatId: taskId, batchId: id },
                str(row['status']),
            );
        }
    }
    // 3) tasks
    if (hasTask && typeAllowed('task')) {
        if (input.filters?.batchId !== undefined || input.filters?.requirementId !== undefined) return result;
        const where: string[] = ['1=1'];
        const params: SQLInputValue[] = [];
        if (chatIds.length > 0) {
            where.push(`t.id IN (${chatIds.map(() => '?').join(',')})`);
            params.push(...chatIds);
        }
        if (input.filters?.status !== undefined && input.filters.status.length > 0) {
            where.push(`t.status IN (${input.filters.status.map(() => '?').join(',')})`);
            params.push(...input.filters.status);
        }
        if (terms.length > 0) where.push('1=1' + likeSql("COALESCE(t.title,'') || ' ' || COALESCE(t.id,'')", params));
        const cur = beforeCondExpr(RANK.task, cursor, 'COALESCE(t.updated_at, t.created_at)', 't.rowid');
        withWhere(where, cur);
        params.push(...cur.params);
        const rows = db
            .prepare(
                `SELECT t.id, t.number, t.title, t.status, COALESCE(t.updated_at, t.created_at) AS at, t.rowid AS seq ` +
                    `FROM work_tasks t WHERE ${where.join(' AND ')} ORDER BY at DESC, t.rowid DESC LIMIT ?`,
            )
            .all(...params, limit + 1) as Array<Record<string, unknown>>;
        for (const row of rows) {
            const id = str(row['id']);
            const text = str(row['title']);
            addCommon(
                buildRef('work', 'task', id),
                'work',
                'work',
                'task',
                num(row['at']) ?? 0,
                RANK.task,
                num(row['rowid']) ?? 0,
                text,
                `#${String(num(row['number']) ?? '')} ${str(row['title'])}`,
                { chatId: id, number: num(row['number']) },
                str(row['status']),
            );
        }
    }
    return result;
}

function searchArtifact(
    db: DbReader,
    input: HistorySearchInput,
    terms: string[],
    cursor: HistoryCursor | undefined,
    limit: number,
    scopes: Set<HistoryScope>,
): SearchDraft {
    const result: SearchDraft = { rows: [], queried: [], missing: [] };
    if (!scopes.has('artifact')) return result;
    if (!tableExists(db, 'work_artifacts')) {
        result.missing.push('artifact');
        return result;
    }
    if (input.filters?.source !== undefined && !input.filters.source.includes('artifact')) return result;
    result.queried.push('artifact');
    const where: string[] = ['1=1'];
    const params: SQLInputValue[] = [];
    const chatIds = chatIdsOf(input);
    if (chatIds.length > 0) {
        where.push(`a.chat_id IN (${chatIds.map(() => '?').join(',')})`);
        params.push(...chatIds);
    }
    if (input.filters?.requirementId !== undefined) {
        where.push('a.requirement_id = ?');
        params.push(input.filters.requirementId);
    }
    if (input.filters?.status !== undefined && input.filters.status.length > 0) {
        where.push(`a.status IN (${input.filters.status.map(() => '?').join(',')})`);
        params.push(...input.filters.status);
    }
    if (input.filters?.time?.from !== undefined) {
        where.push('a.created_at >= ?');
        params.push(input.filters.time.from);
    }
    if (input.filters?.time?.to !== undefined) {
        where.push('a.created_at <= ?');
        params.push(input.filters.time.to);
    }
    for (const term of terms) {
        where.push(
            "(COALESCE(a.url,'') || ' ' || COALESCE(a.label,'') || ' ' || COALESCE(a.title,'') || ' ' || COALESCE(a.kind,'')) LIKE ? ESCAPE '\\'",
        );
        params.push(`%${escapeLike(term)}%`);
    }
    const cur = beforeCondExpr(RANK.artifact, cursor, 'a.created_at', 'a.rowid');
    withWhere(where, cur);
    params.push(...cur.params);
    const rows = db
        .prepare(
            `SELECT a.id, a.chat_id, a.requirement_id, a.kind, a.url, a.label, a.title, a.status, a.created_at, a.rowid AS seq ` +
                `FROM work_artifacts a WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<Record<string, unknown>>;
    for (const row of rows) {
        const id = str(row['id']);
        const text = `[${str(row['kind'])}] ${str(row['title']) || str(row['label'])}\n${str(row['url'])}`.trim();
        result.rows.push({
            ref: buildRef('artifact', 'artifact', id),
            category: 'artifact',
            source: 'artifact',
            type: 'artifact',
            at: num(row['created_at']) ?? 0,
            title: str(row['title']) || str(row['label']) || str(row['url']),
            snippet: snippetFor(text, input),
            contentLength: text.length,
            location: {
                chatId: str(row['chat_id']),
                artifactId: id,
                ...(str(row['requirement_id']) === '' ? {} : { requirementId: str(row['requirement_id']) }),
            },
            evidenceLevel: 'E1',
            status: str(row['status']),
            relatedCount: 0,
            _sort: {
                at: num(row['created_at']) ?? 0,
                rank: RANK.artifact,
                seq: num(row['rowid']) ?? 0,
                table: 'artifact',
            },
        });
    }
    return result;
}

export interface HistorySearchResult {
    results: HistoryRowPublic[];
    nextCursor: string | null;
    hasMore: boolean;
    coverage: HistoryCoverage;
    budget: { maxResults: number; maxOutputChars: number; maxSnippetChars: number; usedChars: number };
}

function stripInternal(row: HistoryRow): HistoryRowPublic {
    const { _sort: _omit, ...rest } = row;
    return rest;
}

// ─── Source Adapter 契约 / 注册表（RFC v2 §4）──────────────
//
// 新来源接入只实现 `HistorySourceAdapter` 并注册到下面这张表：不改 bot 用法（还是那一套 history.*）、
// 也不改 `historySearch` 本体。每个源自己负责：有没有这张表（available）、索引状态（status）、怎么搜（search）。

export interface HistoryAdapterQuery {
    input: HistorySearchInput;
    terms: string[];
    cursor: HistoryCursor | undefined;
    limit: number;
    scopes: Set<HistoryScope>;
}

export interface HistoryAdapterStatus {
    /** pending | indexed | partial | failed | retired */
    state: string;
    indexedThrough: string | null;
    indexedAt: number | null;
}

export interface HistorySourceAdapter {
    source: HistorySource;
    /** 这个源此刻在这份库里可不可用（表不在 / 尚未接入 → false；coverage 据此报 missing） */
    available(db: DbReader): boolean;
    status(db: DbReader): HistoryAdapterStatus;
    /** 只定位（不返全文）：各源自己查自己，返回统一行协议 */
    search(db: DbReader, query: HistoryAdapterQuery): SearchDraft;
}

function adapterStatusOf(db: DbReader, source: HistorySource): HistoryAdapterStatus {
    if (!tableExists(db, 'agent_history_index_state'))
        return { state: 'indexed', indexedThrough: null, indexedAt: null };
    const row = db
        .prepare('SELECT state, indexed_through, indexed_at FROM agent_history_index_state WHERE source = ?')
        .get(source) as { state?: string; indexed_through?: string | null; indexed_at?: number | null } | undefined;
    if (row === undefined) return { state: 'indexed', indexedThrough: null, indexedAt: null };
    return {
        state: typeof row.state === 'string' ? row.state : 'indexed',
        indexedThrough: row.indexed_through ?? null,
        indexedAt: row.indexed_at ?? null,
    };
}

function searchDraftOf(adapter: HistorySourceAdapter, db: DbReader, query: HistoryAdapterQuery): SearchDraft {
    return adapter.search(db, query);
}

export const HISTORY_SOURCE_ADAPTERS: readonly HistorySourceAdapter[] = [
    {
        source: 'chat',
        available: (db) => tableExists(db, 'chat_entries'),
        status: (db) => adapterStatusOf(db, 'chat'),
        search: (db, q) => searchTimeline(db, q.input, q.terms, q.cursor, q.limit, q.scopes),
    },
    {
        source: 'session',
        available: (db) => tableExists(db, 'agent_session_messages'),
        status: (db) => adapterStatusOf(db, 'session'),
        search: (db, q) => searchSession(db, q.input, q.terms, q.cursor, q.limit, q.scopes),
    },
    {
        source: 'journal',
        available: (db) => tableExists(db, 'work_journal'),
        status: (db) => adapterStatusOf(db, 'journal'),
        search: (db, q) => searchJournal(db, q.input, q.terms, q.cursor, q.limit, q.scopes),
    },
    {
        source: 'work',
        available: (db) => tableExists(db, 'work_requirements') || tableExists(db, 'work_batches'),
        status: (db) => adapterStatusOf(db, 'work'),
        search: (db, q) => searchWork(db, q.input, q.terms, q.cursor, q.limit, q.scopes),
    },
    {
        source: 'artifact',
        available: (db) => tableExists(db, 'work_artifacts'),
        status: (db) => adapterStatusOf(db, 'artifact'),
        search: (db, q) => searchArtifact(db, q.input, q.terms, q.cursor, q.limit, q.scopes),
    },
];

export function historySearch(
    db: DbReader,
    input: HistorySearchInput,
    /** 内部用：旧 `chat.sessionHistory` 兼容薄壳允许 limit 到 100（RPC 新口仍封顶 50） */
    options: { limitCap?: number } = {},
): HistorySearchResult {
    const limit = ceilLimit(input.budget?.maxResults ?? input.limit, 20, options.limitCap ?? 50);
    const scopes = new Set<HistoryScope>(input.scope !== undefined && input.scope.length > 0 ? input.scope : SCOPE_ALL);
    const terms = (input.q ?? '')
        .trim()
        .split(/\s+/)
        .filter((t) => t !== '');
    const order = input.order ?? 'time';
    const fp = queryFingerprint('search', {
        q: input.q ?? '',
        scope: [...scopes].sort(),
        filters: input.filters ?? null,
        order,
        snippet: input.snippet ?? null,
        snippetChars: input.snippetChars ?? null,
    });
    const cursor = checkCursor(input, 'search', fp);
    const snapshotAt = cursor?.snapshotAt ?? Date.now();
    const adapterQuery: HistoryAdapterQuery = { input, terms, cursor, limit, scopes };
    const drafts = HISTORY_SOURCE_ADAPTERS.map((adapter) => searchDraftOf(adapter, db, adapterQuery));
    const merged = drafts.flatMap((d) => d.rows);
    merged.sort((a, b) => {
        if (order === 'relevance') {
            const sa = a.source === 'chat' && a.type === 'tool_call' ? 1 : 0;
            const sb = b.source === 'chat' && b.type === 'tool_call' ? 1 : 0;
            if (sa !== sb) return sb - sa;
        }
        const sa = a._sort ?? { at: 0, rank: 0, seq: 0 };
        const sb = b._sort ?? { at: 0, rank: 0, seq: 0 };
        return sb.at - sa.at || sb.rank - sa.rank || sb.seq - sa.seq;
    });
    const hasMoreDraft = merged.length > limit;
    const page = merged.slice(0, limit);
    const maxOutputChars = Math.max(500, Math.floor(input.budget?.maxOutputChars ?? 6000));
    const queried = [...new Set(drafts.flatMap((d) => d.queried))];
    const missing = [...new Set(drafts.flatMap((d) => d.missing))];
    const before = input.snippet?.before ?? 100;
    const after = input.snippet?.after ?? 200;
    const maxSnippetChars = input.budget?.maxSnippetChars ?? input.snippetChars ?? before + after;
    const coverage = coverageOf(db, queried, snapshotAt, missing);
    // 响应总字节预算（RFC §14：首屏 ≤ 6 KB）：先扣掉信封（coverage / budget / nextCursor）再装行
    const envelope = JSON.stringify({
        results: [],
        nextCursor: null,
        hasMore: false,
        coverage,
        budget: { maxResults: limit, maxOutputChars, maxSnippetChars, usedChars: 0 },
    }).length;
    const rowBudget = Math.max(200, maxOutputChars - envelope - 300);
    const kept: HistoryRow[] = [];
    let usedChars = 0;
    for (const row of page) {
        const size = JSON.stringify(stripInternal(row)).length + 1;
        if (kept.length > 0 && usedChars + size > rowBudget) break;
        kept.push(row);
        usedChars += size;
    }
    const hasMore = hasMoreDraft || kept.length < page.length;
    const last = kept[kept.length - 1];
    const nextCursor =
        hasMore && last !== undefined && last._sort !== undefined
            ? encodeCursor({
                  v: 1,
                  kind: 'search',
                  q: fp,
                  snapshotAt,
                  at: last._sort.at,
                  rank: last._sort.rank,
                  seq: last._sort.seq,
              })
            : null;
    return {
        results: kept.map(stripInternal),
        nextCursor,
        hasMore,
        coverage,
        budget: {
            maxResults: limit,
            maxOutputChars,
            maxSnippetChars,
            usedChars,
        },
    };
}

// ─── get ─────────────────────────────────────────────────

export interface HistoryRange {
    offset?: number;
    maxChars?: number;
}

export interface HistoryGetInput {
    ref: string;
    range?: HistoryRange;
    offset?: number;
    maxChars?: number;
}

export interface HistoryGetResult {
    ref: string;
    category?: string;
    source?: string;
    type?: string;
    seq?: number;
    at?: number;
    turn?: number | null;
    kind?: string;
    role?: string;
    toolName?: string;
    retired?: boolean;
    totalChars: number;
    offset: number;
    returnedChars: number;
    nextOffset: number | null;
    hasMore: boolean;
    content: string;
    outputRef?: { kind: 'tool-output'; ref: string; itemSeq: number };
}

const DEFAULT_GET_CHARS = 4000;
const MAX_GET_CHARS = 16000;

function sliceText(
    text: string,
    offset: number,
    maxChars: number,
): {
    content: string;
    totalChars: number;
    returnedChars: number;
    nextOffset: number | null;
    hasMore: boolean;
} {
    const totalChars = text.length;
    const start = Math.min(Math.max(0, Math.floor(offset)), totalChars);
    const len = Math.min(Math.max(1, Math.floor(maxChars)), MAX_GET_CHARS);
    const content = text.slice(start, start + len);
    const end = start + content.length;
    const nextOffset = end < totalChars ? end : null;
    return { content, totalChars, returnedChars: content.length, nextOffset, hasMore: nextOffset !== null };
}

function readToolOutputFile(home: string | undefined, ref: string): string | undefined {
    if (home === undefined) return undefined;
    const normalized = normalize(ref).split(sep).join('/');
    if (isAbsolute(ref) || !normalized.startsWith('runs/tool/')) return undefined;
    const root = resolve(home, 'runs/tool');
    const file = resolve(home, normalized);
    if (file !== root && !file.startsWith(root + sep)) return undefined;
    try {
        statSync(file);
        return readFileSync(file, 'utf8');
    } catch {
        return undefined;
    }
}

function describeRef(
    db: DbReader,
    ref: string,
): {
    title: string;
    at?: number;
    evidenceLevel?: HistoryRow['evidenceLevel'];
    status?: string;
} {
    try {
        const p = parseRef(ref);
        if (p.source === 'chat') {
            // ref 形如 history://<category>/chat/<chatId>/entry/<seq> ⇒ segments = [cat, 'chat', chatId, 'entry', seq]
            const chatId = p.segments[2] ?? '';
            const seq = Number(p.segments[4]);
            const row = db
                .prepare(
                    "SELECT type, author_role, at, COALESCE(search_text,'') AS text FROM chat_entries WHERE seq = ? AND chat_id = ?",
                )
                .get(seq, chatId) as Record<string, unknown> | undefined;
            if (row !== undefined)
                return {
                    title: titleOf(str(row['text']), `${str(row['type'])} #${String(seq)}`),
                    at: num(row['at']),
                    evidenceLevel: str(row['type']) === 'tool' ? 'E0' : 'E1',
                };
        } else if (p.source === 'session') {
            const seq = Number(p.segments[4]);
            const row = db
                .prepare("SELECT kind, at, COALESCE(search_text,'') AS text FROM agent_session_messages WHERE seq = ?")
                .get(seq) as Record<string, unknown> | undefined;
            if (row !== undefined)
                return {
                    title: titleOf(str(row['text']), `${str(row['kind'])} #${String(seq)}`),
                    at: num(row['at']),
                    evidenceLevel: str(row['kind']) === 'note' ? 'E3' : 'E1',
                };
        } else if (p.source === 'journal') {
            const seq = Number(p.segments[3]);
            const row = db.prepare('SELECT kind, at, text FROM work_journal WHERE seq = ?').get(seq) as
                | Record<string, unknown>
                | undefined;
            if (row !== undefined)
                return {
                    title: titleOf(str(row['text']), `${str(row['kind'])} #${String(seq)}`),
                    at: num(row['at']),
                    evidenceLevel: 'E2',
                };
        } else if (p.source === 'requirement') {
            const reqId = p.segments[3] ?? '';
            const taskId = p.segments[2] ?? '';
            const row = db
                .prepare(
                    'SELECT requirement, number, status, updated_at FROM work_requirements WHERE task_id = ? AND id = ?',
                )
                .get(taskId, reqId) as Record<string, unknown> | undefined;
            if (row !== undefined)
                return {
                    title: `#${str(row['number'])} ${titleOf(str(row['requirement']), '')}`,
                    at: num(row['updated_at']),
                    evidenceLevel: 'E2',
                    status: str(row['status']),
                };
        } else if (p.source === 'batch') {
            const taskId = p.segments[2] ?? '';
            const batchId = p.segments[3] ?? '';
            const row = db
                .prepare('SELECT title, status, created_at FROM work_batches WHERE task_id = ? AND id = ?')
                .get(taskId, batchId) as Record<string, unknown> | undefined;
            if (row !== undefined)
                return {
                    title: `批 ${batchId} ${str(row['title'])}`,
                    at: num(row['created_at']),
                    evidenceLevel: 'E2',
                    status: str(row['status']),
                };
        } else if (p.source === 'artifact') {
            const id = p.segments[2] ?? '';
            const row = db
                .prepare('SELECT url, title, label, status, created_at FROM work_artifacts WHERE id = ?')
                .get(id) as Record<string, unknown> | undefined;
            if (row !== undefined)
                return {
                    title: str(row['title']) || str(row['label']) || str(row['url']),
                    at: num(row['created_at']),
                    evidenceLevel: 'E1',
                    status: str(row['status']),
                };
        } else if (p.source === 'turn') {
            const chatId = p.segments[2] ?? '';
            const turn = Number(p.segments[3]);
            return { title: `轮 #${String(turn)}（${chatId.slice(0, 8)}）`, evidenceLevel: 'E1' };
        }
    } catch {
        /* 不认识的 ref 就退回原串 */
    }
    return { title: ref };
}

export function historyGet(
    db: DbReader,
    input: HistoryGetInput,
    options: { home?: string } = {},
): HistoryGetResult {
    const ref = input.ref;
    const p = parseRef(ref);
    const offset = Math.max(0, Math.floor(input.range?.offset ?? input.offset ?? 0));
    const maxChars = Math.min(
        MAX_GET_CHARS,
        Math.max(1, Math.floor(input.range?.maxChars ?? input.maxChars ?? DEFAULT_GET_CHARS)),
    );
    const sliceBase = { ref, offset };

    if (p.source === 'chat') {
        const chatId = p.segments[2] ?? '';
        const seq = Number(p.segments[4]);
        if (!Number.isFinite(seq)) throw new Error('history/ref-invalid：chat ref 需要 entry/<seq>');
        const row = db
            .prepare(
                'SELECT seq, chat_id, item, type, turn, turn_id, at, author_role, item_id FROM chat_entries WHERE chat_id = ? AND seq = ?',
            )
            .get(chatId, seq) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const item = parseJson(row['item']);
        const rec = asRecord(item);
        const data = asRecord(rec['data']);
        const output = asRecord(data['output']);
        const outRef = typeof output['ref'] === 'string' && output['ref'] !== '' ? output['ref'] : undefined;
        // 外置工具输出（`runs/tool/…`）：全文在文件里，get 直接读文件切片（否则只能拿到 preview 首片）
        const fileText = outRef === undefined ? undefined : readToolOutputFile(options.home, outRef);
        const text = fileText ?? extractItemText(item, false);
        const sl = sliceText(text, offset, maxChars);
        const toolOutputRef = outRef === undefined ? undefined : buildRef('execution', 'tool-output', chatId, seq);
        return {
            ...sliceBase,
            category: p.category,
            source: 'chat',
            seq,
            at: num(row['at']) ?? 0,
            turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
            kind: str(row['type']),
            ...(typeof data['name'] === 'string' ? { toolName: data['name'] } : {}),
            ...(typeof row['author_role'] === 'string' ? { role: row['author_role'] } : {}),
            ...sl,
            // outputRef.ref 是**可直接传给 history.get 的 history ref**（不是磁盘路径），bot 不拼路径
            ...(toolOutputRef === undefined
                ? {}
                : { outputRef: { kind: 'tool-output', ref: toolOutputRef, itemSeq: seq } }),
        };
    }

    if (p.source === 'tool-output') {
        const chatId = p.segments[2] ?? '';
        const seq = Number(p.segments[3]);
        const row = db
            .prepare('SELECT seq, item, at, turn FROM chat_entries WHERE chat_id = ? AND seq = ?')
            .get(chatId, seq) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const item = asRecord(parseJson(row['item']));
        const data = asRecord(item['data']);
        const output = asRecord(data['output']);
        const outRef = typeof output['ref'] === 'string' && output['ref'] !== '' ? output['ref'] : undefined;
        let text: string | undefined;
        if (outRef !== undefined) {
            text = readToolOutputFile(options.home, outRef);
            if (text === undefined) text = undefined;
        }
        if (text === undefined) text = toolOutputPreview(data);
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: p.category,
            source: 'tool-output',
            seq,
            at: num(row['at']) ?? 0,
            turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
            kind: 'tool',
            ...(typeof data['name'] === 'string' ? { toolName: data['name'] } : {}),
            ...sl,
            ...(outRef === undefined
                ? {}
                : {
                      outputRef: {
                          kind: 'tool-output',
                          ref: buildRef('execution', 'tool-output', chatId, seq),
                          itemSeq: seq,
                      },
                  }),
        };
    }

    if (p.source === 'session') {
        const botId = p.segments[2] ?? '';
        const seq = Number(p.segments[4]);
        const row = db
            .prepare(
                'SELECT seq, bot_id, at, turn, kind, retired_at, message, meta FROM agent_session_messages WHERE bot_id = ? AND seq = ?',
            )
            .get(botId, seq) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const message = parseJson(row['message']);
        const text = extractSessionText(message, false);
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: p.category,
            source: 'session',
            seq,
            at: num(row['at']) ?? 0,
            turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
            kind: str(row['kind']),
            role: sessionMessageRole(message),
            retired: row['retired_at'] !== null && row['retired_at'] !== undefined,
            ...sl,
        };
    }

    if (p.source === 'journal') {
        const chatId = p.segments[2] ?? '';
        const seq = Number(p.segments[3]);
        const row = db
            .prepare('SELECT seq, chat_id, at, kind, text, requirement FROM work_journal WHERE seq = ? AND chat_id = ?')
            .get(seq, chatId) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const sl = sliceText(str(row['text']), offset, maxChars);
        return {
            ...sliceBase,
            category: 'decision',
            source: 'journal',
            seq,
            at: num(row['at']) ?? 0,
            kind: str(row['kind']),
            ...sl,
        };
    }

    if (p.source === 'turn') {
        const chatId = p.segments[2] ?? '';
        const turn = Number(p.segments[3]);
        const rows = db
            .prepare(
                "SELECT seq, type, author_role, at, COALESCE(search_text,'') AS text FROM chat_entries " +
                    'WHERE chat_id = ? AND turn = ? ORDER BY seq ASC',
            )
            .all(chatId, turn) as Array<Record<string, unknown>>;
        const lines = rows.map(
            (r) =>
                `#${String(r['seq'])} [${str(r['type'])}${str(r['author_role']) ? '/' + str(r['author_role']) : ''}] ${str(r['text'])}`,
        );
        const text = lines.join('\n');
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: 'work',
            source: 'turn',
            at: rows[0] === undefined ? 0 : (num(rows[0]['at']) ?? 0),
            turn,
            kind: 'turn',
            ...sl,
        };
    }

    if (p.source === 'requirement') {
        const taskId = p.segments[2] ?? '';
        const reqId = p.segments[3] ?? '';
        const row = db
            .prepare(
                'SELECT task_id, id, number, status, requirement, created_at, updated_at FROM work_requirements WHERE task_id = ? AND id = ?',
            )
            .get(taskId, reqId) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const text = `#${String(row['number'])} [${str(row['status'])}]\n${str(row['requirement'])}`;
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: 'work',
            source: 'requirement',
            at: num(row['updated_at']) ?? num(row['created_at']) ?? 0,
            kind: 'requirement',
            ...sl,
        };
    }

    if (p.source === 'batch') {
        const taskId = p.segments[2] ?? '';
        const batchId = p.segments[3] ?? '';
        const row = db
            .prepare(
                'SELECT task_id, id, title, plan, status, requirements, created_at FROM work_batches WHERE task_id = ? AND id = ?',
            )
            .get(taskId, batchId) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const text =
            `批 ${batchId} [${str(row['status'])}] ${str(row['title'])}\n\n${str(row['plan'])}`.trim();
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: 'work',
            source: 'batch',
            at: num(row['created_at']) ?? 0,
            kind: 'batch',
            ...sl,
        };
    }

    if (p.source === 'task') {
        const taskId = p.segments[2] ?? '';
        const row = db
            .prepare('SELECT id, number, title, status, updated_at, created_at FROM work_tasks WHERE id = ?')
            .get(taskId) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const text = `#${String(row['number'])} [${str(row['status'])}] ${str(row['title'])}`.trim();
        const sl = sliceText(text, offset, maxChars);
        return { ...sliceBase, category: 'work', source: 'task', at: num(row['updated_at']) ?? 0, kind: 'task', ...sl };
    }

    if (p.source === 'artifact') {
        const id = p.segments[2] ?? '';
        const row = db
            .prepare(
                'SELECT id, chat_id, requirement_id, kind, url, label, title, status, created_at FROM work_artifacts WHERE id = ?',
            )
            .get(id) as Record<string, unknown> | undefined;
        if (row === undefined) throw new Error(`history/ref-not-found：找不到 ${ref}`);
        const text = `[${str(row['kind'])}] ${str(row['title']) || str(row['label'])}\n${str(row['url'])}`.trim();
        const sl = sliceText(text, offset, maxChars);
        return {
            ...sliceBase,
            category: 'artifact',
            source: 'artifact',
            at: num(row['created_at']) ?? 0,
            kind: 'artifact',
            ...sl,
        };
    }

    throw new Error(`history/ref-invalid：不认识的 ref ${ref}`);
}

// ─── related ─────────────────────────────────────────────

export type HistoryRelationName =
    | 'discussed_in'
    | 'implemented_by'
    | 'verified_by'
    | 'belongs_to'
    | 'produced'
    | 'supersedes'
    | 'summarized_from'
    | 'part_of'
    | 'contains';

export interface HistoryRelatedInput {
    ref: string;
    /** 关系名过滤（未知名字只是不命中；不报错，方便 bot 传错也不炸） */
    relations?: string[];
    limit?: number;
}

export interface HistoryRelatedItem {
    ref: string;
    relation: string;
    title: string;
    at?: number;
    evidenceLevel?: string;
    status?: string;
}

export interface HistoryRelatedResult {
    ref: string;
    items: HistoryRelatedItem[];
    hasMore: boolean;
}

function pushUnique(list: HistoryRelatedItem[], seen: Set<string>, item: HistoryRelatedItem): void {
    const key = `${item.ref}\u0000${item.relation}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
}

export function historyRelated(db: DbReader, input: HistoryRelatedInput): HistoryRelatedResult {
    const limit = ceilLimit(input.limit, 10, 20);
    const wanted = input.relations === undefined || input.relations.length === 0 ? undefined : new Set(input.relations);
    const allow = (relation: HistoryRelationName): boolean => wanted === undefined || wanted.has(relation);
    const p = parseRef(input.ref);
    const items: HistoryRelatedItem[] = [];
    const seen = new Set<string>();
    const pushRef = (toRef: string, relation: HistoryRelationName, fallback?: string): void => {
        if (!allow(relation)) return;
        const desc = describeRef(db, toRef);
        pushUnique(items, seen, {
            ref: toRef,
            relation,
            title: desc.title || fallback || toRef,
            ...(desc.at === undefined ? {} : { at: desc.at }),
            ...(desc.evidenceLevel === undefined ? {} : { evidenceLevel: desc.evidenceLevel }),
            ...(desc.status === undefined ? {} : { status: desc.status }),
        });
    };

    // 1) 显式 / 迁移种下的关系图
    if (tableExists(db, 'agent_history_relations')) {
        const rows = db
            .prepare(
                'SELECT from_ref, relation, to_ref FROM agent_history_relations WHERE from_ref = ? OR to_ref = ? LIMIT ?',
            )
            .all(input.ref, input.ref, limit * 2) as Array<{ from_ref: string; relation: string; to_ref: string }>;
        for (const row of rows) {
            if (row.from_ref === input.ref) {
                const rel = row.relation as HistoryRelationName;
                if (allow(rel)) pushRef(row.to_ref, rel);
            } else if (row.to_ref === input.ref) {
                const rel = row.relation as HistoryRelationName;
                if (allow(rel)) pushRef(row.from_ref, rel === 'implemented_by' ? 'belongs_to' : 'part_of');
            }
        }
    }
    // 2) 按 ref 类型推导（既有外键 / 同轮条目）
    if (p.source === 'journal') {
        const chatId = p.segments[2] ?? '';
        const seq = Number(p.segments[3]);
        const row = db
            .prepare('SELECT requirement FROM work_journal WHERE seq = ? AND chat_id = ?')
            .get(seq, chatId) as { requirement?: string | null } | undefined;
        const req = row?.requirement;
        if (typeof req === 'string' && req !== '') {
            pushRef(buildRef('work', 'requirement', chatId, req), 'belongs_to');
            if (tableExists(db, 'work_batches')) {
                const batches = db
                    .prepare(
                        'SELECT id FROM work_batches WHERE task_id = ? AND json_valid(requirements) AND requirements LIKE ?',
                    )
                    .all(chatId, `%"${req}"%`) as Array<{ id: string }>;
                for (const b of batches) pushRef(buildRef('work', 'batch', chatId, b.id), 'implemented_by');
            }
        }
    } else if (p.source === 'requirement') {
        const taskId = p.segments[2] ?? '';
        const reqId = p.segments[3] ?? '';
        if (tableExists(db, 'work_journal')) {
            const js = db
                .prepare('SELECT seq FROM work_journal WHERE chat_id = ? AND requirement = ? ORDER BY seq DESC LIMIT ?')
                .all(taskId, reqId, limit) as Array<{ seq: number }>;
            for (const j of js) pushRef(buildRef('decision', 'journal', taskId, j.seq), 'discussed_in');
        }
        if (tableExists(db, 'work_artifacts')) {
            const arts = db
                .prepare('SELECT id FROM work_artifacts WHERE chat_id = ? AND requirement_id = ? LIMIT ?')
                .all(taskId, reqId, limit) as Array<{ id: string }>;
            for (const a of arts) pushRef(buildRef('artifact', 'artifact', a.id), 'produced');
        }
        if (tableExists(db, 'work_batches')) {
            const batches = db
                .prepare(
                    'SELECT id FROM work_batches WHERE task_id = ? AND json_valid(requirements) AND requirements LIKE ? LIMIT ?',
                )
                .all(taskId, `%"${reqId}"%`, limit) as Array<{ id: string }>;
            for (const b of batches) pushRef(buildRef('work', 'batch', taskId, b.id), 'implemented_by');
        }
    } else if (p.source === 'batch') {
        const taskId = p.segments[2] ?? '';
        const batchId = p.segments[3] ?? '';
        const row = db
            .prepare('SELECT requirements FROM work_batches WHERE task_id = ? AND id = ?')
            .get(taskId, batchId) as { requirements?: string } | undefined;
        const list = parseJson(row?.requirements);
        if (Array.isArray(list)) {
            for (const reqId of list) {
                if (typeof reqId === 'string') pushRef(buildRef('work', 'requirement', taskId, reqId), 'contains');
            }
        }
    } else if (p.source === 'artifact') {
        const id = p.segments[2] ?? '';
        const row = db.prepare('SELECT chat_id, requirement_id FROM work_artifacts WHERE id = ?').get(id) as
            | { chat_id?: string; requirement_id?: string }
            | undefined;
        if (typeof row?.chat_id === 'string' && typeof row?.requirement_id === 'string' && row.requirement_id !== '') {
            pushRef(buildRef('work', 'requirement', row.chat_id, row.requirement_id), 'belongs_to');
        }
    } else if (p.source === 'chat' || p.source === 'session') {
        // 条目 → 它所属的轮单元（+ 同轮摘要 / 产物的关联）
        if (p.source === 'chat') {
            const chatId = p.segments[2] ?? '';
            const seq = Number(p.segments[4]);
            const row = db.prepare('SELECT turn FROM chat_entries WHERE chat_id = ? AND seq = ?').get(chatId, seq) as
                | { turn?: number | null }
                | undefined;
            if (typeof row?.turn === 'number') pushRef(buildRef('work', 'turn', chatId, row.turn), 'part_of');
            if (tableExists(db, 'work_artifacts')) {
                const arts = db
                    .prepare('SELECT id FROM work_artifacts WHERE chat_id = ? AND source_entry_seq = ? LIMIT ?')
                    .all(chatId, seq, limit) as Array<{ id: string }>;
                for (const a of arts) pushRef(buildRef('artifact', 'artifact', a.id), 'produced');
            }
        } else {
            const botId = p.segments[2] ?? '';
            const seq = Number(p.segments[4]);
            const row = db
                .prepare(
                    "SELECT seq, turn, kind, message, COALESCE(search_text,'') AS text FROM agent_session_messages WHERE bot_id = ? AND seq = ?",
                )
                .get(botId, seq) as Record<string, unknown> | undefined;
            if (row !== undefined) {
                const chatId = resolveReverseChatId(db, botId) ?? botId;
                if (typeof row['turn'] === 'number') pushRef(buildRef('work', 'turn', chatId, row['turn']), 'part_of');
                // 摘要 → 被折叠的原文（note 文本里带「轮 a–b」）
                if (str(row['kind']) === 'note') {
                    const m =
                        /轮\s*(\d+)\s*[–—\-~至]\s*(\d+)/.exec(str(row['text'])) ??
                        /轮\s*(\d+)\s*[–—\-~至]\s*(\d+)/.exec(extractSessionText(parseJson(row['message']), false));
                    if (m !== null) {
                        const from = Number(m[1]);
                        const to = Number(m[2]);
                        if (Number.isFinite(from) && Number.isFinite(to) && to >= from) {
                            const old = db
                                .prepare(
                                    'SELECT seq FROM agent_session_messages WHERE bot_id = ? AND retired_at IS NOT NULL AND turn >= ? AND turn <= ? ORDER BY seq ASC LIMIT ?',
                                )
                                .all(botId, from, to, limit) as Array<{ seq: number }>;
                            for (const o of old) {
                                const cat = p.category === 'memory' ? 'conversation' : p.category;
                                pushRef(
                                    buildRef(
                                        cat === 'memory' ? 'conversation' : 'conversation',
                                        'session',
                                        botId,
                                        'msg',
                                        o.seq,
                                    ),
                                    'summarized_from',
                                );
                            }
                        }
                    }
                }
            }
        }
    } else if (p.source === 'turn') {
        const chatId = p.segments[2] ?? '';
        const turn = Number(p.segments[3]);
        if (tableExists(db, 'agent_session_messages')) {
            const botId = resolveBotIdOfChat(db, chatId);
            if (botId !== undefined) {
                const first = db
                    .prepare(
                        'SELECT seq FROM agent_session_messages WHERE bot_id = ? AND turn = ? ORDER BY seq ASC LIMIT 1',
                    )
                    .get(botId, turn) as { seq?: number } | undefined;
                if (first?.seq !== undefined && allow('discussed_in')) {
                    // turn 单元本身是 overview 生成的（无独立表）：用第一条会话消息作「讨论」的指针
                    pushUnique(items, seen, {
                        ref: buildRef('conversation', 'session', botId, 'msg', first.seq),
                        relation: 'discussed_in',
                        title: `轮 #${String(turn)} 的会话原文（首条）`,
                        evidenceLevel: 'E1',
                    });
                }
            }
        }
        if (tableExists(db, 'work_artifacts')) {
            const arts = db
                .prepare(
                    'SELECT a.id FROM work_artifacts a JOIN chat_entries e ON e.seq = a.source_entry_seq ' +
                        'WHERE a.chat_id = ? AND e.chat_id = ? AND e.turn = ? LIMIT ?',
                )
                .all(chatId, chatId, turn, limit) as Array<{ id: string }>;
            for (const a of arts) pushRef(buildRef('artifact', 'artifact', a.id), 'produced');
        }
    }

    const hasMore = items.length > limit;
    return { ref: input.ref, items: items.slice(0, limit), hasMore };
}

// ─── messages：把发给 LLM 的消息历史按可读文本拉回来 ────────
//
// 为什么要有它（2026-12-19 用户裁，u45）：overview 是一行元数据（ref / turnId / sessionSeq /
// tools / sources …）、get 是按 ref 取原文片段 —— 恢复状态时 bot 只能「翻目录 → 逐段 get」，
// lab 实测 6 次 run_code 才拼回一轮。而模型每次请求真正看到的就是 `agent_session_messages`
// 里的 message（transcript）—— 直接按轮把它们吐成可读文本：缺省只要「对话正文」
// （人的话 + assistant 正文），要思考 / 工具调用与结果 / vars 增量再加 `include`。

export interface HistoryMessagesInput {
    /** 房间 id（chatId） */
    id: string;
    /** bot id（缺省按房间解析：`agent_bots.domain_id = id`） */
    botId?: string;
    /** 最近几轮（缺省 1，封顶 5）；给了 turnFrom / turnTo 就用区间 */
    turns?: number;
    turnFrom?: number;
    turnTo?: number;
    /** 缺省只回对话正文；reasoning 思考 / tools 工具调用与结果 / deltas 每步 vars 增量 */
    include?: Array<'reasoning' | 'tools' | 'deltas'>;
    /** 单条消息文本上限（缺省 2000，封顶 8000） */
    maxChars?: number;
    /** 整包字符预算（缺省 8000，封顶 20000）—— 超了丢最早的 */
    maxTotalChars?: number;
}

export type HistoryMessageKind = 'message' | 'delta' | 'notice' | 'reasoning' | 'tool-call' | 'tool-result';

export interface HistoryMessageItem {
    seq: number;
    turn: number | null;
    at: number;
    role: string;
    kind: HistoryMessageKind;
    text: string;
    /** 原文长度（截断前） */
    chars: number;
    truncated?: boolean;
    tool?: string;
}

export interface HistoryMessagesResult {
    id: string;
    botId?: string;
    turns: number[];
    items: HistoryMessageItem[];
    totalChars: number;
    /** 被总预算丢掉的较早条数（>0 ⇒ 看更早的再调一次，或加大 maxTotalChars） */
    omittedBefore: number;
    truncated: boolean;
}

interface HistoryMessagePart {
    role: string;
    kind: HistoryMessageKind;
    text: string;
    tool?: string;
}

/** 从 envelope（meta.envelope）里取更可读的正文（chat 列表 → `from: text`；notify → summary） */
function envelopeTextOf(meta: Record<string, unknown>, prefix: string): string | undefined {
    const env = asRecord(meta['envelope']);
    if (prefix === 'chat:') {
        const chat = env['chat'];
        if (!Array.isArray(chat) || chat.length === 0) return undefined;
        return chat
            .map((c) => {
                const rec = asRecord(c);
                return `${str(rec['from'])}: ${str(rec['text'])}`;
            })
            .join('\n');
    }
    if (prefix === 'notify:') {
        const notify = env['notify'];
        if (!Array.isArray(notify) || notify.length === 0) return undefined;
        const lines = notify
            .map((n) => {
                const rec = asRecord(n);
                return str(rec['summary']) || str(rec['text']) || str(rec['note']);
            })
            .filter((l) => l !== '');
        return lines.length === 0 ? undefined : lines.join('\n');
    }
    return undefined;
}

/** 一段 user 正文是哪类信封：现行紧凑 JSON 信封 / legacy YAML 信封 → `vars` / `chat` / `notify` / null */
function envelopeKindOf(content: string): 'vars' | 'updates' | 'chat' | 'notify' | null {
    const t = content.trimStart();
    if (t.startsWith('{')) {
        try {
            const v = JSON.parse(t) as unknown;
            if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
                const obj = v as Record<string, unknown>;
                if ('chat' in obj) return 'chat';
                if ('notify' in obj) return 'notify';
                if ('updates' in obj) return 'updates';
                if ('vars' in obj) return 'vars';
            }
        } catch {
            /* 不是 JSON（用户正文） */
        }
        return null;
    }
    if (t.startsWith('vars:')) return 'vars';
    if (t.startsWith('chat:')) return 'chat';
    if (t.startsWith('notify:')) return 'notify';
    return null;
}

function extractMessageParts(raw: unknown, meta: Record<string, unknown>, include: Set<string>): HistoryMessagePart[] {
    const obj = asRecord(raw);
    const role = str(obj['role']) || 'other';
    const content = obj['content'];
    const out: HistoryMessagePart[] = [];
    if (typeof content === 'string') {
        if (content === '') return out;
        const envKind = envelopeKindOf(content);
        if (envKind === 'vars' || envKind === 'updates') {
            if (include.has('deltas')) out.push({ role, kind: 'delta', text: content });
            return out;
        }
        if (envKind === 'chat' || envKind === 'notify') {
            const isNotice = envKind === 'notify';
            const pretty = envelopeTextOf(meta, isNotice ? 'notify:' : 'chat:');
            out.push({ role, kind: isNotice ? 'notice' : 'message', text: pretty ?? content });
            return out;
        }
        out.push({ role, kind: 'message', text: content });
        return out;
    }
    if (!Array.isArray(content)) return out;
    for (const rawPart of content) {
        const part = asRecord(rawPart);
        const type = str(part['type']);
        if (type === 'text') {
            const t = str(part['text']);
            if (t !== '') out.push({ role, kind: 'message', text: t });
        } else if (type === 'reasoning') {
            if (!include.has('reasoning')) continue;
            const t = str(part['text']);
            if (t !== '') out.push({ role, kind: 'reasoning', text: t });
        } else if (type === 'tool-call') {
            if (!include.has('tools')) continue;
            const name = str(part['toolName']) || 'tool';
            const args = part['input'] ?? part['args'];
            const argsText = typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2);
            out.push({ role, kind: 'tool-call', text: argsText, tool: name });
        } else if (type === 'tool-result') {
            if (!include.has('tools')) continue;
            const name = str(part['toolName']) || 'tool';
            const output = asRecord(part['output']);
            let value = '';
            if (str(output['type']) === 'text' && typeof output['value'] === 'string') value = output['value'];
            else if (output['value'] !== undefined) value = JSON.stringify(output['value'], null, 2);
            out.push({ role, kind: 'tool-result', text: value, tool: name });
        }
    }
    return out;
}

export function historyMessages(db: DbReader, input: HistoryMessagesInput): HistoryMessagesResult {
    const result: HistoryMessagesResult = {
        id: input.id,
        turns: [],
        items: [],
        totalChars: 0,
        omittedBefore: 0,
        truncated: false,
    };
    if (!tableExists(db, 'agent_session_messages')) return result;
    const botId = input.botId ?? resolveBotIdOfChat(db, input.id);
    if (botId === undefined) return result;
    const include = new Set<string>(input.include ?? []);
    const maxChars = ceilLimit(input.maxChars, 2000, 8000);
    const maxTotal = ceilLimit(input.maxTotalChars, 8000, 20000);

    let turns: number[];
    if (input.turnFrom !== undefined || input.turnTo !== undefined) {
        const conds = ['bot_id = ?', 'turn IS NOT NULL'];
        const params: SQLInputValue[] = [botId];
        if (input.turnFrom !== undefined) {
            conds.push('turn >= ?');
            params.push(input.turnFrom);
        }
        if (input.turnTo !== undefined) {
            conds.push('turn <= ?');
            params.push(input.turnTo);
        }
        const rows = db
            .prepare(
                `SELECT DISTINCT turn FROM agent_session_messages WHERE ${conds.join(' AND ')} ORDER BY turn ASC LIMIT 50`,
            )
            .all(...params) as Array<{ turn?: number }>;
        turns = rows.map((r) => num(r['turn'])).filter((n): n is number => n !== undefined);
    } else {
        const n = ceilLimit(input.turns, 1, 5);
        const rows = db
            .prepare(
                'SELECT DISTINCT turn FROM agent_session_messages WHERE bot_id = ? AND turn IS NOT NULL ORDER BY turn DESC LIMIT ?',
            )
            .all(botId, n) as Array<{ turn?: number }>;
        turns = rows
            .map((r) => num(r['turn']))
            .filter((n): n is number => n !== undefined)
            .sort((a, b) => a - b);
    }
    result.botId = botId;
    result.turns = turns;
    if (turns.length === 0) return result;

    const placeholders = turns.map(() => '?').join(',');
    const rows = db
        .prepare(
            `SELECT seq, turn, at, message, meta FROM agent_session_messages ` +
                `WHERE bot_id = ? AND turn IN (${placeholders}) ORDER BY seq ASC`,
        )
        .all(botId, ...turns) as Array<Record<string, unknown>>;

    const items: HistoryMessageItem[] = [];
    for (const row of rows) {
        const seq = num(row['seq']) ?? 0;
        const turn = num(row['turn']) ?? null;
        const at = num(row['at']) ?? 0;
        const rawMessage = parseJson(row['message']) ?? row['message'];
        const meta = asRecord(parseJson(row['meta']));
        for (const part of extractMessageParts(rawMessage, meta, include)) {
            const full = part.text;
            let text = full;
            let truncated = false;
            if (text.length > maxChars) {
                text = `${text.slice(0, maxChars)}… (+${String(full.length - maxChars)} 字)`;
                truncated = true;
            }
            items.push({
                seq,
                turn,
                at,
                role: part.role,
                kind: part.kind,
                text,
                chars: full.length,
                ...(part.tool === undefined ? {} : { tool: part.tool }),
                ...(truncated ? { truncated: true } : {}),
            });
        }
    }
    // 总预算：保住**最近**的 —— 从尾部往前装，装不下就停（丢最早的）
    let total = 0;
    let keepFrom = items.length;
    for (let i = items.length - 1; i >= 0; i--) {
        const len = items[i]!.text.length;
        if (total + len > maxTotal && keepFrom < items.length) break;
        total += len;
        keepFrom = i;
    }
    const kept = items.slice(keepFrom);
    result.items = kept;
    result.totalChars = kept.reduce((n, item) => n + item.text.length, 0);
    result.omittedBefore = keepFrom;
    result.truncated = keepFrom > 0 || kept.some((item) => item.truncated === true);
    return result;
}

// ─── 会话消息原文（2026-12-20 u37）────────────────────────────

/**
 * 会话消息原文（`chat.sessionMessages`）：**按轮取模型真正读到的每条 message**。
 *
 * 与 `historyMessages` 的分工：那个把消息抽成「可读摘要」（丢掉 envelope 结构 /
 * 只留正文）；这个是给「原始消息」页签看**原文** —— `content` 是字符串就原样
 * （封起来的 YAML 一字不改），是数组（assistant / tool）就 pretty JSON。
 */
export interface HistoryRawMessagesInput {
    id: string;
    botId?: string;
    /** 最近几轮（缺省 3，封顶 20）；给了 turnFrom / turnTo 就用区间 */
    turns?: number;
    turnFrom?: number;
    turnTo?: number;
    includeRetired?: boolean;
}

export interface HistoryRawMessageRow {
    seq: number;
    turn: number | null;
    at: number;
    kind: string;
    role: string;
    /** 已折叠（retired）的旧行 */
    retired?: boolean;
    /** 模型读到的正文：字符串 content 原样（YAML / 文本）；数组 content → pretty JSON */
    content: string;
    /** 原始 message JSON 字符串 */
    raw: string;
    /** meta.envelope（chat / notify 信封；有就带） */
    envelope?: unknown;
    /** meta.origin（public / self / note）—— 外部消息 / 自己产出的过程与通知 */
    origin?: string;
}

export interface HistoryRawMessagesResult {
    id: string;
    botId?: string;
    turns: number[];
    rows: HistoryRawMessageRow[];
}

export function historyRawMessages(db: DbReader, input: HistoryRawMessagesInput): HistoryRawMessagesResult {
    const result: HistoryRawMessagesResult = { id: input.id, turns: [], rows: [] };
    if (!tableExists(db, 'agent_session_messages')) return result;
    const botId = input.botId ?? resolveBotIdOfChat(db, input.id);
    if (botId === undefined) return result;
    result.botId = botId;
    let turns: number[];
    if (input.turnFrom !== undefined || input.turnTo !== undefined) {
        const conds = ['bot_id = ?', 'turn IS NOT NULL'];
        const params: SQLInputValue[] = [botId];
        if (input.turnFrom !== undefined) {
            conds.push('turn >= ?');
            params.push(input.turnFrom);
        }
        if (input.turnTo !== undefined) {
            conds.push('turn <= ?');
            params.push(input.turnTo);
        }
        const rows = db
            .prepare(`SELECT DISTINCT turn FROM agent_session_messages WHERE ${conds.join(' AND ')} ORDER BY turn ASC LIMIT 20`)
            .all(...params) as Array<{ turn?: number }>;
        turns = rows.map((r) => num(r['turn'])).filter((n): n is number => n !== undefined);
    } else {
        const n = ceilLimit(input.turns, 3, 20);
        const rows = db
            .prepare(
                'SELECT DISTINCT turn FROM agent_session_messages WHERE bot_id = ? AND turn IS NOT NULL ORDER BY turn DESC LIMIT ?',
            )
            .all(botId, n) as Array<{ turn?: number }>;
        turns = rows
            .map((r) => num(r['turn']))
            .filter((n): n is number => n !== undefined)
            .sort((a, b) => a - b);
    }
    result.turns = turns;
    if (turns.length === 0) return result;
    const placeholders = turns.map(() => '?').join(',');
    const rows = db
        .prepare(
            `SELECT seq, at, turn, kind, retired_at, meta, message FROM agent_session_messages ` +
                `WHERE bot_id = ? AND turn IN (${placeholders})` +
                `${input.includeRetired === true ? '' : ' AND retired_at IS NULL'} ORDER BY seq ASC`,
        )
        .all(botId, ...turns) as Array<Record<string, unknown>>;
    for (const row of rows) {
        const raw = typeof row['message'] === 'string' ? (row['message'] as string) : JSON.stringify(row['message']);
        const parsed = asRecord(parseJson(raw) ?? row['message']);
        const role = str(parsed['role']) || 'unknown';
        const content = parsed['content'];
        let text: string;
        if (typeof content === 'string') text = content;
        else if (content === undefined) text = raw;
        else text = JSON.stringify(content, null, 2);
        const meta = asRecord(parseJson(row['meta']));
        const retired = num(row['retired_at']) !== undefined;
        const envelope = meta['envelope'];
        const origin = str(meta['origin']);
        result.rows.push({
            seq: num(row['seq']) ?? 0,
            turn: num(row['turn']) ?? null,
            at: num(row['at']) ?? 0,
            kind: str(row['kind']) || 'out',
            role,
            ...(retired ? { retired: true } : {}),
            content: text,
            raw,
            ...(envelope === undefined ? {} : { envelope }),
            ...(origin === '' ? {} : { origin }),
        });
    }
    return result;
}

// ─── history.timeline：两档预算历史找回（u13，2026-12-21） ─────────────────
//
// 压缩后「找回状态」的默认入口：一次调用给两档 ——
//   tier1 = 房间主时间线（`chat_entries` 最近段：user 发言 + agent 结论 + notice；
//           tool / reasoning 连续段折成一行 **steps-index**，带 ref 指向可 `history.get` 的条目）
//   tier2 = 更早的 user 发言（`author_role='human'` 的 chat 条目，向前追溯）
// 两档各带 token 预算（`estimateTokensOf` 口径；缺省 30K / 10K，可被 `<home>/history.json`
// 的 `{ timelineTokens, olderUserTokens }` 或入参覆盖）。超预算时保住**最近**的顺延一段，
// 报 omittedBefore + older 提示（不静默截断）。

export const HISTORY_TIMELINE_DEFAULT_TIMELINE_TOKENS = 30000;
export const HISTORY_TIMELINE_DEFAULT_OLDER_USER_TOKENS = 10000;
const HISTORY_TIMELINE_DEFAULT_MAX_ITEM_CHARS = 3000;
const HISTORY_TIMELINE_ROW_LIMIT = 4000;

export interface HistoryTimelineInput {
    id: string;
    timelineTokens?: number;
    olderUserTokens?: number;
    maxItemChars?: number;
}

export type HistoryTimelineKind = 'user' | 'agent' | 'notice' | 'error' | 'steps';

export interface HistoryTimelineItem {
    kind: HistoryTimelineKind;
    seq: number;
    /** steps-index 段的末 seq（其余 kind 缺席） */
    seqTo?: number;
    at: number;
    turn: number | null;
    text: string;
    chars: number;
    tokens: number;
    truncated?: boolean;
    /** 可直接传给 `api.history.get` 的 ref（steps-index 指向段首条目） */
    ref?: string;
    tools?: string[];
    toolCount?: number;
    reasoningCount?: number;
}

export interface HistoryTimelineTier {
    budgetTokens: number;
    usedTokens: number;
    items: HistoryTimelineItem[];
    /** 更早没装下的条目数（tier1）/ user 发言数（tier2）；0 = 全装下了 */
    omittedBefore: number;
    truncated: boolean;
}

export interface HistoryTimelineOlder {
    /** 两档之外还剩下的更早条目 / user 发言条数 */
    remainingEntries: number;
    remainingUserMessages: number;
    /** 目前装到的最早 seq（null = 没有可装的） */
    oldestSeq: number | null;
    hint: string;
}

export interface HistoryTimelineResult {
    id: string;
    tier1: HistoryTimelineTier;
    tier2: HistoryTimelineTier;
    older: HistoryTimelineOlder;
}

function positiveIntOf(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** `<home>/history.json` 的 timeline 预算覆盖（`{ timelineTokens, olderUserTokens }`；读失败当没配） */
export function historyTimelineConfigOf(home: string | undefined): { timelineTokens: number; olderUserTokens: number } {
    const out = {
        timelineTokens: HISTORY_TIMELINE_DEFAULT_TIMELINE_TOKENS,
        olderUserTokens: HISTORY_TIMELINE_DEFAULT_OLDER_USER_TOKENS,
    };
    if (home === undefined) return out;
    try {
        const parsed = JSON.parse(readFileSync(join(home, 'history.json'), 'utf8')) as Record<string, unknown>;
        const t = positiveIntOf(parsed['timelineTokens']);
        const o = positiveIntOf(parsed['olderUserTokens']);
        if (t !== undefined) out.timelineTokens = t;
        if (o !== undefined) out.olderUserTokens = o;
    } catch {
        /* 没配 / JSON 坏了 → 缺省 */
    }
    return out;
}

function capTimelineText(text: string, maxChars: number): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return { text: `${text.slice(0, maxChars)}… (+${String(text.length - maxChars)} 字)`, truncated: true };
}

interface TimelineStepRun {
    seqFrom: number;
    seqTo: number;
    at: number;
    turn: number | null;
    turnId: string;
    toolNames: Map<string, number>;
    toolCount: number;
    reasoningCount: number;
}

/** 连续 tool / reasoning 段 → 一行 steps-index（带 ref，不占预算） */
function stepsItemOf(run: TimelineStepRun, chatId: string): HistoryTimelineItem {
    const parts: string[] = [];
    if (run.toolCount > 0) {
        const named = [...run.toolNames.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 6);
        const summary = named.map(([n, c]) => (c > 1 ? `${n}×${String(c)}` : n)).join(', ');
        parts.push(
            `工具 ${String(run.toolCount)} 次${summary === '' ? '' : `（${summary}${run.toolNames.size > named.length ? ' …' : ''}）`}`,
        );
    }
    if (run.reasoningCount > 0) parts.push(`思考 ${String(run.reasoningCount)} 条`);
    const range =
        run.seqFrom === run.seqTo ? `seq ${String(run.seqFrom)}` : `seq ${String(run.seqFrom)}–${String(run.seqTo)}`;
    const look =
        run.turn === null
            ? `api.history.search({ filters: { chatId: '${chatId}', seqFrom: ${String(run.seqFrom)}, seqTo: ${String(run.seqTo)} } })`
            : `api.history.messages({ id: '${chatId}', turnFrom: ${String(run.turn)}, turnTo: ${String(run.turn)}, include: ['tools','reasoning'] })`;
    const text = `[steps] ${parts.join(' · ')} · ${range} · 细看：${look}`;
    return {
        kind: 'steps',
        seq: run.seqFrom,
        seqTo: run.seqTo,
        at: run.at,
        turn: run.turn,
        text,
        chars: text.length,
        tokens: estimateTokensOf(text),
        ref: buildRef('execution', 'chat', chatId, 'entry', run.seqFrom),
        tools: [...run.toolNames.keys()],
        toolCount: run.toolCount,
        reasoningCount: run.reasoningCount,
    };
}

/** 从尾部向前装（保住最近的）；最后一条无论如何都留下（否则整包空） */
function fillTimelineTail(
    list: HistoryTimelineItem[],
    budget: number,
): { kept: HistoryTimelineItem[]; used: number } {
    let used = 0;
    let keepFrom = list.length;
    for (let i = list.length - 1; i >= 0; i--) {
        const cost = list[i]!.tokens + 4; // 每行结构开销（kind / seq / at 等标注）
        if (used + cost > budget && keepFrom < list.length) break;
        used += cost;
        keepFrom = i;
    }
    const kept = list.slice(keepFrom);
    return { kept, used: kept.reduce((n, it) => n + it.tokens, 0) };
}

export function historyTimeline(
    db: DbReader,
    input: HistoryTimelineInput,
    options: { home?: string } = {},
): HistoryTimelineResult {
    const cfg = historyTimelineConfigOf(options.home);
    const tier1Budget = positiveIntOf(input.timelineTokens) ?? cfg.timelineTokens;
    const tier2Budget = positiveIntOf(input.olderUserTokens) ?? cfg.olderUserTokens;
    const maxItemChars = ceilLimit(input.maxItemChars, HISTORY_TIMELINE_DEFAULT_MAX_ITEM_CHARS, 8000);
    const result: HistoryTimelineResult = {
        id: input.id,
        tier1: { budgetTokens: tier1Budget, usedTokens: 0, items: [], omittedBefore: 0, truncated: false },
        tier2: { budgetTokens: tier2Budget, usedTokens: 0, items: [], omittedBefore: 0, truncated: false },
        older: { remainingEntries: 0, remainingUserMessages: 0, oldestSeq: null, hint: '' },
    };
    if (!tableExists(db, 'chat_entries')) return result;

    const chatId = input.id;
    const rows = db
        .prepare(
            `SELECT seq, type, author_role, turn, turn_id, at, item FROM chat_entries ` +
                `WHERE chat_id = ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(chatId, HISTORY_TIMELINE_ROW_LIMIT) as Array<Record<string, unknown>>;
    rows.reverse();

    // ── tier1：房间主时间线（tool / reasoning 连续段折成 steps-index）──
    const items: HistoryTimelineItem[] = [];
    let run: TimelineStepRun | null = null;
    const flush = (): void => {
        if (run !== null) {
            items.push(stepsItemOf(run, chatId));
            run = null;
        }
    };
    for (const row of rows) {
        const seq = num(row['seq']) ?? 0;
        const type = str(row['type']);
        const at = num(row['at']) ?? 0;
        const turn = row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']);
        const turnId = str(row['turn_id']);
        if (type === 'tool' || type === 'reasoning') {
            if (run !== null && (run.turnId !== turnId || run.turn !== turn)) flush();
            if (run === null) {
                run = {
                    seqFrom: seq,
                    seqTo: seq,
                    at,
                    turn,
                    turnId,
                    toolNames: new Map(),
                    toolCount: 0,
                    reasoningCount: 0,
                };
            }
            run.seqTo = seq;
            if (type === 'reasoning') run.reasoningCount += 1;
            else {
                run.toolCount += 1;
                const item = asRecord(parseJson(row['item']));
                const name = str(asRecord(item['data'])['name']) || 'tool';
                run.toolNames.set(name, (run.toolNames.get(name) ?? 0) + 1);
            }
            continue;
        }
        flush();
        if (type !== 'chat' && type !== 'notice' && type !== 'error') continue;
        const itemText = extractItemText(parseJson(row['item']), false).trim();
        if (itemText === '') continue;
        const capped = capTimelineText(itemText, maxItemChars);
        const authorRole = str(row['author_role']);
        const kind: HistoryTimelineKind =
            type === 'chat'
                ? authorRole === 'human'
                    ? 'user'
                    : 'agent'
                : type === 'notice'
                  ? 'notice'
                  : 'error';
        items.push({
            kind,
            seq,
            at,
            turn,
            text: capped.text,
            chars: itemText.length,
            tokens: estimateTokensOf(capped.text),
            ...(capped.truncated ? { truncated: true as const } : {}),
            ref: buildRef(kind === 'error' ? 'execution' : 'conversation', 'chat', chatId, 'entry', seq),
        });
    }
    flush();

    const countEntriesBefore = (beforeSeq: number | null): number => {
        const row =
            beforeSeq === null
                ? db.prepare('SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ?').get(chatId)
                : db
                      .prepare('SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ? AND seq < ?')
                      .get(chatId, beforeSeq);
        return num(asRecord(row)['n']) ?? 0;
    };
    const countUserBefore = (beforeSeq: number | null): number => {
        const where = "chat_id = ? AND type = 'chat' AND author_role = 'human'";
        const row =
            beforeSeq === null
                ? db.prepare(`SELECT COUNT(*) AS n FROM chat_entries WHERE ${where}`).get(chatId)
                : db.prepare(`SELECT COUNT(*) AS n FROM chat_entries WHERE ${where} AND seq < ?`).get(chatId, beforeSeq);
        return num(asRecord(row)['n']) ?? 0;
    };

    const t1 = fillTimelineTail(items, tier1Budget);
    result.tier1.items = t1.kept;
    result.tier1.usedTokens = t1.used;
    const tier1FromSeq = t1.kept.length > 0 ? t1.kept[0]!.seq : null;
    result.tier1.omittedBefore = tier1FromSeq === null ? 0 : countEntriesBefore(tier1FromSeq);
    result.tier1.truncated = result.tier1.omittedBefore > 0 || t1.kept.some((it) => it.truncated === true);

    // ── tier2：向前追溯更早的 user 发言（只取 author_role='human' 的 chat 条目）──
    const userWhere = "chat_id = ? AND type = 'chat' AND author_role = 'human'";
    const userRows = (
        tier1FromSeq === null
            ? db.prepare(`SELECT seq, turn, at, item FROM chat_entries WHERE ${userWhere} ORDER BY seq DESC LIMIT 500`).all(chatId)
            : db
                  .prepare(`SELECT seq, turn, at, item FROM chat_entries WHERE ${userWhere} AND seq < ? ORDER BY seq DESC LIMIT 500`)
                  .all(chatId, tier1FromSeq)
    ) as Array<Record<string, unknown>>;
    const tier2Items: HistoryTimelineItem[] = [];
    for (const row of userRows) {
        const seq = num(row['seq']) ?? 0;
        const itemText = extractItemText(parseJson(row['item']), false).trim();
        if (itemText === '') continue;
        const capped = capTimelineText(itemText, maxItemChars);
        tier2Items.push({
            kind: 'user',
            seq,
            at: num(row['at']) ?? 0,
            turn: row['turn'] === null || row['turn'] === undefined ? null : Number(row['turn']),
            text: capped.text,
            chars: itemText.length,
            tokens: estimateTokensOf(capped.text),
            ...(capped.truncated ? { truncated: true as const } : {}),
            ref: buildRef('conversation', 'chat', chatId, 'entry', seq),
        });
    }
    tier2Items.sort((a, b) => a.seq - b.seq);
    const t2 = fillTimelineTail(tier2Items, tier2Budget);
    result.tier2.items = t2.kept;
    result.tier2.usedTokens = t2.used;
    const tier2FromSeq = t2.kept.length > 0 ? t2.kept[0]!.seq : null;
    result.tier2.omittedBefore = tier2FromSeq === null ? 0 : countUserBefore(tier2FromSeq);
    result.tier2.truncated = result.tier2.omittedBefore > 0 || t2.kept.some((it) => it.truncated === true);

    // ── older：两档之外还剩多少、怎么继续查 ──
    // tier1 之外（seq < tier1FromSeq）的条目里，tier2 只捞走了 user 发言 —— 剩下的（工具 / 结论 / 通知等）两档都没装。
    const boundarySeq = tier2FromSeq ?? tier1FromSeq;
    const entriesBeforeTier1 = tier1FromSeq === null ? 0 : countEntriesBefore(tier1FromSeq);
    const usersBeforeTier1 = tier1FromSeq === null ? 0 : countUserBefore(tier1FromSeq);
    const remainingEntries = Math.max(0, entriesBeforeTier1 - result.tier2.items.length);
    const remainingUserMessages = Math.max(0, usersBeforeTier1 - result.tier2.items.length);
    result.older = {
        remainingEntries,
        remainingUserMessages,
        oldestSeq: boundarySeq,
        hint:
            remainingEntries > 0
                ? `两档之外还有 ${String(remainingEntries)} 条更早条目（其中 ${String(remainingUserMessages)} 条 user 发言）没装下：` +
                  `api.history.search({ q: '关键词', filters: { chatId: '${chatId}' } }) 定位 → api.history.get({ ref }) 取原文；` +
                  `或 api.history.messages({ id: '${chatId}', turnFrom, turnTo })`
                : '',
    };
    return result;
}

// ─── 兼容薄壳：chat.sessionHistory → history.search ────────

export interface HistorySessionHistoryInput {
    chatId?: string;
    botId?: string;
    q?: string;
    turnFrom?: number;
    turnTo?: number;
    seqFrom?: number;
    seqTo?: number;
    limit?: number;
    includeRetired?: boolean;
}

export interface HistorySessionHistoryItem {
    seq: number;
    at: number;
    turn: number | null;
    kind: string;
    retired: boolean;
    role: string;
    snippet: string;
    chars: number;
}

export interface HistorySessionHistoryResult {
    items: HistorySessionHistoryItem[];
    nextCursor: string | null;
    hasMore: boolean;
    coverage: HistoryCoverage;
}

/**
 * `chat.sessionHistory` 的兼容薄壳（RFC v2 §13）：旧入参 / 旧返回形状（`items[]` 的八个字段）
 * 走新的 `history.search`（`search_text` + FTS，不再 LIKE 原始 JSON），额外带上 `nextCursor` /
 * `hasMore` / `coverage`。按 seq 升序返回（旧行为）。
 */
export function historySessionHistory(
    db: DbReader,
    input: HistorySessionHistoryInput,
): HistorySessionHistoryResult {
    const limit = ceilLimit(input.limit, 20, 100);
    const res = historySearch(
        db,
        {
            ...(input.q === undefined ? {} : { q: input.q }),
            scope: ['conversation', 'execution', 'memory'],
            filters: {
                source: ['session'],
                ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
                ...(input.botId === undefined ? {} : { agentId: input.botId }),
                ...(input.turnFrom === undefined ? {} : { turnFrom: input.turnFrom }),
                ...(input.turnTo === undefined ? {} : { turnTo: input.turnTo }),
                ...(input.seqFrom === undefined ? {} : { seqFrom: input.seqFrom }),
                ...(input.seqTo === undefined ? {} : { seqTo: input.seqTo }),
                ...(input.includeRetired === undefined ? {} : { includeRetired: input.includeRetired }),
            },
            order: 'time',
            limit,
            // 旧接口没有字符预算（旧行为：limit 条都返回）—— 给个足够大的预算，不因 6 KB 默认值静默截断
            budget: { maxResults: limit, maxOutputChars: 100000 },
        },
        { limitCap: 100 },
    );
    const items: HistorySessionHistoryItem[] = res.results.map((row) => ({
        seq: Number(row.location.seq ?? 0),
        at: row.at,
        turn: row.location.turn === undefined ? null : row.location.turn,
        kind: str(row.location.sessionKind) || row.type,
        retired: row.retired === true,
        role: str(row.location.role),
        snippet: row.snippet,
        chars: row.contentLength,
    }));
    items.sort((a, b) => a.seq - b.seq);
    return { items, nextCursor: res.nextCursor, hasMore: res.hasMore, coverage: res.coverage };
}

function resolveReverseChatId(db: DbReader, botId: string): string | undefined {
    if (!tableExists(db, 'agent_bots')) return undefined;
    const row = db.prepare('SELECT domain_id FROM agent_bots WHERE id = ?').get(botId) as
        | { domain_id?: string | null }
        | undefined;
    return typeof row?.domain_id === 'string' ? row.domain_id : undefined;
}

export { describeRef };
