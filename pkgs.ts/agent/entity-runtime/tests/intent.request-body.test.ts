// intent.request-body.test.ts —— 发出去的请求里到底有什么（看真请求，不看意图）。
//
// 2026-12-07 收窄后只锁两条：
//   · provider strategy 按 **provider id** 查：`opencode-go` 补 `x-opencode-session`；
//   · 不再有 `prompt_cache_retention`（OpenAI 5.1 字段，不在 opencode 上发明）；
//   · 未知 provider 一个字段都不加。
//
// 图片不再进主请求：read_image 走独立无历史子请求，这里不再测 tool image body。

import { generateText } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { modelOf } from '@diy-agent/model-runtime';
import { useModelHome, type ModelHome } from './support/model-home';
import { testProviderStrategies } from './support/inject';

interface Captured {
    url: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
}

const realFetch = globalThis.fetch;
let captured: Captured[] = [];

function installFakeFetch(): void {
    captured = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        const headers: Record<string, string> = {};
        new Headers(init?.headers ?? {}).forEach((value, key) => {
            headers[key.toLowerCase()] = value;
        });
        captured.push({ url, body: JSON.parse(raw) as Record<string, unknown>, headers });
        return new Response(
            JSON.stringify({
                id: 'chatcmpl-test',
                object: 'chat.completion',
                created: 0,
                model: 'fast',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );
    }) as typeof globalThis.fetch;
}

async function sendOne(modelKey: string, sessionId?: string): Promise<Captured> {
    await generateText({
        model: modelOf(modelKey, {
            providerStrategies: testProviderStrategies,
            ...(sessionId === undefined ? {} : { sessionId }),
        }),
        prompt: 'hi',
    });
    expect(captured).toHaveLength(1);
    return captured[0]!;
}

let modelHomeDir: ModelHome;

beforeEach(() => {
    modelHomeDir = useModelHome();
    installFakeFetch();
});

afterEach(() => {
    modelHomeDir.restore();
    globalThis.fetch = realFetch;
});

describe('provider strategy 按 provider id 生效', () => {
    it('opencode-go + sessionId ⇒ 带 x-opencode-session；不再带 prompt_cache_retention', async () => {
        const request = await sendOne('main@opencode-go/deepseek-v4.1-flash', 'chat-1');
        expect(request.headers['x-opencode-session']).toBe('chat-1');
        expect(request.body['prompt_cache_retention']).toBeUndefined();
    });

    it('opencode-go 没有 sessionId ⇒ 不补空 header', async () => {
        const request = await sendOne('main@opencode-go/deepseek-v4.1-flash');
        expect(request.headers['x-opencode-session']).toBeUndefined();
    });

    it('未知 provider ⇒ 一个字段都不加（标准 OpenAI-compatible）', async () => {
        const request = await sendOne('main@acme/fast');
        expect(request.headers['x-opencode-session']).toBeUndefined();
        expect(request.body['prompt_cache_retention']).toBeUndefined();
    });
});
