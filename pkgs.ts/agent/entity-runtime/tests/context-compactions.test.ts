// context-compactions.test.ts —— 压缩账落盘（2026-12-22，任务 #179）。
//
// 为什么：表版日志 `createTableSessionJournal` 的 `recordCompact` 一直是 no-op ——
// 压缩发生过，但账没落盘（只剩 app log 一行，缺 origin / reason / source），事后不可审计。
// 现在它每次压缩写一行 `agent_context_compactions`（= 关闭一个上下文段），这里锁四件事：
//   1. 写进去的字段齐全（position / budget / origin / reason / source / dropped / summary）；
//   2. 读得回来（`readContextCompactions`），缺省字段落 NULL 而不是 0 / 空串；
//   3. 能按 bot / 会话聚合（`aggregateContextCompactions`）；
//   4. 压缩账是旁证：不改快照（`load()` 的 turn / collapsed 只由 `commit` 推进）。
import { logs } from '@opentelemetry/api-logs';
import { describe, expect, it, vi } from 'vitest';

import {
    COMPACTION_LOOP_WINDOW_MS,
    aggregateContextCompactions,
    aggregateRequestsByContext,
    detectCompactionLoop,
    diagnoseCompactions,
    readCompactionRecallMetrics,
    parseContextCompactionRow,
    readContextCompactions,
    segmentRequestsByContext,
} from '../src/context-compactions';
import { openTestStore, seedBot } from './test-store';

const fullDetail = () => ({
    at: '2026-12-22T10:00:00.000Z',
    turn: 3,
    turnId: 't3',
    strategy: 'summary-fold-drop',
    dropped: 12,
    before: { entries: 20, chars: 9000 },
    after: { entries: 8, chars: 3000 },
    durationMs: 1200,
    summarized: true,
    summaryChars: 456,
    summaryUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 50 },
    budget: { keepTurns: 2 },
    retainedFromSeq: 41,
    turnFrom: 1,
    turnTo: 2,
    origin: 'auto' as const,
    reason: '轮首水位到触发线',
    source: 'turn-engine',
    contextId: 'ctx-abc',
});

