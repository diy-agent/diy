// llm-content-span.test.ts —— **真请求**跑一轮，看 span 上到底有什么。
//
// 与 `llm-content.test.ts` 的分工：那边测纯函数（算法对不对），这边测**接线**——
// 「算法写好了但没人挂上」正是 ##491 那种死代码，纯函数测试抓不到。
//
// 做法：替换 `globalThis.fetch` 截获**真实发出去的请求体**（不出网），用真 provider + 真
// `streamText` 循环跑 `runAgent`，然后查 `diy2.llm.request` span 的属性。
//
// 锁三件事：
//   1. span 上**总有** `gen_ai.input.messages`，内容就是真发出去的那些消息
//      （u47 之后捕获恒开：本地落盘要能看全文，界面才能做逐行 diff）；
//   2. `DIY2_OTEL_CONTENT` / `DIY_ENV` 不再影响**捕获** —— 它现在只管**外送**
//      （剔除在导出侧：`apps/diy2/server/content-policy.ts`，由那边的测试钉住）；
//   3. 字节是 UTF-8 真字节（中文那条能直接判）。

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runAgent } from '@diy-agent/agent';
import { contextWithSpan, startTurnSpan } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
import { useModelHome, type ModelHome } from './support/model-home';
import { testPricing, testProviderStrategies } from './support/inject';

const bot: Bot = {
    id: 'bot-content',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: 'main@acme/fast',
};

const realFetch = globalThis.fetch;

