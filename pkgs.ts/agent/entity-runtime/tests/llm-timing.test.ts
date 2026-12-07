// llm-timing.test.ts —— 四个时刻要真的量对：头延迟 / 首块 / 末块 / 字节数，以及失败路径。
//
// 为什么钉：这几个数是「首包 96s」那类问题的**唯一事实来源**。量错了比不量更糟 ——
// 你会照着错的数去调斩杀线。

import { describe, expect, it } from 'vitest';

import { wrapFetchWithTiming, type LlmTiming } from '../src/llm-timing';

/** 假 fetch：`headersDelayMs` 之后给头，然后按 `chunks` 逐块吐 */
function fakeFetch(options: {
    headersDelayMs?: number;
    chunks?: string[];
    fail?: NodeJS.ErrnoException;
    /** 上游直接回一个错误状态（带一小段错误体，与真实的 400 一致） */
    status?: number;
}): typeof globalThis.fetch {
    return (async () => {
        if (options.fail !== undefined) throw options.fail;
        if (options.headersDelayMs !== undefined) await new Promise((done) => setTimeout(done, options.headersDelayMs));
        const encoder = new TextEncoder();
        const chunks = options.chunks ?? ['a', 'bb', 'ccc'];
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
                controller.close();
            },
        });
        return new Response(body, {
            status: options.status ?? 200,
            headers: { 'content-type': 'text/event-stream' },
        });
    }) as unknown as typeof globalThis.fetch;
}

/** 把响应体读完（真实消费方就是 ai-sdk 在干这件事） */
async function drain(res: Response): Promise<void> {
    const reader = res.body!.getReader();
    for (;;) {
        const { done } = await reader.read();
        if (done) return;
    }
}

describe('四个时刻', () => {
    it('头延迟 / 首块 / 末块 / 字节数都量得到，且是同一个流（不缓存、不拖慢）', async () => {
        const seen: LlmTiming[] = [];
        const wrapped = wrapFetchWithTiming(fakeFetch({ headersDelayMs: 60 }), (timing) => seen.push(timing));

        const res = await wrapped('https://gw.example.com/v1/chat/completions?key=secret');
        await drain(res);

        expect(seen).toHaveLength(1);
        const timing = seen[0]!;
        expect(timing.headersMs).toBeGreaterThanOrEqual(50);
        expect(timing.firstChunkMs).toBeDefined();
        // 首块不早于头（同一次先把头给我们）
        expect(timing.firstChunkMs!).toBeGreaterThanOrEqual(timing.headersMs - 5);
        expect(timing.totalMs).toBeGreaterThanOrEqual(timing.firstChunkMs!);
        expect(timing.bytes).toBe('abbccc'.length);
        expect(timing.outcome).toBe('ok');
        expect(timing.status).toBe(200);
        // query 里的 key 不进日志
        expect(timing.url).toBe('gw.example.com/v1/chat/completions');
    });

    it('请求根本没发出去（EPIPE）：也留一条，带上 code —— 这才是「修完能否证明」的依据', async () => {
        const seen: LlmTiming[] = [];
        const fail = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        const wrapped = wrapFetchWithTiming(fakeFetch({ fail }), (timing) => seen.push(timing));

        await expect(wrapped('https://gw.example.com/v1/chat/completions')).rejects.toThrow('write EPIPE');
        expect(seen).toHaveLength(1);
        expect(seen[0]!.outcome).toBe('error');
        expect(seen[0]!.code).toBe('EPIPE');
        expect(seen[0]!.firstChunkMs).toBeUndefined();
        expect(seen[0]!.bytes).toBe(0);
    });

    it('sink 自己抛错不能把请求带崩（观测是旁路）', async () => {
        const wrapped = wrapFetchWithTiming(fakeFetch({}), () => {
            throw new Error('日志后端挂了');
        });
        const res = await wrapped('https://gw.example.com/v1/chat/completions');
        await expect(drain(res)).resolves.toBeUndefined();
    });

    it('上游 4xx ⇒ 记 outcome=error 而不是 ok（否则失败率统计漏掉它们）', async () => {
        // 2026-12-06 实测：一天 7 次 400 “request body did not arrive in time” 全被记成 ok ——
        // 因为旧实现只看「流读完没有」。观测本身不准，后面所有「卡不卡」的结论就都不作数。
        const seen: LlmTiming[] = [];
        const wrapped = wrapFetchWithTiming(
            fakeFetch({ status: 400, chunks: ['{"error":{"message":"did not arrive in time"}}'] }),
            (timing) => seen.push(timing),
        );
        const res = await wrapped('https://gw.example.com/v1/chat/completions');
        await drain(res);
        expect(seen[0]!.status).toBe(400);
        expect(seen[0]!.outcome).toBe('error');
        expect(seen[0]!.code).toBe('HTTP_400');
        // 错误体要留住（回放「上游到底说了什么」只能靠它）
        expect(seen[0]!.head).toContain('did not arrive in time');
    });

    it('5xx 同样是 error；200 不受影响', async () => {
        for (const status of [500, 503]) {
            const seen: LlmTiming[] = [];
            const wrapped = wrapFetchWithTiming(fakeFetch({ status, chunks: ['boom'] }), (t) => seen.push(t));
            await drain(await wrapped('https://gw.example.com/v1/chat/completions'));
            expect(seen[0]!.outcome, `status ${String(status)} 必须记 error`).toBe('error');
        }
        const ok: LlmTiming[] = [];
        await drain(await wrapFetchWithTiming(fakeFetch({}), (t) => ok.push(t))('https://gw.example.com/v1/chat/completions'));
        expect(ok[0]!.outcome).toBe('ok');
        expect(ok[0]!.code).toBeUndefined();
    });
});
