// handler.ts —— 框架无关的 WHATWG handler（挂到任意 HTTP 框架）。
//
// 路由（basePath 缺省 `/api/agent`）：
//   GET  {basePath}/snapshot?threadId=…   → JSON（AgentSnapshot）
//   POST {basePath}/command               → body = AgentCommandRequest；响应 = NDJSON 流（一行一个 AgentEvent）
//
// 用法：Next route `export { handler as GET, handler as POST }`；Express/Hono/Node http
// 各自一行把 `req` 包成 WHATWG `Request`（或直接用 Node 18+ 的 fetch Request 适配）。
// 传输缺省是 HTTP + NDJSON（AG-UI 风）；diy2 继续用 diy-rpc 时由 `agent-client` 的 rpc 实现
// 走 runtime.command（同一套事件，不经过这个 handler）。

import { encodeNdjson, type AgentCommandRequest, type AgentEvent } from '@diy-agent/agent-protocol';

import type { AgentRequestContext, AgentRuntime } from './types';

export interface AgentRuntimeHandlerOptions {
    runtime: AgentRuntime;
    /** 路由前缀；缺省 `/api/agent` */
    basePath?: string;
}

function json(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    });
}

export function createAgentRuntimeHandler(
    options: AgentRuntimeHandlerOptions,
): (req: Request) => Promise<Response> {
    const { runtime } = options;
    const base = (options.basePath ?? '/api/agent').replace(/\/+$/, '');

    return async (req: Request): Promise<Response> => {
        const url = new URL(req.url);
        if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
            return new Response('not found', { status: 404 });
        }
        let context: AgentRequestContext | undefined;
        if (runtime.auth !== undefined) {
            try {
                // auth 可以只验（void）也可以产出请求上下文（RFC §5）
                context = (await runtime.auth(req)) ?? undefined;
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : String(error) }, 401);
            }
        }

        if (req.method === 'GET' && url.pathname === `${base}/snapshot`) {
            const threadId = url.searchParams.get('threadId');
            if (threadId === null || threadId === '') return json({ error: '缺 threadId' }, 400);
            return json(await runtime.snapshot(threadId, context), 200);
        }

        if (req.method === 'POST' && url.pathname === `${base}/command`) {
            let body: AgentCommandRequest;
            try {
                body = (await req.json()) as AgentCommandRequest;
            } catch {
                return json({ error: 'body 不是合法 JSON' }, 400);
            }
            if (
                body === null ||
                typeof body !== 'object' ||
                typeof body.threadId !== 'string' ||
                body.threadId === '' ||
                body.command === null ||
                typeof body.command !== 'object' ||
                typeof body.command.type !== 'string'
            ) {
                return json({ error: '缺 threadId / command' }, 400);
            }
            const encoder = new TextEncoder();
            let subscription: { unsubscribe(): void } | undefined;
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    subscription = runtime
                        .command({
                            threadId: body.threadId,
                            ...(body.agentId === undefined ? {} : { agentId: body.agentId }),
                            command: body.command,
                            ...(context === undefined ? {} : { context }),
                        })
                        .subscribe({
                            next: (event) => controller.enqueue(encoder.encode(encodeNdjson(event))),
                            error: (error) => {
                                const event: AgentEvent = {
                                    type: 'run.failed',
                                    runId: '',
                                    message: error instanceof Error ? error.message : String(error),
                                };
                                controller.enqueue(encoder.encode(encodeNdjson(event)));
                                controller.close();
                            },
                            complete: () => controller.close(),
                        });
                    req.signal.addEventListener('abort', () => subscription?.unsubscribe());
                },
                // 消费者 cancel（client 断开 → reader.cancel）同样要退订 → abort run
                cancel() {
                    subscription?.unsubscribe();
                },
            });
            return new Response(stream, {
                status: 200,
                headers: {
                    'content-type': 'application/x-ndjson; charset=utf-8',
                    'cache-control': 'no-cache',
                },
            });
        }

        return new Response('not found', { status: 404 });
    };
}