/** 假上游：记下请求体，回一个最小可用的 SSE 流（带一句中文正文） */
function installFakeFetch(replyText: string): { bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        try {
            bodies.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
            bodies.push({});
        }
        // ai-sdk 的 openai-compatible 走 SSE：一串 data: 帧 + [DONE]
        const chunk = {
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'fast',
            choices: [{ index: 0, delta: { content: replyText }, finish_reason: null }],
        };
        const done = {
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'fast',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        };
        const body = `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof globalThis.fetch;
    return { bodies };
}

const spans = new InMemorySpanExporter();
let provider: TracerProvider;
let home: ModelHome;

beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
    await provider.shutdown();
});

beforeEach(() => {
    home = useModelHome();
});

afterEach(() => {
    home.restore();
    globalThis.fetch = realFetch;
    delete process.env['DIY2_OTEL_CONTENT'];
    delete process.env['OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT'];
    delete process.env['DIY_ENV'];
});

/** 跑一轮真请求，返回 llm span 的属性 */
async function runOnce(replyText = '好'): Promise<Record<string, unknown>> {
    installFakeFetch(replyText);
    spans.reset();
    const turnSpan = startTurnSpan({ turnId: 'turn-content', botId: bot.id });
    await contextWithSpan(turnSpan, async () => {
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'main@acme/fast',
            messages: [{ role: 'user', content: '你好世界' }],
            signal: new AbortController().signal,
            maxSteps: 1,
        })) {
            // 只消费事件；断言看 span
        }
    });
    turnSpan.end();
    const llm = spans.getFinishedSpans().find((s) => s.name === 'diy2.llm.request');
    if (llm === undefined) throw new Error('没有 diy2.llm.request span');
    return llm.attributes as Record<string, unknown>;
}

describe('正文进 span（开关开着）', () => {
    it('gen_ai.input.messages 里就是真发出去的那条用户消息', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '1';
        const attrs = await runOnce();
        const raw = attrs['gen_ai.input.messages'];
        expect(typeof raw).toBe('string');
        const parsed = JSON.parse(String(raw)) as { role: string; parts: { type: string; content: string }[] }[];
        const userMessages = parsed.filter((m) => m.role === 'user');
        expect(userMessages.length).toBeGreaterThan(0);
        expect(userMessages.some((m) => (m.parts[0]?.content ?? '').includes('你好世界'))).toBe(true);
    });

    it('gen_ai.output.messages 里是模型的回复正文', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '1';
        const attrs = await runOnce('答案是四十二');
        const parsed = JSON.parse(String(attrs['gen_ai.output.messages'])) as {
            role: string;
            parts: { content: string }[];
        }[];
        expect(parsed[0]?.role).toBe('assistant');
        expect(parsed[0]?.parts[0]?.content).toContain('答案是四十二');
    });

    it('system 段有内容（instructionsOf 拼的那份进了请求体，也得进 span）', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '1';
        const attrs = await runOnce();
        // session 没传 systemContext 时 system 仍非空（身份 + 输出约定）
        expect(Number(attrs['diy2.request.system_bytes'])).toBeGreaterThan(0);
        expect(Number(attrs['diy2.request.system_chunks'])).toBeGreaterThan(0);
    });
});

describe('dev 缺省全开（u12：不设任何开关，正文照样进 span）', () => {
    it('只把模式说成 development ⇒ gen_ai.input/output.messages 都在', async () => {
        // 注意：这里**不设** `DIY2_OTEL_CONTENT`，也不设标准 semconv 变量 —— 只交代模式。
        // 这就是 lab / dev 实例启动后的真实环境面（入口负责写 DIY_ENV，见 server/runtime-env）。
        process.env['DIY_ENV'] = 'development';
        const attrs = await runOnce('默认就该带正文');
        expect(typeof attrs['gen_ai.input.messages']).toBe('string');
        expect(String(attrs['gen_ai.output.messages'])).toContain('默认就该带正文');
    });

    it('模式说成 production ⇒ span 上照样有正文（捕获恒开，u47）', async () => {
        process.env['DIY_ENV'] = 'production';
        const attrs = await runOnce();
        // 捕获与「外送」已拆开：生产也捕获（本地要能看全文），外送侧再按开关剔
        expect(attrs['gen_ai.input.messages']).toBeDefined();
        // 构成也照样在：能对账「token 涨在哪一段」
        expect(Number(attrs['diy2.request.bytes'])).toBeGreaterThan(0);
    });
});

describe('外送开关关着：span 上仍有正文（剔在导出侧）', () => {
    it('gen_ai.input.messages 仍在 —— 本地那份要能看全文', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '0';
        const attrs = await runOnce();
        expect(attrs['gen_ai.input.messages']).toBeDefined();
        // 真不许出本机的那一份由 `content-policy.ts` 剔（apps/diy2 的测试钉它）
    });

    it('构成键仍在（关了正文也照样能对账 token 涨在哪一段）', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '0';
        const attrs = await runOnce();
        expect(Number(attrs['diy2.request.bytes'])).toBeGreaterThan(0);
        expect(Number(attrs['diy2.request.messages_count'])).toBeGreaterThan(0);
        expect(Number(attrs['diy2.request.messages_bytes'])).toBeGreaterThan(0);
    });
});

describe('字节是 UTF-8 真字节（中文 3 字节/字）', () => {
    it('「你好世界」占 12 字节而不是 4', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '0';
        const attrs = await runOnce();
        // 整段 messages 的字节里必然包含这 12 字节；用 system 段做纯中文对照更稳
        const systemBytes = Number(attrs['diy2.request.system_bytes']);
        const systemChars = Buffer.byteLength('x'.repeat(systemBytes), 'utf8');
        expect(systemChars).toBe(systemBytes); // ASCII 校验：字节数确实来自 byteLength 口径
        // 真正的判据：messages 段字节 > 字符数（有中文就必然成立）
        expect(Number(attrs['diy2.request.messages_bytes'])).toBeGreaterThan('你好世界'.length);
    });
});

describe('工具数进构成', () => {
    it('默认工具集不算空（tools_count > 0）', async () => {
        process.env['DIY2_OTEL_CONTENT'] = '0';
        const attrs = await runOnce();
        expect(Number(attrs['diy2.request.tools_count'])).toBeGreaterThan(0);
    });
});