describe('agent_context_compactions（每次压缩一行结算）', () => {
    it('recordCompact 落库：字段齐全（position / budget / origin / reason / source / dropped / summary）', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-c', type: 'project', domainId: 'task-c' });
        const journal = store.sessionJournal('bot-c');

        journal.recordCompact(fullDetail());

        expect(readContextCompactions(store.db, { botId: 'bot-c' })).toEqual([
            {
                id: 1,
                contextId: 'ctx-abc',
                chatId: 'task-c',
                botId: 'bot-c',
                turn: 3,
                turnId: 't3',
                at: Date.parse('2026-12-22T10:00:00.000Z'),
                strategy: 'summary-fold-drop',
                origin: 'auto',
                reason: '轮首水位到触发线',
                source: 'turn-engine',
                dropped: 12,
                before: { entries: 20, chars: 9000 },
                after: { entries: 8, chars: 3000 },
                durationMs: 1200,
                summarized: true,
                summaryChars: 456,
                summaryError: null,
                summaryUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 50 },
                budget: { keepTurns: 2 },
                position: { retainedFromSeq: 41, turnFrom: 1, turnTo: 2 },
            },
        ]);
    });

    it('缺省字段落 NULL（不写 0 / 空串）：没摘要、没用量、没给位置也能查回', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-m', type: 'project', domainId: 'task-m' });
        const journal = store.sessionJournal('bot-m');

        journal.recordCompact({
            at: '2026-12-22T10:00:01.000Z',
            turn: 1,
            turnId: 't1',
            strategy: 'simple-compactor',
            dropped: 4,
            before: { entries: 10, chars: 800 },
            after: { entries: 6, chars: 500 },
            durationMs: 5,
            summarized: false,
        });

        const [row] = readContextCompactions(store.db, { chatId: 'task-m' });
        expect(row).toMatchObject({
            origin: null,
            reason: null,
            source: null,
            summarized: false,
            summaryChars: null,
            summaryError: null,
            summaryUsage: null,
            budget: null,
            position: { retainedFromSeq: null, turnFrom: null, turnTo: null },
        });
        // 没给 contextId 时兜底生成一个（`ctx-<turnId>-<at>`），仍能对号
        expect(row?.contextId).toBe(`ctx-t1-${Date.parse('2026-12-22T10:00:01.000Z')}`);
    });

    it('按 (chat, bot) 聚合：两次压缩累加、别的 bot / 别的房各归各', () => {
        const store = openTestStore(':memory:');
        // 一房一 bot（agent_bots 的 domain 唯一）：不同 bot 各占一个房
        seedBot(store, { id: 'bot-a', type: 'project', domainId: 'task-x' });
        seedBot(store, { id: 'bot-b', type: 'project', domainId: 'task-y' });
        seedBot(store, { id: 'bot-z', type: 'project', domainId: 'task-z' });
        const a = store.sessionJournal('bot-a');
        const b = store.sessionJournal('bot-b');
        const z = store.sessionJournal('bot-z');

        a.recordCompact({ ...fullDetail(), contextId: 'ctx-a1', turnId: 't1', dropped: 10 });
        a.recordCompact({
            ...fullDetail(),
            contextId: 'ctx-a2',
            turnId: 't2',
            dropped: 5,
            summarized: false,
            summaryUsage: undefined,
            durationMs: 300,
            at: '2026-12-22T11:00:00.000Z',
        });
        b.recordCompact({
            ...fullDetail(),
            contextId: 'ctx-b1',
            turnId: 't1',
            dropped: 3,
            durationMs: 100,
            at: '2026-12-22T10:30:00.000Z',
        });
        z.recordCompact({
            ...fullDetail(),
            contextId: 'ctx-z1',
            turnId: 't1',
            dropped: 7,
            durationMs: 50,
            at: '2026-12-22T10:15:00.000Z',
        });

        const all = aggregateContextCompactions(store.db);
        expect(all.map((agg) => [agg.chatId, agg.botId, agg.compactions, agg.dropped])).toEqual([
            ['task-x', 'bot-a', 2, 15],
            ['task-y', 'bot-b', 1, 3],
            ['task-z', 'bot-z', 1, 7],
        ]);
        const [aggA] = aggregateContextCompactions(store.db, { chatId: 'task-x', botId: 'bot-a' });
        expect(aggA).toMatchObject({
            compactions: 2,
            dropped: 15,
            summarized: 1,
            summaryInputTokens: 1000,
            summaryOutputTokens: 200,
            durationMs: 1500,
            lastAt: Date.parse('2026-12-22T11:00:00.000Z'),
            lastContextId: 'ctx-a2',
        });
    });

    it('压缩账不影响快照：turn / collapsed 只由 commit 推进', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-s', type: 'project', domainId: 'task-s' });
        const journal = store.sessionJournal('bot-s');
        journal.commit({ turn: 1, collapsed: 0, entries: [], logSeqs: {} });
        journal.recordCompact(fullDetail());
        expect(journal.load()).toMatchObject({ turn: 1, collapsed: 0 });
    });

    it('deleteChat 连带清掉这个房的压缩账', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-d', type: 'project', domainId: 'proj:d' });
        store.sessionJournal('bot-d').recordCompact(fullDetail());
        store.saveProject({ id: 'proj:d', name: 'd', dir: null, createdAt: 1 });

        store.deleteChat('proj:d');
        const left = store.db.prepare('SELECT COUNT(*) AS n FROM agent_context_compactions').get() as { n: number };
        expect(Number(left.n)).toBe(0);
    });
});


