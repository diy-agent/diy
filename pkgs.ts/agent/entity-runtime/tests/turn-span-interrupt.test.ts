// turn-span-interrupt.test.ts —— 进程退出时把还没结束的 turn span 收掉（u81）。
//
// 为什么要有这条（2026-12-12 真机）：`diy2.turn` 只在 `span.end()` 时才交给出口，
// 被重启（SIGTERM）砍断的轮永远不 end ⇒ **整条 turn 行不落盘**，而它的子 span 都在
// （每 5s 一批）。盘上的形状是「turn-mxj768hx：42 条 llm / 41 条 step / 0 条 turn」，
// 执行视图按轮找 turn span 就找不到它（`turnSpanFound` = false）。
//
// 判据：
//   T1 收尾后**这条 turn 出来了**，且带 `diy2.turn.interrupted` / `diy2.turn.partial`
//   T2 已经正常结束的轮不算「救回来」（返回 0，且不会被写第二遍）
//   T3 同一条 turn 收两次只落一条（`end()` 幂等，计数也诚实）

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { endOpenTurnSpans, startTurnSpan } from '@diy-agent/agent';

const spans = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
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

describe('endOpenTurnSpans', () => {
    it('T1 被砍断的轮：收尾后 turn 落盘，并标明「不是正常结束」（partial + interrupted）', async () => {
        const span = startTurnSpan({ turnId: 'turn-cut-1', botId: 'bot-1', chatId: 'chat-1' });
        // 故意不 end：模拟 SIGTERM 打断一轮
        expect(span.isRecording()).toBe(true);

        expect(endOpenTurnSpans('shutdown')).toBe(1);

        const exported = spans.getFinishedSpans();
        expect(exported.map((item) => item.name)).toEqual(['diy2.turn']);
        const turn = exported[0]!;
        expect(turn.ended).toBe(true);
        expect(turn.attributes['diy2.turn.id']).toBe('turn-cut-1');
        expect(turn.attributes['diy2.room.id']).toBe('chat-1');
        // 读的人要能分辨「跑完了」与「被砍了」—— 否则会把半条当成全条
        expect(turn.attributes['diy2.turn.interrupted']).toBe('shutdown');
        expect(turn.attributes['diy2.turn.partial']).toBe(true);
    });

    it('T2 已正常结束的轮不算救回来的（返回 0，且不会重复落盘）', async () => {
        const span = startTurnSpan({ turnId: 'turn-done-1', botId: 'bot-1' });
        span.end();
        expect(spans.getFinishedSpans()).toHaveLength(1);

        expect(endOpenTurnSpans('shutdown')).toBe(0);
        expect(spans.getFinishedSpans()).toHaveLength(1);
        expect(spans.getFinishedSpans()[0]!.attributes['diy2.turn.interrupted']).toBeUndefined();
    });

    it('T3 收两次：只落一条、第二次返回 0', async () => {
        startTurnSpan({ turnId: 'turn-cut-2', botId: 'bot-1' });
        expect(endOpenTurnSpans('shutdown')).toBe(1);
        expect(endOpenTurnSpans('shutdown')).toBe(0);
        expect(spans.getFinishedSpans()).toHaveLength(1);
    });

    it('T4 只收 turn：子 span 自己管自己的 end（收尾不替别人做决定）', async () => {
        const turn = startTurnSpan({ turnId: 'turn-cut-3', botId: 'bot-1' });
        const child = trace.getTracer('test').startSpan('diy2.step', { attributes: { 'diy2.step.number': 0 } });
        void child;
        // 子 span 不结束，也不该被「收 turn」顺手结束
        expect(endOpenTurnSpans('shutdown')).toBe(1);
        expect(spans.getFinishedSpans().map((item) => item.name)).toEqual(['diy2.turn']);
        expect(turn.isRecording()).toBe(false);
    });
});
