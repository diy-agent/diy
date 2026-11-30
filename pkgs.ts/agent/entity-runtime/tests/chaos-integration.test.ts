// chaos-integration.test.ts —— 用**同一份故障场景**驱动真实链路（session → agent → provider → fetch）。
//
// 这是「手工实验与自动测试同构」的验收点：
//   · 场景来自 `@diy-agent/test-llm` 的契约（与 dev 仓代理共用一份）；
//   · 执行器换成进程内的 `createFaultFetch`，不占端口、不依赖 dev 仓；
//   · 断言的是**产品自己的行为**（重试几次、落成什么结局），不是故障本身。
//
// 两条真回归：
//   ① 请求没送达（EPIPE）⇒ 传输重试把这一轮救回来；
//   ② 首包静默（headers-delay > firstMs）⇒ 首包停摆重试救回来。

import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createFaultFetch, type Scenario } from '@diy-agent/test-llm';
import { describe, expect, it } from 'vitest';

import type { RunOptions } from '../src/agent';
import { runAgent } from '../src/agent';
import { BotSession, type SessionDeps, type SessionEvent, type Turn } from '../src/session';
import type { Bot, Item } from '../src/types';

const BOT: Bot = { id: 'bot:a', name: 'diy', color: '#111', persona: '', homeRoomId: 'room:1', modelKey: 'm-1' };

/** 假上游：OpenAI 兼容的最小 SSE（两段文本 + [DONE]），让 ai-sdk 能正常走完一步 */
function sseUpstream(): typeof globalThis.fetch {
    return (async () => {
        const encoder = new TextEncoder();
        const chunk = (delta: object): string =>
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
        const frames = [
            chunk({ role: 'assistant', content: '' }),
            chunk({ content: '好' }),
            chunk({ content: '的' }),
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
            'data: [DONE]\n\n',
        ];
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const frame of frames) controller.enqueue(encoder.encode(frame));
                controller.close();
            },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof globalThis.fetch;
}

interface Harness {
    session: BotSession;
    items: Item[];
    events: SessionEvent[];
    attempts: () => number;
}

/** 用给定场景起一条真实链路（provider 的 fetch 被场景包住） */
function makeSession(scenarios: readonly Scenario[]): Harness {
    const fault = createFaultFetch(sseUpstream(), scenarios);
    const model = createOpenAICompatible({
        name: 't',
        baseURL: 'https://gw.test/v1',
        apiKey: 'test-key',
        fetch: fault.fetch,
    })('m-1');

    const items: Item[] = [];
    const events: SessionEvent[] = [];
    let turn = 0;
    const run = (input: RunOptions): AsyncIterable<unknown> =>
        runAgent({
            ...input,
            model,
            // 把斩杀线压到毫秒级：这条测试要的是「重试发生了」，不是真等 300s
            stallTimeouts: { firstMs: 80, idleMs: 80, toolMs: 0 },
        }) as AsyncIterable<never>;

    const deps: SessionDeps = {
        bot: BOT,
        modelKey: 'm-1',
        windowTokens: 1_000_000,
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        stallRetryBackoffMs: 0,
        run: run as SessionDeps['run'],
    };
    const session = new BotSession(deps);
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
    });
    return { session, items, events, attempts: () => fault.runner.hitCount };
}

function noticeKind(item: Item): string | undefined {
    return (item as { data?: { kind?: string } }).data?.kind;
}

describe('同一份场景驱动真链路', () => {
    it('① 请求没送达（第 1 次）⇒ 传输重试救回来，时间线上有重试事件', async () => {
        const h = makeSession([
            { name: '偶发 EPIPE', action: { kind: 'epipe' }, budget: { maxHits: 1 } },
        ]);
        await h.session.post({ messageId: 'm1', text: '干活' });

        // 注入确实命中了 1 次，且这一轮最终是成功的（不是失败）
        expect(h.attempts()).toBe(1);
        // 重试是过程（trace）：只留档，不再落房间条目
        expect(h.items.some((item) => noticeKind(item) === 'retry')).toBe(false);
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('② 首包静默超过 firstMs ⇒ 首包停摆重试救回来', async () => {
        const h = makeSession([
            // 静默 200ms 才给头，远大于上面压到 80ms 的 firstMs
            { name: '首包长尾', action: { kind: 'headers-delay', ms: 200 }, budget: { maxHits: 1 } },
        ]);
        await h.session.post({ messageId: 'm1', text: '干活' });

        expect(h.attempts()).toBe(1);
        expect(h.items.some((item) => noticeKind(item) === 'stall-retry')).toBe(false);
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('上游一直 429 ⇒ 不重试（不是可自愈的那类），直接落失败并说清楚', async () => {
        const h = makeSession([{ name: '限流', action: { kind: 'status', status: 429 } }]);
        await h.session.post({ messageId: 'm1', text: '干活' });

        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(true);
        expect(h.items.some((item) => item.type === 'error')).toBe(true);
    });
});
