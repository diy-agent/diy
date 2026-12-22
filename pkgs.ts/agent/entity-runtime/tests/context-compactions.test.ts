// context-compactions.test.ts —— 压缩账落盘（2026-12-22，任务 #179）。
//
// 为什么：表版日志 `createTableSessionJournal` 的 `recordCompact` 一直是 no-op ——
// 压缩发生过，但账没落盘（只剩 app log 一行，缺 origin / reason / source），事后不可审计。
// 现在它每次压缩写一行 `agent_context_compactions`（= 关闭一个上下文段），这里锁四件事：
//   1. 写进去的字段齐全（position / budget / origin / reason / source / dropped / summary）；
//   2. 读得回来（`readContextCompactions`），缺省字段落 NULL 而不是 0 / 空串；
//   3. 能按 bot / 会话聚合（`aggregateContextCompactions`）；
//   4. 压缩账是旁证：不改快照（`load()` 的 turn / collapsed 只由 `commit` 推进）。
import { describe, expect, it } from 'vitest';

import { aggregateContextCompactions, readContextCompactions } from '../src/context-compactions';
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
        seedBot(store, { id: 'bot-c', type: 'task', domainId: 'task-c' });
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
        seedBot(store, { id: 'bot-m', type: 'task', domainId: 'task-m' });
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
        seedBot(store, { id: 'bot-a', type: 'task', domainId: 'task-x' });
        seedBot(store, { id: 'bot-b', type: 'task', domainId: 'task-y' });
        seedBot(store, { id: 'bot-z', type: 'task', domainId: 'task-z' });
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
        seedBot(store, { id: 'bot-s', type: 'task', domainId: 'task-s' });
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
