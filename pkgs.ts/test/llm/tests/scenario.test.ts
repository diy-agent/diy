// scenario.test.ts —— 故障场景的契约本身（解析 / 匹配 / 预算）与进程内执行器。
//
// 为什么这两样必须钉死：它是**测试与 dev 手工实验共用的唯一真源**。它一旦漂，
// 「吐 5 帧断流」在单测里和在真实例里就是两件事，回归等于白写。

import { describe, expect, it } from 'vitest';

import { createFaultFetch } from '../src/fault-fetch';
import {
    ScenarioRunner,
    describeFault,
    describeScenario,
    matchesScenario,
    parseDuration,
    parseFault,
    type RequestContext,
    type Scenario,
} from '../src/scenario';

const ctx = (over: Partial<RequestContext> = {}): RequestContext => ({
    url: 'https://gw.test/v1/chat/completions',
    index: 0,
    at: 1_000,
    ...over,
});

describe('解析', () => {
    it('六种动作都认，带 s / ms 后缀都收', () => {
        expect(parseFault('epipe')).toEqual({ kind: 'epipe' });
        expect(parseFault('empty')).toEqual({ kind: 'empty' });
        expect(parseFault('status=429')).toEqual({ kind: 'status', status: 429 });
        expect(parseFault('headers-delay=120s')).toEqual({ kind: 'headers-delay', ms: 120_000 });
        expect(parseFault('slow-chunks=800ms')).toEqual({ kind: 'slow-chunks', betweenMs: 800 });
        expect(parseFault('mid-stream-reset@5')).toEqual({ kind: 'mid-stream-reset', afterFrames: 5 });
    });

    it('认不出来的返回 undefined；状态码越界也不收', () => {
        expect(parseFault('胡说')).toBeUndefined();
        expect(parseFault('status=200')).toBeUndefined();
        expect(parseFault('headers-delay')).toBeUndefined();
        expect(parseFault('mid-stream-reset@0')).toBeUndefined();
        expect(parseDuration('1.5s')).toBe(1500);
    });

    it('人话描述带条件与预算（面板与失败信息都读它）', () => {
        expect(describeFault({ kind: 'status', status: 429 })).toContain('429');
        const text = describeScenario({
            name: '偶发断流',
            action: { kind: 'mid-stream-reset', afterFrames: 5 },
            match: { session: 'bot:a', everyNth: 3 },
            budget: { maxHits: 2, ttlMs: 600_000 },
        });
        expect(text).toContain('偶发断流');
        expect(text).toContain('session=bot:a');
        expect(text).toContain('最多 2 次');
        expect(text).toContain('600s 后失效');
    });
});

describe('匹配', () => {
    it('按路径 / 会话 / 模型 / 每 N 个判，任一不满足就放行', () => {
        const scenario: Scenario = { name: 's', action: { kind: 'epipe' }, match: { session: 'bot:a', model: 'm-1' } };
        expect(matchesScenario(scenario, ctx({ session: 'bot:a', model: 'm-1' }))).toBe(true);
        expect(matchesScenario(scenario, ctx({ session: 'bot:b', model: 'm-1' }))).toBe(false);
        expect(matchesScenario(scenario, ctx({ session: 'bot:a', model: 'm-2' }))).toBe(false);

        const every: Scenario = { name: 'e', action: { kind: 'epipe' }, match: { everyNth: 3 } };
        expect(matchesScenario(every, ctx({ index: 0 }))).toBe(true);
        expect(matchesScenario(every, ctx({ index: 1 }))).toBe(false);
        expect(matchesScenario(every, ctx({ index: 3 }))).toBe(true);

        const path: Scenario = { name: 'p', action: { kind: 'epipe' }, match: { path: '/chat/completions' } };
        expect(matchesScenario(path, ctx())).toBe(true);
        expect(matchesScenario(path, ctx({ url: 'https://gw.test/v1/models' }))).toBe(false);
    });
});

