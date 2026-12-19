// node-handler.ts —— node:http ↔ WHATWG Request/Response 适配器（批 21 / u71）。
//
// 宿主（agent-demo / diy2 等 Node 服务）用 node:http 的 createServer 时，把 WHATWG handler
// （createAgentService(...).handler / createAgentRuntimeHandler(...)）一行挂进来：
//
//   const nodeHandler = createNodeHandler(handler);
//   createServer((req, res) => { ...; void nodeHandler(req, res); });
//
// 语义（RFC §6「Node handler adapter 独立」）：
//  · 请求：方法 / 头 / body（非 GET/HEAD，读完整成 utf8 文本）→ WHATWG Request；
//  · 响应：按 response.body 流式写回；res.write 返回 false 时等 drain（**背压**），不无限堆内存；
//  · 断连：client 断开（res close / 写失败）→ abort Request.signal + cancel body reader
//    → handler 的订阅 unsubscribe → runtime abort run（不再往已断的 socket 写）。
//
// 只做传输适配，不含任何路由 / 校验逻辑（那些留在 host 的 WHATWG 层）。

import type { IncomingMessage, ServerResponse } from 'node:http';

/** 框架无关的 WHATWG handler（createAgentRuntimeHandler / createAgentService().handler 的形状） */
export type AgentHttpHandler = (req: Request) => Promise<Response>;

function headersOf(req: IncomingMessage): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (typeof value === 'string') headers.set(key, value);
        else headers.set(key, value.join(', '));
    }
    return headers;
}

/** 等客户端把已写缓冲读走（drain）；客户端断开时 resolve（由调用方看 aborted / destroyed 收尾） */
function waitDrain(res: ServerResponse, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = (): void => {
            res.off('drain', done);
            res.off('close', done);
            signal.removeEventListener('abort', done);
            resolve();
        };
        res.once('drain', done);
        res.once('close', done);
        signal.addEventListener('abort', done, { once: true });
    });
}

/**
 * 把 WHATWG handler 挂到 node:http 上；返回 `(req, res) => Promise<void>`。
 * client 断连 → abort `Request.signal`（handler 据此 unsubscribe → runtime abort run）。
 */
export function createNodeHandler(
    handler: AgentHttpHandler,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const abort = new AbortController();
        let clientGone = false;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

        const onClose = (): void => {
            // 正常结束时 res.end() 已把 writableEnded 置 true；其余情况视为 client 断开
            if (res.writableEnded && reader === undefined) return;
            clientGone = true;
            abort.abort();
            void reader?.cancel().catch(() => {});
        };
        res.on('close', onClose);

        try {
            const method = req.method ?? 'GET';
            let body: string | undefined;
            if (method !== 'GET' && method !== 'HEAD') {
                const chunks: Buffer[] = [];
                try {
                    for await (const chunk of req) {
                        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
                    }
                } catch (error) {
                    // client 在上传 body 中途断开：不算 500，直接收尾
                    if (clientGone || abort.signal.aborted) return;
                    throw error;
                }
                body = Buffer.concat(chunks).toString('utf8');
            }
            if (clientGone || abort.signal.aborted) return;

            const url = new URL(req.url ?? '/', 'http://localhost');
            const request = new Request(url, {
                method,
                headers: headersOf(req),
                signal: abort.signal,
                ...(body === undefined ? {} : { body }),
            });
            const response = await handler(request);
            if (clientGone || abort.signal.aborted) {
                await response.body?.cancel().catch(() => {});
                return;
            }

            res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
            if (response.body === null) {
                res.end();
                return;
            }

            reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (clientGone || abort.signal.aborted || res.destroyed) {
                    await reader.cancel().catch(() => {});
                    break;
                }
                if (!res.write(Buffer.from(value))) await waitDrain(res, abort.signal);
                if (clientGone || abort.signal.aborted || res.destroyed) {
                    await reader.cancel().catch(() => {});
                    break;
                }
            }
            reader = undefined;
            if (!res.destroyed && !res.writableEnded) res.end();
        } catch (error) {
            if (clientGone || abort.signal.aborted || res.destroyed) return;
            if (res.headersSent) {
                res.destroy();
                return;
            }
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(error instanceof Error ? error.message : String(error));
        } finally {
            res.off('close', onClose);
        }
    };
}