describe('cost-by-context（请求按压缩切段聚合）', () => {
    const compactionRow = (id: number, at: number, contextId: string, overrides: Record<string, unknown> = {}) =>
        parseContextCompactionRow({
            id,
            context_id: contextId,
            chat_id: 'chat-1',
            bot_id: 'bot-1',
            turn: 2,
            turn_id: 't2',
            at,
            strategy: 'simple-compactor',
            origin: 'auto',
            reason: '轮首水位到触发线',
            source: 'turn-engine',
            dropped: 5,
            before_entries: 10,
            before_chars: 100,
            after_entries: 5,
            after_chars: 50,
            duration_ms: 10,
            summarized: 0,
            summary_chars: null,
            summary_error: null,
            summary_input_tokens: null,
            summary_output_tokens: null,
            summary_cache_read_tokens: null,
            summary_cache_write_tokens: null,
            budget_keep_turns: 2,
            retained_from_seq: 10,
            turn_from: 1,
            turn_to: 1,
            ...overrides,
        });
    const req = (at: number, cost: number | null, overrides: Record<string, unknown> = {}) => ({
        chatId: 'chat-1',
        botId: 'bot-1',
        at,
        cost,
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        ...overrides,
    });

    it('按压缩结算行 at 切段：不重不漏，段内 cost / tokens / 命中率正确', () => {
        const segments = segmentRequestsByContext(
            [
                req(100, 0.01),
                req(200, 0.02, { cacheReadTokens: 0 }),
                // 恰好等于压缩时刻 → 归下一段（段终点不含）
                req(300, 0.03, { inputTokens: 500, cacheReadTokens: 100 }),
            ],
            [compactionRow(1, 300, 'ctx-a'), compactionRow(2, 500, 'ctx-b')],
        );
        expect(segments.map((s) => [s.contextId, s.fromAt, s.toAt, s.requests, s.cost])).toEqual([
            ['ctx-a', null, 300, 2, 0.03],
            ['ctx-b', 300, 500, 1, 0.03],
        ]);
        expect(segments[0]).toMatchObject({
            chatId: 'chat-1',
            botId: 'bot-1',
            inputTokens: 2000,
            outputTokens: 200,
            cacheReadTokens: 800,
            hitRatio: 0.4,
            unpricedRequests: 0,
        });
        expect(segments[0]?.compaction).toMatchObject({
            contextId: 'ctx-a',
            origin: 'auto',
            reason: '轮首水位到触发线',
            source: 'turn-engine',
            dropped: 5,
        });
        expect(segments[1]).toMatchObject({ hitRatio: 0.2, compaction: { contextId: 'ctx-b' } });
    });

    it('两次压缩之间没请求也出一段（requests=0）；末段没被压过 contextId=null 且到「现在」', () => {
        const segments = segmentRequestsByContext(
            [req(100, 0.01), req(800, 0.04)],
            [compactionRow(1, 300, 'ctx-a'), compactionRow(2, 500, 'ctx-b')],
        );
        expect(segments.map((s) => [s.contextId, s.requests, s.fromAt, s.toAt])).toEqual([
            ['ctx-a', 1, null, 300],
            ['ctx-b', 0, 300, 500],
            [null, 1, 500, null],
        ]);
        expect(segments[2]?.compaction).toBeNull();
        expect(segments[2]?.cost).toBeCloseTo(0.04);
    });

    it('无价请求计 unpricedRequests 不进 cost；(chat, bot) 各自切段互不串', () => {
        const segments = segmentRequestsByContext(
            [
                req(100, null),
                req(150, 0.05, { chatId: 'chat-2', botId: 'bot-2' }),
                req(200, 0.01, { botId: 'bot-1b' }),
            ],
            [compactionRow(1, 300, 'ctx-a')],
        );
        // 没被压过的 (chat, bot) 各自只有一段（contextId=null）
        expect(segments.map((s) => [s.chatId, s.botId, s.contextId, s.requests, s.unpricedRequests, s.cost])).toEqual([
            ['chat-1', 'bot-1', 'ctx-a', 1, 1, 0],
            ['chat-1', 'bot-1b', null, 1, 0, 0.01],
            ['chat-2', 'bot-2', null, 1, 0, 0.05],
        ]);
    });

    it('aggregateRequestsByContext 读库：table 版日志落两次压缩 + 请求，按段读回', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-c', type: 'project', domainId: 'task-c' });
        const journal = store.sessionJournal('bot-c');
        const at = (ms: number) => new Date(ms).toISOString();
        journal.recordCompact({
            ...fullDetail(),
            contextId: 'ctx-1',
            at: at(10_000),
            dropped: 3,
        });
        journal.recordCompact({
            ...fullDetail(),
            contextId: 'ctx-2',
            at: at(20_000),
            dropped: 7,
        });
        const ins = store.db.prepare(
            'INSERT INTO agent_turn_requests (chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, ' +
                'output_tokens, cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason, at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        );
        ins.run('task-c', 'bot-c', 1, 't1', 0, 'main', null, 1000, 100, 500, 0, 0.01, 10, 'ok', 'stop', 5_000);
        ins.run('task-c', 'bot-c', 2, 't2', 0, 'main', null, 2000, 100, 1900, 0, 0.02, 10, 'ok', 'stop', 15_000);
        ins.run('task-c', 'bot-c', 3, 't3', 0, 'main', null, 1000, 100, 900, 0, 0.03, 10, 'ok', 'stop', 25_000);

        const segments = aggregateRequestsByContext(store.db, { chatId: 'task-c' });
        expect(segments.map((s) => [s.contextId, s.requests, s.cost, s.fromAt, s.toAt])).toEqual([
            ['ctx-1', 1, 0.01, null, 10_000],
            ['ctx-2', 1, 0.02, 10_000, 20_000],
            [null, 1, 0.03, 20_000, null],
        ]);
        expect(segments[1]?.compaction?.dropped).toBe(7);
        expect(segments[2]?.hitRatio).toBe(0.9);
    });
});