describe('预算（防忘关）', () => {
    it('maxHits：命中够次数就停', () => {
        const runner = new ScenarioRunner([
            { name: 's', action: { kind: 'epipe' }, budget: { maxHits: 2 } },
        ]);
        expect(runner.next(ctx({ index: 0 }))).toBeDefined();
        expect(runner.next(ctx({ index: 1 }))).toBeDefined();
        expect(runner.next(ctx({ index: 2 }))).toBeUndefined();
        expect(runner.hitCount).toBe(2);
    });

    it('ttlMs 从**第一次命中**起算（还没被用到时不过期）', () => {
        // 带 match：这样「不匹配的请求」不会消耗 TTL 起点
        const runner = new ScenarioRunner([
            { name: 's', action: { kind: 'epipe' }, match: { model: 'm-1' }, budget: { ttlMs: 1_000 } },
        ]);
        // 先放行一个不匹配的（时间已经过去很久）
        expect(runner.next(ctx({ index: 0, at: 100_000, model: 'other' }))).toBeUndefined();
        // 第一次命中从 100_000 起算
        expect(runner.next(ctx({ index: 1, at: 100_000, model: 'm-1' }))).toBeDefined();
        expect(runner.next(ctx({ index: 2, at: 100_500, model: 'm-1' }))).toBeDefined();
        expect(runner.next(ctx({ index: 3, at: 101_000, model: 'm-1' }))).toBeUndefined();
    });

    it('reset 之后重新开始（测试 beforeEach 用）', () => {
        const runner = new ScenarioRunner([{ name: 's', action: { kind: 'epipe' }, budget: { maxHits: 1 } }]);
        expect(runner.next(ctx())).toBeDefined();
        expect(runner.next(ctx({ index: 1 }))).toBeUndefined();
        runner.reset();
        expect(runner.next(ctx({ index: 2 }))).toBeDefined();
    });
});

/** 假上游：200 + 三段 SSE 帧 */
function sseFetch(): typeof globalThis.fetch {
    return (async () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const frame of ['data: one\n\n', 'data: two\n\n', 'data: [DONE]\n\n']) {
                    controller.enqueue(encoder.encode(frame));
                }
                controller.close();
            },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof globalThis.fetch;
}

async function drain(res: Response): Promise<string> {
    return res.text();
}

describe('进程内执行器', () => {
    it('epipe：抛的错误带 code（`isTransportFailure` 认的就是它）', async () => {
        const fault = createFaultFetch(sseFetch(), [{ name: 's', action: { kind: 'epipe' } }]);
        await expect(fault.fetch('https://gw.test/v1/chat/completions')).rejects.toMatchObject({ code: 'EPIPE' });
    });

    it('status / empty：不退到上游', async () => {
        const status = createFaultFetch(sseFetch(), [{ name: 's', action: { kind: 'status', status: 429 } }]);
        const res = await status.fetch('https://gw.test/v1/chat/completions');
        expect(res.status).toBe(429);
        expect(await res.text()).toContain('chaos_injected');

        const empty = createFaultFetch(sseFetch(), [{ name: 'e', action: { kind: 'empty' } }]);
        const blank = await empty.fetch('https://gw.test/v1/chat/completions');
        expect(blank.status).toBe(200);
        expect(await blank.text()).toBe('');
    });

    it('mid-stream-reset：前 N 帧照常，第 N+1 帧抛错', async () => {
        const fault = createFaultFetch(sseFetch(), [{ name: 's', action: { kind: 'mid-stream-reset', afterFrames: 1 } }]);
        const res = await fault.fetch('https://gw.test/v1/chat/completions');
        await expect(drain(res)).rejects.toThrow(/ECONNRESET/);
    });

    it('slow-chunks：帧之间真的慢（3 帧 × 60ms）', async () => {
        const fault = createFaultFetch(sseFetch(), [{ name: 's', action: { kind: 'slow-chunks', betweenMs: 60 } }]);
        const started = Date.now();
        const res = await fault.fetch('https://gw.test/v1/chat/completions');
        expect(await drain(res)).toContain('[DONE]');
        expect(Date.now() - started).toBeGreaterThanOrEqual(120);
    });

    it('没命中就原样转发（连 Response 都不重建）', async () => {
        const fault = createFaultFetch(sseFetch(), []);
        const res = await fault.fetch('https://gw.test/v1/chat/completions');
        expect(await drain(res)).toContain('data: one');
    });
});
