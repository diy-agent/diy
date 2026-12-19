// agent-bridge.ts —— node http ↔ WHATWG Request/Response 桥（挂 agent-runtime 的 handler）。
//
// 抽出来共用（批 18 / u57）：迁移页（migrate-mode.ts）与聊天 `/api/agent`（app.ts）都把一个
// `(req: Request) => Promise<Response>` 的 agent handler 挂到 node http 上。

import type { IncomingMessage, ServerResponse } from 'node:http';

export async function bridgeAgentRequest(
    req: IncomingMessage,
    res: ServerResponse,
    handler: (request: Request) => Promise<Response>,
): Promise<void> {
    const method = req.method ?? 'GET';
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(', '));
    }
    let body: string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
        }
        body = Buffer.concat(chunks).toString('utf8');
    }
    const request = new Request(new URL(req.url ?? '/', 'http://localhost'), {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
    });
    const response = await handler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (response.body === null) {
        res.end();
        return;
    }
    const reader = response.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
    }
    res.end();
}
