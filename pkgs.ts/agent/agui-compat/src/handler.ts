// handler.ts —— AG-UI HTTP+SSE 标准 binding 的 diy 出口（探针）。
//
// 路由（缺省 `/agui`）：
//   POST {basePath}  body = RunAgentInput（AG-UI 1.0）→ 响应 text/event-stream（一帧一个 AG-UI 事件 JSON）
//
// 与 agent-runtime 的 handler（HTTP + NDJSON）**并存**：现 UI 照旧走原出口，这里只是多开一条 AG-UI 出口。
// 规范要点（spec/1.0 basic/transports/http-sse）：
//   · LF 帧：`data: <json>\n\n`；一帧恰好一个事件对象；
//   · 坏输入在 RUN_STARTED 之前用 HTTP 错误状态拒掉（不开流）；
//   · 开了流之后的失败走流内 `RUN_ERROR`；
//   · 收到终态事件（RUN_FINISHED / RUN_ERROR）或流结束 → 关流；客户端断开 → 退订 → abort run。
//
// 「RunAgentInput → 事件流」的语义在 `./run` 里（与 WS 绑定共用），这里只管 SSE 外壳。

import type { AgentRequestContext, AgentRuntime } from '@diy-agent/agent-runtime';

import { parseRunAgentInput } from './command';
import { runAgui } from './run';

import type { AguiEvent } from './agui-types';

export interface AguiHandlerOptions {
    runtime: AgentRuntime;
    /** 路由前缀；缺省 `/agui` */
    basePath?: string;
    /** 时间戳来源（测试可注入；缺省 Date.now） */
    now?: () => number;
}

function json(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    });
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 一条 AG-UI 事件 → 一帧 SSE（LF；`data:` 一行一个事件 JSON） */
export function encodeAguiSse(event: AguiEvent): string {
    return `data: ${JSON.stringify(event)}\n\n`;
}

export function createAguiHandler(options: AguiHandlerOptions): (req: Request) => Promise<Response> {
    const { runtime } = options;
    const base = (options.basePath ?? '/agui').replace(/\/+$/, '');
    const now = options.now ?? (() => Date.now());

    return async (req: Request): Promise<Response> => {
        const url = new URL(req.url);
        if (url.pathname !== base) return new Response('not found', { status: 404 });
        if (req.method !== 'POST') return json({ error: '只支持 POST（AG-UI HTTP+SSE binding）' }, 405);

        let context: AgentRequestContext | undefined;
        if (runtime.auth !== undefined) {
            try {
                context = (await runtime.auth(req)) ?? undefined;
            } catch (error) {
                return json({ error: messageOf(error) }, 401);
            }
        }

        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return json({ error: 'body 不是合法 JSON' }, 400);
        }
        const parsed = parseRunAgentInput(body);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const input = parsed.input;

        const encoder = new TextEncoder();
        const abort = new AbortController();
        const onReqAbort = (): void => abort.abort();
        req.signal.addEventListener('abort', onReqAbort, { once: true });
        if (req.signal.aborted) abort.abort();

        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                let closed = false;
                const write = (event: AguiEvent): void => {
                    if (closed) return;
                    controller.enqueue(encoder.encode(encodeAguiSse(event)));
                };
                const close = (): void => {
                    if (closed) return;
                    closed = true;
                    try {
                        controller.close();
                    } catch {
                        // 已被消费者取消（client 断开）→ 关流会抛，忽略
                    }
                };

                void (async () => {
                    try {
                        for await (const event of runAgui({
                            runtime,
                            input,
                            ...(context === undefined ? {} : { context }),
                            now,
                            signal: abort.signal,
                        })) {
                            write(event);
                        }
                    } catch (error) {
                        // 不该发生（runAgui 自己把失败翻成 RUN_ERROR）：兜底成流内 RUN_ERROR
                        if (!abort.signal.aborted) {
                            write({
                                type: 'RUN_ERROR',
                                message: messageOf(error),
                                timestamp: now(),
                                metadata: { diy: { runId: input.runId } },
                            });
                        }
                    } finally {
                        req.signal.removeEventListener('abort', onReqAbort);
                        close();
                    }
                })();
            },
            cancel() {
                abort.abort();
            },
        });

        return new Response(stream, {
            status: 200,
            headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
            },
        });
    };
}
