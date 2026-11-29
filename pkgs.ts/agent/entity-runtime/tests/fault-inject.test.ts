// fault-inject.test.ts —— 「主动造极端条件」的开关本身要可靠：认得出、造得对、默认什么都不做。
//
// 为什么要钉：这是排障工具，它悄悄失效最坑 —— 你会以为在复现故障，其实一切正常（或反过来）。
// 所以三条都要锁：解析、三种注入的真实行为、以及 spec 为空时**原样返回**（零开销）。

import { describe, expect, it, vi } from 'vitest';

import { describeFault, parseFaultSpec, wrapFetchWithFaults } from '../src/fault-inject';

/** 一个假 fetch：返回带 3 块的响应体 */
function fakeFetch(): { impl: typeof globalThis.fetch; calls: () => number } {
    let calls = 0;
    const impl = (async () => {
        calls += 1;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const n of [1, 2, 3]) controller.enqueue(new TextEncoder().encode(`chunk-${String(n)}`));
                controller.close();
            },
        });
        return new Response(body, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return { impl, calls: () => calls };
}

describe('解析 DIY2_FAULT', () => {
    it('三种剧本都认，带 s / ms 后缀都收', () => {
        expect(parseFaultSpec('epipe')).toEqual({ kind: 'epipe' });
        expect(parseFaultSpec('headers-delay=120s')).toEqual({ kind: 'headers-delay', ms: 120_000 });
        expect(parseFaultSpec('headers-delay=120000')).toEqual({ kind: 'headers-delay', ms: 120_000 });
        expect(parseFaultSpec('headers-delay=250ms')).toEqual({ kind: 'headers-delay', ms: 250 });
        expect(parseFaultSpec('mid-stream-reset@5')).toEqual({ kind: 'mid-stream-reset', afterChunks: 5 });
    });

    it('空值 / 认不出来的当作没配（不抛）', () => {
        expect(parseFaultSpec(undefined)).toBeUndefined();
        expect(parseFaultSpec('   ')).toBeUndefined();
        expect(parseFaultSpec('随便什么')).toBeUndefined();
        expect(parseFaultSpec('headers-delay')).toBeUndefined();
        expect(parseFaultSpec('mid-stream-reset@0')).toBeUndefined();
    });

    it('人话描述：配了要说得出来配的是什么（生产带着它时要醒目）', () => {
        expect(describeFault(undefined)).toBeUndefined();
        expect(describeFault({ kind: 'epipe' })).toContain('EPIPE');
        expect(describeFault({ kind: 'headers-delay', ms: 120_000 })).toContain('120000ms');
        expect(describeFault({ kind: 'mid-stream-reset', afterChunks: 5 })).toContain('5 块');
    });
});

describe('注入行为', () => {
    it('没配 = 原样返回同一个函数（零开销、零行为差异）', () => {
        const base = fakeFetch().impl;
        expect(wrapFetchWithFaults(base, undefined)).toBe(base);
    });

    it('epipe：请求根本没发出去，抛的错误带 EPIPE code', async () => {
        const { impl, calls } = fakeFetch();
        const wrapped = wrapFetchWithFaults(impl, { kind: 'epipe' });
        await expect(wrapped('https://example.test')).rejects.toMatchObject({ code: 'EPIPE' });
        expect(calls()).toBe(0);
    });

    it('headers-delay：拖够了才把响应交出去（静默被真的拉长）', async () => {
        vi.useFakeTimers();
        try {
            const { impl } = fakeFetch();
            const wrapped = wrapFetchWithFaults(impl, { kind: 'headers-delay', ms: 5_000 });
            const pending = wrapped('https://example.test');
            const settled = vi.fn();
            void pending.then(settled);
            await vi.advanceTimersByTimeAsync(4_999);
            expect(settled).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await expect(pending).resolves.toBeInstanceOf(Response);
        } finally {
            vi.useRealTimers();
        }
    });

    it('mid-stream-reset：前 N 块照常，第 N+1 块抛错（消费者看到的是「流到一半断了」）', async () => {
        const { impl } = fakeFetch();
        const wrapped = wrapFetchWithFaults(impl, { kind: 'mid-stream-reset', afterChunks: 2 });
        const res = await wrapped('https://example.test');
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        expect(decoder.decode((await reader.read()).value)).toBe('chunk-1');
        expect(decoder.decode((await reader.read()).value)).toBe('chunk-2');
        await expect(reader.read()).rejects.toThrow(/ECONNRESET/);
    });
});
