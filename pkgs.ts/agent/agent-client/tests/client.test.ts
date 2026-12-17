// client.test.ts —— agent-client：AgentClient 契约的两个实现（内存 mock / HTTP+NDJSON）。

import { describe, expect, it } from 'vitest';

import { encodeNdjson, type AgentEvent, type AgentSnapshot } from '@diy-agent/agent-protocol';
import { createHttpClient, createMockClient } from '@diy-agent/agent-client';

describe('createMockClient', () => {
    it('post user.message → 同一条事件形状（item/user, run.started, text.delta, item/bot, run.finished）', async () => {
        const client = createMockClient({ reply: (text) => `回：${text}` });
        const events: AgentEvent[] = [];
        await client.post({ threadId: 'demo', command: { type: 'user.message', text: '你好' } }, (event) => events.push(event));

        expect(events.map((event) => event.type)).toEqual([
            'item',
            'run.started',
            'text.delta',
            'item',
            'run.finished',
        ]);
        const delta = events.find((event) => event.type === 'text.delta');
        expect(delta?.type === 'text.delta' && delta.delta).toBe('回：你好');

        const snapshot = await client.snapshot('demo');
        expect(snapshot.items.map((item) => item.text)).toEqual(['你好', '回：你好']);
        expect(snapshot.running).toBe(false);
    });

    it('state.patch → state 事件；run.cancel → notice', async () => {
        const client = createMockClient();
        const events: AgentEvent[] = [];
        await client.post({ threadId: 'demo', command: { type: 'state.patch', patch: { city: 'NYC' } } }, (event) => events.push(event));
        expect(events).toEqual([{ type: 'state', state: { city: 'NYC' } }]);

        const cancelEvents: AgentEvent[] = [];
        await client.post({ threadId: 'demo', command: { type: 'run.cancel' } }, (event) => cancelEvents.push(event));
        expect(cancelEvents[0]!.type).toBe('notice');
    });
});

describe('createHttpClient（HTTP + NDJSON 缺省）', () => {
    function ndjsonResponse(events: AgentEvent[], chunkSize?: number): Response {
        const payload = new TextEncoder().encode(events.map(encodeNdjson).join(''));
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                if (chunkSize === undefined) {
                    controller.enqueue(payload);
                } else {
                    for (let i = 0; i < payload.length; i += chunkSize) controller.enqueue(payload.slice(i, i + chunkSize));
                }
                controller.close();
            },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }

    it('post 发 POST {baseUrl}/command，并把分块的 NDJSON 行拼回事件', async () => {
        const events: AgentEvent[] = [
            { type: 'run.started', runId: 'r1', at: 1 },
            { type: 'text.delta', runId: 'r1', delta: '你好世界' },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ];
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
            calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
            return ndjsonResponse(events, 7); // 故意把行切碎（跨 chunk）
        }) as typeof globalThis.fetch;

        const client = createHttpClient({ baseUrl: 'http://localhost:1234/api/agent/', fetch: fakeFetch });
        const received: AgentEvent[] = [];
        await client.post(
            { threadId: 't1', agentId: 'demo', command: { type: 'user.message', text: '在吗' } },
            (event) => received.push(event),
        );

        expect(received).toEqual(events);
        expect(calls[0]!.url).toBe('http://localhost:1234/api/agent/command');
        expect(calls[0]!.init?.method).toBe('POST');
        const body = JSON.parse(String(calls[0]!.init?.body)) as { threadId: string; agentId: string; command: unknown };
        expect(body).toEqual({ threadId: 't1', agentId: 'demo', command: { type: 'user.message', text: '在吗' } });
    });

    it('snapshot 走 GET {baseUrl}/snapshot?threadId=…；非 200 抛错', async () => {
        const snap: AgentSnapshot = { threadId: 't1', seq: 1, items: [], running: false };
        const fakeFetch = (async (url: string | URL | Request) => {
            expect(String(url)).toBe('http://localhost/api/agent/snapshot?threadId=t1');
            return new Response(JSON.stringify(snap), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof globalThis.fetch;
        const client = createHttpClient({ baseUrl: 'http://localhost/api/agent', fetch: fakeFetch });
        expect(await client.snapshot('t1')).toEqual(snap);

        const failing = createHttpClient({
            baseUrl: 'http://localhost/api/agent',
            fetch: (async () => new Response('boom', { status: 500 })) as typeof globalThis.fetch,
        });
        await expect(failing.snapshot('t1')).rejects.toThrow(/HTTP 500/);
        await expect(
            failing.post({ threadId: 't1', command: { type: 'user.message', text: 'x' } }, () => {}),
        ).rejects.toThrow(/HTTP 500/);
    });

    it('cancel 发 run.cancel 命令', async () => {
        const bodies: unknown[] = [];
        const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
            bodies.push(JSON.parse(String(init?.body)));
            return ndjsonResponse([{ type: 'notice', kind: 'cancelled', text: '已取消' }]);
        }) as typeof globalThis.fetch;
        const client = createHttpClient({ baseUrl: 'http://localhost/api/agent', fetch: fakeFetch });
        await client.cancel?.('t1');
        expect(bodies[0]).toEqual({ threadId: 't1', command: { type: 'run.cancel' } });
    });
});
