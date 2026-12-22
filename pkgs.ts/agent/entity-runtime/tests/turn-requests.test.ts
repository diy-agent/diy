// turn-requests.test.ts —— 每模型请求一条账（2026-12-16 #17）。
//
// 为什么：每步用量原先进不了库（只在 open_usage 里累加、轮收尾即清；整轮合计在 turns），
// 「第 N 步花了多少」只能翻 OTel trace。花费统计是核心诉求，所以每次请求同步落一行。
import { describe, expect, it } from 'vitest';

import { readTurnRequests } from '../src/turn-requests';
import { openTestStore, seedBot } from './test-store';

describe('agent_turn_requests（每请求一条）', () => {
    it('journal.usage 写一行：归属 / step / token / cost / vision / 缺省 NULL；收尾不清账', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-r', type: 'task', domainId: 'task-r' });
        const journal = store.sessionJournal('bot-r');
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage({
            turn: 1,
            turnId: 't1',
            step: 0,
            modelKey: 'm-a',
            usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3 },
            cost: 0.5,
            durationMs: 321,
            status: 'ok',
            finishReason: 'stop',
        });
        journal.usage({
            turn: 1,
            turnId: 't1',
            step: 0,
            modelKey: 'm-v',
            kind: 'vision',
            usage: { inputTokens: 7, outputTokens: 1 },
        });
        journal.commit({ turn: 1, collapsed: 0, entries: [], logSeqs: {}, closedTurnId: 't1' });

        const rows = store.db
            .prepare(
                'SELECT chat_id, bot_id, turn, turn_id, step, kind, model_key, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, duration_ms, status, finish_reason FROM agent_turn_requests ORDER BY id ASC',
            )
            .all();
        expect(rows).toEqual([
            {
                chat_id: 'task-r',
                bot_id: 'bot-r',
                turn: 1,
                turn_id: 't1',
                step: 0,
                kind: 'main',
                model_key: 'm-a',
                input_tokens: 100,
                output_tokens: 10,
                cache_read_tokens: 20,
                cache_write_tokens: 3,
                cost: 0.5,
                duration_ms: 321,
                status: 'ok',
                finish_reason: 'stop',
            },
            {
                chat_id: 'task-r',
                bot_id: 'bot-r',
                turn: 1,
                turn_id: 't1',
                step: 0,
                kind: 'vision',
                model_key: 'm-v',
                input_tokens: 7,
                output_tokens: 1,
                cache_read_tokens: null,
                cache_write_tokens: null,
                cost: null,
                duration_ms: null,
                status: null,
                finish_reason: null,
            },
        ]);

        const read = readTurnRequests(store.db, { chatId: 'task-r' });
        expect(read).toEqual([
            {
                id: 1,
                chatId: 'task-r',
                botId: 'bot-r',
                turn: 1,
                turnId: 't1',
                step: 0,
                kind: 'main',
                modelKey: 'm-a',
                inputTokens: 100,
                outputTokens: 10,
                cacheReadTokens: 20,
                cacheWriteTokens: 3,
                cost: 0.5,
                durationMs: 321,
                status: 'ok',
                finishReason: 'stop',
                at: expect.any(Number),
            },
            {
                id: 2,
                chatId: 'task-r',
                botId: 'bot-r',
                turn: 1,
                turnId: 't1',
                step: 0,
                kind: 'vision',
                modelKey: 'm-v',
                inputTokens: 7,
                outputTokens: 1,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                cost: null,
                durationMs: null,
                status: null,
                finishReason: null,
                at: expect.any(Number),
            },
        ]);
        // limit = 最近 N 行，返回仍按发生顺序（旧→新）
        expect(readTurnRequests(store.db, { chatId: 'task-r', limit: 1 }).map((row) => row.kind)).toEqual(['vision']);
    });

    it('deleteChat 连带清掉这个房的请求账', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-d', type: 'project', domainId: 'proj:d' });
        const journal = store.sessionJournal('bot-d');
        journal.begin({ turn: 1, turnId: 'td' });
        journal.usage({ turn: 1, turnId: 'td', step: 0, modelKey: 'm', usage: { inputTokens: 1, outputTokens: 1 } });
        store.saveProject({ id: 'proj:d', name: 'd', workspace: null, createdAt: 1 });

        store.deleteChat('proj:d');
        const left = store.db.prepare('SELECT COUNT(*) AS n FROM agent_turn_requests').get() as { n: number };
        expect(Number(left.n)).toBe(0);
    });
});
