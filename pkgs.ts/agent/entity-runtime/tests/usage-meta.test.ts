// usage-meta.test.ts —— per-request 用量元数据补全（Work #355）。
//
// 锁三件事：
//   1. `usageBucketsOfRaw`：各家网关的缓存/推理字段别名都认（OpenAI / DeepSeek 原生 / 顶层 cached_tokens …）；
//      没报 = undefined（不是 0）。
//   2. `agent_turn_requests` 的新列真写得进去（reasoning/total/usage_raw/response_id/ttft/error_code/http_status/usage_source）；
//      没给的 = NULL。
//   3. 摘要调用能落成 `kind='summary'` 的请求行。
import { describe, expect, it } from 'vitest';

import { usageBucketsOfRaw } from '@diy-agent/agent';
import { seedBot, openTestStore } from './test-store';

describe('usageBucketsOfRaw：各家网关的缓存 / 推理字段别名', () => {
    it('OpenAI 风格：prompt_tokens_details.cached_tokens + completion_tokens_details.reasoning_tokens', () => {
        expect(
            usageBucketsOfRaw({
                prompt_tokens: 1000,
                prompt_tokens_details: { cached_tokens: 900 },
                completion_tokens: 50,
                completion_tokens_details: { reasoning_tokens: 20 },
            }),
        ).toEqual({ cacheReadTokens: 900, reasoningTokens: 20 });
    });

    it('DeepSeek 原生别名：prompt_cache_hit_tokens / reasoning_tokens（顶层）', () => {
        expect(
            usageBucketsOfRaw({
                prompt_tokens: 1000,
                prompt_cache_hit_tokens: 700,
                prompt_cache_miss_tokens: 300,
                reasoning_tokens: 5,
            }),
        ).toEqual({ cacheReadTokens: 700, reasoningTokens: 5 });
    });

    it('其它别名：顶层 cached_tokens / cache_read_input_tokens / cache_created_input_tokens', () => {
        expect(usageBucketsOfRaw({ cached_tokens: 11 })).toEqual({ cacheReadTokens: 11 });
        expect(usageBucketsOfRaw({ cache_read_input_tokens: 12, cache_created_input_tokens: 3 })).toEqual({
            cacheReadTokens: 12,
            cacheWriteTokens: 3,
        });
        expect(usageBucketsOfRaw({ prompt_tokens_details: { cache_write_tokens: 7 } })).toEqual({
            cacheWriteTokens: 7,
        });
    });

    it('没报 = {}（未知 ≠ 0）；不是对象也一样', () => {
        expect(usageBucketsOfRaw({ prompt_tokens: 100, completion_tokens: 5 })).toEqual({});
        expect(usageBucketsOfRaw(null)).toEqual({});
        expect(usageBucketsOfRaw('nope')).toEqual({});
        // 明确报 0 是事实（不是「没报」）
        expect(usageBucketsOfRaw({ prompt_tokens_details: { cached_tokens: 0 } })).toEqual({ cacheReadTokens: 0 });
    });
});

describe('agent_turn_requests 新列（#355）', () => {
    it('usage() 把元数据写进去；没给的落 NULL', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-u', type: 'project', domainId: 'task-u' });
        const journal = store.sessionJournal('bot-u');

        journal.usage({
            turn: 1,
            turnId: 't1',
            step: 0,
            modelKey: 'stub/model',
            usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 90, reasoningTokens: 7 },
            reasoningTokens: 7,
            totalTokens: 110,
            usageRaw: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } },
            responseId: 'chatcmpl-x',
            ttftMs: 321,
            errorCode: 'gateway/429',
            httpStatus: 429,
            usageSource: 'reported',
        });
        journal.usage({
            turn: 1,
            turnId: 't1',
            step: 1,
            modelKey: 'stub/model',
            usage: { inputTokens: 200, outputTokens: 20 },
            usageSource: 'missing',
        });

        const rows = store.db
            .prepare(
                'SELECT step, kind, reasoning_tokens, total_tokens, usage_raw, response_id, ttft_ms, ' +
                    'error_code, http_status, usage_source FROM agent_turn_requests ORDER BY step',
            )
            .all() as Array<Record<string, unknown>>;
        expect(rows).toHaveLength(2);
        expect(rows[0]).toEqual({
            step: 0,
            kind: 'main',
            reasoning_tokens: 7,
            total_tokens: 110,
            usage_raw: JSON.stringify({
                prompt_tokens: 100,
                completion_tokens: 10,
                prompt_tokens_details: { cached_tokens: 90 },
            }),
            response_id: 'chatcmpl-x',
            ttft_ms: 321,
            error_code: 'gateway/429',
            http_status: 429,
            usage_source: 'reported',
        });
        // 没给 = NULL（不补 0）
        expect(rows[1]).toEqual({
            step: 1,
            kind: 'main',
            reasoning_tokens: null,
            total_tokens: null,
            usage_raw: null,
            response_id: null,
            ttft_ms: null,
            error_code: null,
            http_status: null,
            usage_source: 'missing',
        });
    });

    it('摘要调用可以落成 kind=summary 的请求行（带 cost）', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-s', type: 'project', domainId: 'task-s' });
        const journal = store.sessionJournal('bot-s');
        journal.usage({
            turn: 2,
            turnId: 't2',
            step: 3,
            modelKey: 'stub/model',
            usage: { inputTokens: 1000, outputTokens: 200 },
            cost: 0.01,
            kind: 'summary',
        });
        const row = store.db
            .prepare('SELECT kind, cost, input_tokens, output_tokens FROM agent_turn_requests')
            .get() as Record<string, unknown>;
        expect(row).toEqual({ kind: 'summary', cost: 0.01, input_tokens: 1000, output_tokens: 200 });
    });
});
