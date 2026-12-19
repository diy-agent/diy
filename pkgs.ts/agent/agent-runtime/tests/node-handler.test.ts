// node-handler.test.ts —— createNodeHandler：node:http ↔ WHATWG 适配（批 21 / u71）。
//
// 钉的判据（RFC §6 Node handler adapter）：
//  ① 请求：method / header / body（跨多 chunk 的大 body）正确过桥；GET snapshot、POST command NDJSON 全通；
//  ② 响应：流式写回 + 背压（客户端暂停读取时生产端被 drain 卡住，不无限堆内存；恢复后数据完整）；
//  ③ 断连：client 断开 → abort Request.signal + cancel reader → handler 退订 → runtime abort run；
//  ④ 出错：handler 抛错 → 500 文本；handler 返回空 body（404）→ 正常收尾。

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';

import { describe, expect, it } from 'vitest';

import { decodeNdjson, type AgentEvent } from '@diy-agent/agent-protocol';
import {
    createAgentRuntime,
    createAgentRuntimeHandler,
    createNodeHandler,
    type AgentAdapter,
    type AgentHttpHandler,
} from '@diy-agent/agent-runtime';

/** 起一个真的 node http server（port 0），把 node handler 挂上去 */
async function serve(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
        void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('拿不到端口');
    return {
        port: address.port,
        close: () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
            }),
    };
}

/** 延迟回复的 adapter；记录 abort 快照（runtime 取消时会 abort input.signal / 调 unsubscribe） */
function slowAdapter(reply: string, delayMs = 20): AgentAdapter & { aborted: boolean[]; unsubscribed: boolean[] } {
    const aborted: boolean[] = [];
    const unsubscribed: boolean[] = [];
    return {
        id: 'demo',
        author: { id: 'demo', name: '演示助手', role: 'bot' },
        aborted,
        unsubscribed,
        run(input) {
            return {
                subscribe(observer) {
                    const index = aborted.length;
                    aborted.push(false);
                    unsubscribed.push(false);
                    input.signal.addEventListener('abort', () => {
                        aborted[index] = true;
                        clearTimeout(timer);
                        observer.complete?.();
                    });
                    const timer = setTimeout(() => {
                        if (input.signal.aborted) {
                            observer.complete?.();
                            return;
                        }
                        observer.next?.({ type: 'text.delta', runId: input.runId, delta: reply });
                        observer.complete?.();
                    }, delayMs);
                    return {
                        unsubscribe() {
                            unsubscribed[index] = true;
                            clearTimeout(timer);
                        },
                    };
                },
            };
        },
    };
}

function textOf(events: string): AgentEvent[] {
    return events
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => decodeNdjson(line) as AgentEvent);
}

/** 轮询等条件成立（带超时） */
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe('createNodeHandler', () => {
    it('GET snapshot → 200 JSON；POST command → NDJSON 事件流（含大 body 跨 chunk）', async () => {
        const adapter = slowAdapter('收到');
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAgentRuntimeHandler({ runtime });
        const nodeHandler = createNodeHandler(handler);
        const { port, close } = await serve(nodeHandler);
        try {
            const snap = await fetch(`http://127.0.0.1:${String(port)}/api/agent/snapshot?threadId=t1`);
            expect(snap.status).toBe(200);
            const body = (await snap.json()) as { threadId: string; items: unknown[] };
            expect(body.threadId).toBe('t1');
            expect(body.items).toEqual([]);

            // 大 body（> 64KB）确保 node 分多个 chunk 送来，适配器要拼完整
            const bigText = '长'.repeat(70_000);
            const res = await fetch(`http://127.0.0.1:${String(port)}/api/agent/command`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 't1', command: { type: 'user.message', text: bigText } }),
            });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toContain('application/x-ndjson');
            const events = textOf(await res.text());
            expect(events.map((event) => event.type)).toContain('run.finished');
            const snapshot = await runtime.snapshot('t1');
            expect(snapshot.items[0]!.text).toBe(bigText);
            expect(snapshot.items[1]!.text).toBe('收到');
        } finally {
            await close();
        }
    });

    it('client 断开 → Request.signal abort → handler 退订 → runtime abort run', async () => {
        const adapter = slowAdapter('永远等不到', 10_000);
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const handler = createAgentRuntimeHandler({ runtime });
        const nodeHandler = createNodeHandler(handler);
        const { port, close } = await serve(nodeHandler);
        try {
            const ac = new AbortController();
            const res = await fetch(`http://127.0.0.1:${String(port)}/api/agent/command`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 't1', command: { type: 'user.message', text: '你好' } }),
                signal: ac.signal,
            });
            // 读第一块（确保流已开始）再断连
            const reader = res.body!.getReader();
            await reader.read();
            ac.abort();
            await reader.cancel().catch(() => {});

            await waitFor(() => adapter.aborted[0] === true && adapter.unsubscribed[0] === true);
            expect(adapter.aborted[0]).toBe(true);
            expect(adapter.unsubscribed[0]).toBe(true);
            let running = true;
            for (let i = 0; i < 100 && running; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                running = (await runtime.snapshot('t1')).running;
            }
            expect(running).toBe(false);
        } finally {
            await close();
        }
    });

    it('背压：客户端暂停读取时生产端被 drain 卡住；恢复后数据完整', async () => {
        const TOTAL = 300;
        const CHUNK = Buffer.alloc(4096, 'x');
        let produced = 0;
        const handler: AgentHttpHandler = async () => {
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (produced >= TOTAL) {
                        controller.close();
                        return;
                    }
                    produced += 1;
                    controller.enqueue(CHUNK);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
            });
        };
        const nodeHandler = createNodeHandler(handler);
        const { port, close } = await serve(nodeHandler);
        try {
            const result = await new Promise<{ bytes: number; producedWhilePaused: number }>((resolve, reject) => {
                const req = httpRequest({ host: '127.0.0.1', port, path: '/stream', method: 'GET' }, (res) => {
                    res.pause();
                    let bytes = 0;
                    setTimeout(() => {
                        const producedWhilePaused = produced;
                        res.on('data', (chunk: Buffer) => {
                            bytes += chunk.length;
                        });
                        res.on('end', () => {
                            resolve({ bytes, producedWhilePaused });
                        });
                        res.on('error', reject);
                        res.resume();
                    }, 120);
                });
                req.on('error', reject);
                req.end();
            });
            // 暂停期间生产端被卡在 drain 上（远没生产完）
            expect(result.producedWhilePaused).toBeLessThan(TOTAL);
            // 恢复后全部到达
            expect(result.bytes).toBe(TOTAL * CHUNK.length);
        } finally {
            await close();
        }
    });

    it('handler 抛错 → 500 文本；handler 返回 404 空 body → 正常收尾', async () => {
        const nodeHandler = createNodeHandler(async (req) => {
            if (new URL(req.url).pathname === '/boom') throw new Error('炸了');
            return new Response('not found', { status: 404 });
        });
        const { port, close } = await serve(nodeHandler);
        try {
            const boom = await fetch(`http://127.0.0.1:${String(port)}/boom`);
            expect(boom.status).toBe(500);
            expect(await boom.text()).toBe('炸了');

            const miss = await fetch(`http://127.0.0.1:${String(port)}/nope`);
            expect(miss.status).toBe(404);
            expect(await miss.text()).toBe('not found');
        } finally {
            await close();
        }
    });
});