// 假 OTel logger：把 journalLog.emit 的记录收起来（api-logs 的全局 provider 只能设一次）
const captured: Array<{ body?: unknown; attributes?: Record<string, unknown> }> = [];
logs.setGlobalLoggerProvider({
    getLogger: () => ({
        emit: (record: { body?: unknown; attributes?: Record<string, unknown> }) => {
            captured.push(record);
        },
        enabled: () => true,
    }),
} as unknown as Parameters<typeof logs.setGlobalLoggerProvider>[0]);

describe('压缩策略只读诊断（diagnoseCompactions，strategy-tuning）', () => {
    const row = (id: number, at: number, chatId: string, botId: string, over: Record<string, unknown> = {}) =>
        parseContextCompactionRow({
            id,
            context_id: `ctx-${id}`,
            chat_id: chatId,
            bot_id: botId,
            turn: 1,
            turn_id: `t${id}`,
            at,
            strategy: 'simple-compactor',
            origin: 'auto',
            reason: '轮首水位到触发线',
            source: 'turn-engine',
            dropped: 2,
            before_entries: 10,
            before_chars: 1000,
            after_entries: 8,
            after_chars: 800,
            duration_ms: 100,
            summarized: 0,
            summary_chars: null,
            summary_error: null,
            summary_input_tokens: null,
            summary_output_tokens: null,
            summary_cache_read_tokens: null,
            summary_cache_write_tokens: null,
            budget_keep_turns: 0,
            retained_from_seq: null,
            turn_from: 1,
            turn_to: 1,
            ...over,
        });

    it('分布（origin/reason/source）+ 每 bot 频率 + 平均 dropped + 摘要用量 + 建议', () => {
        const rows = [
            row(1, 0, 'chat-a', 'bot-a', { dropped: 1 }),
            row(2, 600_000, 'chat-a', 'bot-a', {
                dropped: 2,
                summarized: 1,
                summary_chars: 40,
                summary_input_tokens: 100,
                summary_output_tokens: 20,
            }),
            row(3, 1_200_000, 'chat-a', 'bot-a', { dropped: 3, origin: 'manual', reason: '手动', source: 'compress-tool' }),
            row(4, 3_600_000, 'chat-b', 'bot-b', { dropped: 5, origin: 'manual', reason: '手动', source: 'compress-tool' }),
        ];
        const d = diagnoseCompactions(rows);
        expect(d.total).toBe(4);
        expect(d.auto).toBe(2);
        expect(d.manual).toBe(2);
        const counts = (list: readonly { key: string; compactions: number }[]) =>
            Object.fromEntries(list.map((item) => [item.key, item.compactions]));
        expect(counts(d.byOrigin)).toEqual({ auto: 2, manual: 2 });
        expect(counts(d.byReason)).toEqual({ 轮首水位到触发线: 2, 手动: 2 });
        expect(counts(d.bySource)).toEqual({ 'turn-engine': 2, 'compress-tool': 2 });
        expect(d.window).toEqual({ from: 0, to: 3_600_000, hours: 1 });
        expect(d.perBot.map((b) => [b.botId, b.compactions, b.avgDropped, b.summaryInputTokens])).toEqual([
            ['bot-a', 3, 2, 100],
            ['bot-b', 1, 5, 0],
        ]);
        expect(d.perBot[0]?.perHour).toBe(3);
        expect(d.avgDropped).toBe(2.75);
        expect(d.avgBeforeEntries).toBe(10);
        expect(d.avgAfterEntries).toBe(8);
        expect(d.summarized).toBe(1);
        expect(d.summaryInputTokens).toBe(100);
        expect(d.summaryOutputTokens).toBe(20);
        // 建议是文字（只读，不自动改配置）：高频 bot / 摘要用量都点到了
        expect(d.advice.some((line) => line.includes('bot-a') && line.includes('频繁'))).toBe(true);
        expect(d.advice.some((line) => line.includes('摘要'))).toBe(true);
    });

    it('连续压缩命中（loops）：同 (chat,bot) 10 分钟内 ≥2 次就计数（数据面可查，不依赖日志）', () => {
        const rows = [
            row(1, 0, 'chat-a', 'bot-a'),
            row(2, 100, 'chat-a', 'bot-a'), // 距上次 100ms → 命中
            row(3, 600_000, 'chat-a', 'bot-a'), // 距 100 不到 10 分钟 → 命中
            row(4, 600_000 + 600_001, 'chat-a', 'bot-a'), // 隔 10 分钟多 → 不算
            row(5, 0, 'chat-b', 'bot-b'),
        ];
        const d = diagnoseCompactions(rows);
        expect(d.loops.windowMs).toBe(COMPACTION_LOOP_WINDOW_MS);
        expect(d.loops.count).toBe(2);
        expect(d.loops.items.map((x) => [x.botId, x.gapMs])).toEqual([
            ['bot-a', 100],
            ['bot-a', 599_900],
        ]);
        expect(d.advice.some((line) => line.includes('连续压缩'))).toBe(true);
        // 窗口内只一次 → 不命中
        expect(diagnoseCompactions([row(1, 0, 'chat-a', 'bot-a')]).loops).toMatchObject({ count: 0, items: [] });
    });

    it('空窗口：全 0、window null、给一句提示', () => {
        const d = diagnoseCompactions([]);
        expect(d).toMatchObject({
            total: 0,
            auto: 0,
            manual: 0,
            byOrigin: [],
            byReason: [],
            perBot: [],
            avgDropped: 0,
            window: { from: null, to: null, hours: null },
        });
        expect(d.advice).toHaveLength(1);
    });
});


