// service.test.ts —— createAgentService：runtime + handler 统一装配入口（批 18 / u57）。

import { describe, expect, it } from 'vitest';

import { createAgentService } from '../src/service';

const AGENT = {
    id: 'default',
    run: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
};

describe('createAgentService', () => {
    it('返回 { runtime, handler }：handler 走 basePath 的 snapshot 路由', async () => {
        const { runtime, handler } = createAgentService({ agents: { default: AGENT } });
        expect(runtime.store).toBeDefined();

        const res = await handler(
            new Request('http://localhost/api/agent/snapshot?threadId=t1', { method: 'GET' }),
        );
        expect(res.status).toBe(200);
        const snapshot = (await res.json()) as { threadId: string; items: unknown[] };
        expect(snapshot.threadId).toBe('t1');
        expect(snapshot.items).toEqual([]);
    });

    it('basePath 可配；不在前缀下 → 404', async () => {
        const { handler } = createAgentService({ agents: { default: AGENT }, basePath: '/api/chat' });
        const ok = await handler(new Request('http://localhost/api/chat/snapshot?threadId=t1'));
        expect(ok.status).toBe(200);
        const miss = await handler(new Request('http://localhost/api/agent/snapshot?threadId=t1'));
        expect(miss.status).toBe(404);
    });
});
