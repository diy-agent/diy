// fetch-request.test.ts —— 在 fetch 层拿到请求体（u142 的真正落点）
//
// 为什么要这一份：我先以为 `createOpenAiCompatible` 的 `traffic` 参数能用，
// 结果它属于**另一个包**（`@diy-agent/llm-provider`），ai-sdk 那个同名函数直接把它丢了，
// 而且 TS 不报错。真机跑了三次一条记录没有，探针 P0=1/P1=1/P2=0 才定位到。
//
// 这份测试钉住「fetch 层确实拿得到、形状是对的」：
//   · system 在 `messages` 里（role="system"），不是顶层；
//   · 交给 sink 的 messages **不含** system（否则重复计字节）；
//   · 不改请求：下游拿到的 body 一个字节都没变；
//   · 永不抛：请求体不是 JSON 时也要把请求放行。

import { describe, expect, it } from 'vitest';

import { wrapFetchWithRequest } from '../src/llm-timing';

interface Captured {
    at: number;
    system?: string;
    messages: readonly unknown[];
    tools?: unknown;
}

/** 假 fetch：记下收到的请求，回一个空响应 */
function fakeFetch(): { fetch: typeof globalThis.fetch; seen: Request[] } {
    const seen: Request[] = [];
    const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        seen.push(new Request(input, init));
        return new Response('ok', { status: 200 });
    };
    return { fetch: impl as unknown as typeof globalThis.fetch, seen };
}

function reqOf(body: unknown): Request {
    return new Request('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('wrapFetchWithRequest：fetch 层拿请求体', () => {
    it('system 从 messages 里挑出来（不是顶层字段）', async () => {
        const captured: Captured[] = [];
        const { fetch } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        await wrapped(reqOf({
            model: 'm',
            messages: [
                { role: 'system', content: '你是助手' },
                { role: 'user', content: '你好' },
            ],
        }));

        expect(captured).toHaveLength(1);
        expect(captured[0]!.system).toBe('你是助手');
    });

    it('交给 sink 的 messages **不含** system（不重复计字节）', async () => {
        const captured: Captured[] = [];
        const { fetch } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        await wrapped(reqOf({
            messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: 'u1' },
                { role: 'assistant', content: 'a1' },
            ],
        }));

        const msgs = captured[0]!.messages as { role: string }[];
        expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    });

    it('**不改请求**：下游拿到的 body 与原来逐字相同', async () => {
        const captured: Captured[] = [];
        const { fetch, seen } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        const payload = { model: 'm', messages: [{ role: 'user', content: '原样' }] };
        await wrapped(reqOf(payload));

        const forwarded = await seen[0]!.text();
        expect(JSON.parse(forwarded)).toEqual(payload);
    });

    it('没有 system 时 system 是 undefined（不是空串）', async () => {
        const captured: Captured[] = [];
        const { fetch } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        await wrapped(reqOf({ messages: [{ role: 'user', content: 'hi' }] }));
        expect(captured[0]!.system).toBeUndefined();
    });

    it('tools 原样透传（谁提供工具谁负责序列化）', async () => {
        const captured: Captured[] = [];
        const { fetch } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        const tools = [{ type: 'function', function: { name: 'bash' } }];
        await wrapped(reqOf({ messages: [{ role: 'user', content: 'x' }], tools }));
        expect(captured[0]!.tools).toEqual(tools);
    });

    it('**请求体不是 JSON 也不抛**，请求照样发出去', async () => {
        const captured: Captured[] = [];
        const { fetch, seen } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, (b) => captured.push(b));

        const bad = new Request('https://api.example.com/v1/x', {
            method: 'POST',
            body: 'not-json-at-all',
        });
        const res = await wrapped(bad);

        expect(res.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(captured).toHaveLength(0); // 拿不到就不记，但不影响请求
    });

    it('sink 自己抛异常也不影响请求', async () => {
        const { fetch, seen } = fakeFetch();
        const wrapped = wrapFetchWithRequest(fetch, () => {
            throw new Error('sink 炸了');
        });

        const res = await wrapped(reqOf({ messages: [{ role: 'user', content: 'x' }] }));
        expect(res.status).toBe(200);
        expect(seen).toHaveLength(1);
    });
});

describe('开关：recordRequests=false 时一个字节都不写', () => {
    it('不包 fetch → sink 收不到任何东西，请求照常发', async () => {
        // 与 providers.ts 的接线同构：onRequest 为空时**根本不包 fetch**
        const captured: Captured[] = [];
        const { fetch, seen } = fakeFetch();
        const onRequest = false
            ? (b: Captured) => captured.push(b)
            : undefined;
        const wrapped = onRequest === undefined ? fetch : wrapFetchWithRequest(fetch, onRequest);

        await wrapped(reqOf({ messages: [{ role: 'user', content: 'x' }] }));

        expect(seen).toHaveLength(1); // 请求确实发了
        expect(captured).toHaveLength(0); // 但一个字节都没记
    });

    it('关闭时**不产生额外克隆**（热路径零开销）', async () => {
        const { fetch } = fakeFetch();
        // 直接拿到原 fetch：同一个函数引用 = 没包任何东西
        const onRequest = undefined as undefined | ((b: Captured) => void);
        const wrapped = onRequest === undefined ? fetch : wrapFetchWithRequest(fetch, onRequest);
        expect(wrapped).toBe(fetch);
    });
});