describe('连续压缩保护（loop-guard）', () => {
    it('detectCompactionLoop：10 分钟内 ≥2 次才算连续压缩', () => {
        const t0 = 1_000_000;
        expect(detectCompactionLoop([t0])).toMatchObject({ loop: false, count: 1, since: null });
        expect(detectCompactionLoop([t0, t0 + 5 * 60_000])).toMatchObject({ loop: true, count: 2, since: t0 });
        // 超过窗口（11 分钟）→ 不算
        expect(detectCompactionLoop([t0, t0 + 11 * 60_000])).toMatchObject({ loop: false, count: 1, since: null });
        // 窗口/阈值可覆盖
        expect(detectCompactionLoop([t0, t0 + 1_000], { windowMs: 500, threshold: 2 })).toMatchObject({
            loop: false,
            count: 1,
        });
        expect(detectCompactionLoop([t0, t0 + 1_000, t0 + 2_000], { windowMs: 5_000, threshold: 3 })).toMatchObject({
            loop: true,
            count: 3,
        });
    });

    it('表版日志连续两次压缩（10 分钟内）→ 走 app logger 告警（[compact-loop] + 字段）；隔得久不告警', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-loop', type: 'project', domainId: 'task-loop' });
        seedBot(store, { id: 'bot-far', type: 'project', domainId: 'task-far' });
        captured.length = 0;
        const journal = store.sessionJournal('bot-loop');
        journal.recordCompact({ ...fullDetail(), contextId: 'ctx-1', at: '2026-12-22T10:00:00.000Z' });
        expect(captured).toHaveLength(0);
        journal.recordCompact({ ...fullDetail(), contextId: 'ctx-2', at: '2026-12-22T10:05:00.000Z' });
        expect(captured).toHaveLength(1);
        const line = String(captured[0]?.body ?? '');
        expect(line).toContain('[compact-loop]');
        expect(line).toContain('bot-loop');
        expect(line).toContain('2 次');
        expect(captured[0]?.attributes).toMatchObject({
            'diy.compact_loop.bot_id': 'bot-loop',
            'diy.compact_loop.count': 2,
        });
        // 隔 11 分钟：不告警
        const far = store.sessionJournal('bot-far');
        far.recordCompact({ ...fullDetail(), contextId: 'ctx-3', at: '2026-12-22T10:00:00.000Z' });
        far.recordCompact({ ...fullDetail(), contextId: 'ctx-4', at: '2026-12-22T10:11:00.000Z' });
        expect(captured).toHaveLength(1);
        // 告警不改落账：4 行都写进去了
        const n = store.db.prepare('SELECT COUNT(*) AS n FROM agent_context_compactions').get() as { n: number };
        expect(Number(n.n)).toBe(4);
    });
});


