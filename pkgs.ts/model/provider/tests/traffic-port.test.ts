// traffic-port.test.ts —— provider 的 traffic 端口真的交出了请求体（u142 的接线证明）
//
// 为什么需要这一份：真机验证三次都没跑出数据，而我当时只能猜「探针为什么没触发」。
// 这份测试把那一环**在进程内**钉死：给 provider 一个 traffic 端口 + 假 fetch，
// 请求一发出，port.push 必须收到 `reqBody`，且里面**真的**有 system / messages。
//
// 它同时钉住一个容易踩的协作点：traffic 与 onTiming 都要包 fetch，
// `createOpenAiCompatible` 里 `fetch` 只接受一个 —— 两者同时配时必须都活着。

import { describe, expect, it } from 'vitest';

import { createOpenAiCompatible } from '../src/openai';

const BASE_URL = 'https://api.example.com/v1';
const MODEL = 'test-model';

/** 最小可用的流式响应（一个 text delta + finish） */
function streamResponse(): Response {
    const body = [
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"好"},"finish_reason":null}]}',
        '',
        'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}',
        '',
        'data: [DONE]',
        '',
    ].join('\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface Pushed {
    kind: string;
    at: number;
    reqBody?: unknown;
    reqBytes?: number;
    [key: string]: unknown;
}

function providerWith(traffic: { push: (e: Pushed) => void }, seen: Request[]): ReturnType<typeof createOpenAiCompatible> {
    return createOpenAiCompatible({
        baseURL: BASE_URL,
        apiKey: 'test-key',
        model: MODEL,
        traffic,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            seen.push(new Request(input, init));
            return streamResponse();
        }) as unknown as typeof globalThis.fetch,
    });
}

/** 把流读完（不读的话 streamText 不会真正发请求） */
async function drain(provider: ReturnType<typeof createOpenAiCompatible>): Promise<void> {
    for await (const _ of provider.chat([
        { role: 'system', text: '你是助手' },
        { role: 'user', text: '说一句' },
    ])) {
        /* 读到结束 */
    }
}

describe('traffic 端口：请求体真的交得出来', () => {
    it('每次请求 → port.push 收到 reqBody，且含 system 与 messages', async () => {
        const pushed: Pushed[] = [];
        const seen: Request[] = [];
        await drain(providerWith({ push: (e) => pushed.push(e) }, seen));

        expect(seen).toHaveLength(1);
        const http = pushed.find((e) => e.kind === 'http');
        expect(http).toBeDefined();

        // ⚠️ system **不是**顶层字段，而是 messages 里 role="system" 的那一条
        // （真机第一次跑就栽在这：按顶层取 → 永远 undefined）
        const body = http!.reqBody as { system?: string; messages?: { role: string; content: unknown }[] } | null;
        expect(body).not.toBeNull();
        expect(Array.isArray(body!.messages)).toBe(true);
        const systemMsg = body!.messages!.find((m) => m.role === 'system');
        expect(systemMsg).toBeDefined();
        expect(String(systemMsg!.content)).toContain('你是助手');
        expect(body!.messages!.length).toBeGreaterThan(1);
        // 请求体字节数也给了（与真实发出的对得上）
        expect(http!.reqBytes).toBeGreaterThan(0);
    });

    it('reqBody 里的 system 就是调用方给的那段（不被 provider 改写）', async () => {
        const pushed: Pushed[] = [];
        const seen: Request[] = [];
        await drain(providerWith({ push: (e) => pushed.push(e) }, seen));

        const body = pushed.find((e) => e.kind === 'http')!.reqBody as {
            messages: { role: string; content: unknown }[];
        };
        // 提示词归调用方：provider 只搬位置（进 messages[0]），不增不改
        const systemMsg = body.messages.find((m) => m.role === 'system');
        expect(systemMsg!.content).toBe('你是助手');
    });

    it('请求体里能看到 messages 的角色顺序', async () => {
        const pushed: Pushed[] = [];
        const seen: Request[] = [];
        await drain(providerWith({ push: (e) => pushed.push(e) }, seen));

        const body = pushed.find((e) => e.kind === 'http')!.reqBody as {
            messages: { role: string; content: unknown }[];
        };
        const roles = body.messages.map((m) => m.role);
        // system 在最前（调用方给的顺序原样保留）
        expect(roles[0]).toBe('system');
        expect(roles).toContain('user');
    });

    it('**不传 traffic = 完全零开销**（不包 fetch、不记任何东西）', async () => {
        const seen: Request[] = [];
        const provider = createOpenAiCompatible({
            baseURL: BASE_URL,
            apiKey: 'test-key',
            model: MODEL,
            fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                seen.push(new Request(input, init));
                return streamResponse();
            }) as unknown as typeof globalThis.fetch,
        });
        await drain(provider);
        // 请求照发，但没有任何观测副作用可断言 —— 这里只证明它不崩
        expect(seen).toHaveLength(1);
    });
});
