// rpc-span.test.ts —— 一次 RPC 调用在 trace 里看得见（u9）。
//
// 为什么在 `wrapHandlers` 那一层打：它是**所有** RPC 方法的唯一入口（`server/app.ts` 只
// `server.use({ handlers: wrapHandlers(handlers) })` 一次）。在这里打一根，
// 「以后新加的方法」也天然被覆盖 —— 而逐个 handler 里写就一定会漏。
//
// 判据：
//   R1 调一次 ⇒ 一根 `diy2.rpc`，带方法名 / 耗时 / 状态
//   R2 **参数不进 span**（那是用户原话与 id：高基数 + 敏感）
//   R3 抛错 ⇒ span 记异常并置 ERROR（看得出是哪一层炸的）
//   R4 同步返回的函数也有 span（不是只有 Promise）
//   R5 父子正确：在 turn 里调 ⇒ 挂在 turn 下面（否则瀑布图全是平级）

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTurnSpan } from '@diy-agent/entity-runtime';
import { wrapHandlers } from '../server/metrics-registry';

const spans = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
    // 与 `apps/diy2/server/index.ts` 同一套装配（没有它 span 跨 await 就断）
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
    await provider.shutdown();
});

beforeEach(() => {
    spans.reset();
});

/** 一条 `diy2.rpc` 的可见属性 */
function rpcSpanOf(name = 'diy2.rpc'): Record<string, unknown> {
    const span = spans.getFinishedSpans().find((item) => item.name === name);
    if (span === undefined) throw new Error(`没有 ${name} span（现有：${spans.getFinishedSpans().map((s) => s.name).join(', ')}）`);
    return span.attributes as Record<string, unknown>;
}

describe('R1/R2 一次调用一根 span，方法名进、参数不进', () => {
    it('rooms.list 有自己的 span，且不带入参', async () => {
        const handlers = wrapHandlers({
            rooms: {
                list: async (req: { input: { secret: string } }) => {
                    // 让 span 有非零耗时（否则 ms 可能是 0，但那不影响判据）
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    return { ok: req.input.secret };
                },
            },
        });
        await handlers.rooms.list({ input: { secret: '用户原话-不该进span' } });

        const attrs = rpcSpanOf();
        expect(attrs['diy2.rpc.method']).toBe('rooms.list');
        expect(attrs['diy2.rpc.status']).toBe('ok');
        expect(Number(attrs['diy2.rpc.ms'])).toBeGreaterThanOrEqual(1);
        // 入参不进 span
        expect(JSON.stringify(attrs)).not.toContain('用户原话');
    });
});

describe('R3 抛错 ⇒ 记异常并置 ERROR', () => {
    it('失败的方法看得出是哪一层炸的', async () => {
        const handlers = wrapHandlers({
            bots: {
                update: async (_req: { input: Record<string, unknown> }): Promise<never> => {
                    throw new Error('boom');
                },
            },
        });
        await expect(handlers.bots.update({ input: {} })).rejects.toThrow('boom');

        const span = spans.getFinishedSpans().find((item) => item.name === 'diy2.rpc');
        expect(span).toBeDefined();
        expect(span!.attributes['diy2.rpc.status']).toBe('error');
        // 状态是 ERROR（code 2），且异常进 events
        expect(span!.status.code).toBe(2);
        expect(span!.events.some((event) => event.name === 'exception')).toBe(true);
    });
});

describe('R4 同步返回的函数也有 span', () => {
    it('不返回 Promise 也照样记（别只覆盖一半）', () => {
        const handlers = wrapHandlers({ util: { ping: (_req: { input: Record<string, unknown> }) => 'pong' } });
        expect(handlers.util.ping({ input: {} })).toBe('pong');
        expect(rpcSpanOf()['diy2.rpc.method']).toBe('util.ping');
    });
});

describe('R5 父子：在 turn 里调 ⇒ 挂在 turn 下', () => {
    it('不是所有 rpc 都平级挂在根上', async () => {
        const handlers = wrapHandlers({ rooms: { list: async (_req: { input: Record<string, unknown> }) => [] } });
        // `withTurnSpan` = startTurnSpan + context.with + end（公开出口给的组合版）
        await withTurnSpan({ turnId: 'turn-rpc', botId: 'bot-1' }, async () => {
            await handlers.rooms.list({ input: {} });
        });

        const all = spans.getFinishedSpans();
        const rpc = all.find((item) => item.name === 'diy2.rpc');
        const turnSpan = all.find((item) => item.name === 'diy2.turn');
        expect(rpc).toBeDefined();
        expect(turnSpan).toBeDefined();
        // parentSpanId 指向 turn —— 否则瀑布图里 rpc 会浮在最外层
        expect(rpc!.parentSpanContext?.spanId).toBe(turnSpan!.spanContext().spanId);
    });
});