describe('压缩后召回指标（readCompactionRecallMetrics）', () => {
    it('压缩后 N 轮内 out 消息调了 history.timeline / messages 才算召回；note 指令不算', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-r', type: 'project', domainId: 'task-r' });
        const journal = store.sessionJournal('bot-r');
        const t0 = Date.parse('2026-12-22T10:00:00.000Z');
        const at = (ms: number) => new Date(ms).toISOString();
        // 第 1 次：折叠多（12 条），同轮调 history.timeline → 召回
        journal.recordCompact({ ...fullDetail(), contextId: 'ctx-1', turn: 5, dropped: 12, at: at(t0) });
        // 第 2 次：折叠少（3 条），下一轮调 history.messages → 召回
        journal.recordCompact({ ...fullDetail(), contextId: 'ctx-2', turn: 10, dropped: 3, at: at(t0 + 3_600_000) });
        // 第 3 次：折叠少，窗口内只调了别的工具 / 窗口外才调 timeline → 未召回
        journal.recordCompact({ ...fullDetail(), contextId: 'ctx-3', turn: 20, dropped: 2, at: at(t0 + 7_200_000) });

        const ins = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message) VALUES (?,?,?,?,?)',
        );
        const call = (toolName: string, input: unknown) =>
            JSON.stringify({ role: 'assistant', content: [{ type: 'tool-call', toolName, input }] });
        const text = JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: '不用查' }] });
        // ctx-1：同轮（turn 5）out 调 history.timeline
        ins.run('bot-r', t0 + 1000, 5, 'out', call('run_code', { code: "api.history.timeline({ id: 'task-r' })" }));
        // 自查指令是 note：里头有 history.timeline 字样也不算
        ins.run(
            'bot-r',
            t0 + 500,
            5,
            'note',
            JSON.stringify({ role: 'user', content: 'api.history.timeline 必做' }),
        );
        // ctx-2：turn 11（窗口内）out 调 history.messages
        ins.run('bot-r', t0 + 3_601_000, 11, 'out', call('run_code', { code: "api.history.messages({ id: 'task-r' })" }));
        // ctx-3：turn 21 out 调别的工具；turn 24（超出 3 轮窗口）才调 timeline
        ins.run('bot-r', t0 + 7_201_000, 21, 'out', text);
        // 假阳性防线：tool-result 的输出文本里出现 history.timeline 字样（search 回显自查指令等）不算调过
        ins.run(
            'bot-r',
            t0 + 7_202_000,
            21,
            'out',
            JSON.stringify({
                role: 'tool',
                content: [
                    { type: 'tool-result', toolName: 'run_code', output: { type: 'text', value: '调 `api.history.timeline` 必做' } },
                ],
            }),
        );
        ins.run('bot-r', t0 + 7_209_000, 24, 'out', call('run_code', { code: 'api.history.timeline({})' }));

        const report = readCompactionRecallMetrics(store.db, { chatId: 'task-r' });
        expect(report.withinTurns).toBe(3);
        expect(report.rows.map((r) => [r.contextId, r.dropped, r.timelineCalled, r.messagesCalled, r.recalled])).toEqual([
            ['ctx-1', 12, true, false, true],
            ['ctx-2', 3, false, true, true],
            ['ctx-3', 2, false, false, false],
        ]);
        expect(report.summary).toMatchObject({
            total: 3,
            recalled: 2,
            timelineCalled: 1,
            messagesCalled: 1,
            heavy: { total: 1, recalled: 1 },
            light: { total: 2, recalled: 1 },
        });
        expect(report.summary.recallRate).toBeCloseTo(0.667, 2);

        // withinTurns 覆盖：放宽到 4 轮 → ctx-3 也算召回
        const wider = readCompactionRecallMetrics(store.db, { chatId: 'task-r', withinTurns: 4 });
        expect(wider.rows.at(-1)?.recalled).toBe(true);
        expect(wider.summary.recalled).toBe(3);
    });
});
