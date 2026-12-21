// trace-spans.test.ts —— P2 子 span 的硬性质：**树结构 + 每次调用都成对**
//
// 判据（docs/plans/2026-11-30-otel-traces.md §4.2）：
//   diy2.turn
//   ├─ diy2.step       （每步一条）
//   │  ├─ diy2.llm.request（每次模型请求一条，含重试）
//   │  └─ diy2.tool.<名>  （每次工具执行一条）
// 这条测试用真 provider（InMemorySpanExporter）+ MockLanguageModelV3 跑真实 streamText 循环，
// 断言：名字齐、父子关系对、span 数量与步数/调用次数一致、没有悬空（都 ended）。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { runAgent } from '@diy-agent/agent';
import { contextWithSpan, startTurnSpan } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function stream(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult {
    return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
            },
        }),
    };
}

const textReply = () =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '说完了' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);

const toolCallReply = (callId: string) =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: callId, toolName: 'echo' },
        { type: 'tool-input-delta', id: callId, delta: '{}' },
        { type: 'tool-input-end', id: callId },
        { type: 'tool-call', toolCallId: callId, toolName: 'echo', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);

const bot: Bot = {
    id: 'bot-1',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: 'stub/model',
};

const tools = {
    echo: tool({ description: 'echo', inputSchema: z.object({}), execute: async () => 'ok' }),
    // 必填字段：调它却不给 `x` ⇒ 入参过不了校验，`execute` 根本不会跑（2026-12-13）
    need: tool({ description: 'need', inputSchema: z.object({ x: z.string() }), execute: async () => 'ok' }),
    // 带说明字段的工具（入参 description 进 span 摘要；见 `diy2.tool.brief` 那条）
    briefed: tool({
        description: 'briefed',
        inputSchema: z.object({ description: z.string() }),
        execute: async () => 'ok',
    }),
    // 跑了但抛错：`tool-error` 的另一种来源（不该被当成「入参被拒」再记一条）
    boom: tool({
        description: 'boom',
        inputSchema: z.object({}),
        execute: async () => {
            throw new Error('执行失败');
        },
    }),
};

/** 任意工具名 + 任意入参 JSON 串（用来造「入参不过校验」的那种调用） */
const toolCallReplyFor = (callId: string, toolName: string, input: string) =>
    stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: callId, toolName },
        { type: 'tool-input-delta', id: callId, delta: input },
        { type: 'tool-input-end', id: callId },
        { type: 'tool-call', toolCallId: callId, toolName, input },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);

const spans = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
    // 与生产装配同款：**必须**换成 AsyncLocalStorage 版 context manager，否则 span 出不了
    // 同步调用栈（钩子都在 await 之后触发，用缺省的 StackContextManager 会全变根 span）。
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
    await provider.shutdown();
});

/** 跑一轮（外面套 `diy2.turn`，与 session.runTurn 同构），返回本轮导出的 span */
async function runTurn(replies: Array<() => LanguageModelV3StreamResult>): Promise<{
    spans: ReturnType<InMemorySpanExporter['getFinishedSpans']>;
    names: string[];
}> {
    spans.reset();
    let call = 0;
    const model = new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'model',
        doStream: () => {
            const reply = replies[Math.min(call, replies.length - 1)]!;
            call += 1;
            return Promise.resolve(reply());
        },
    });
    const turnSpan = startTurnSpan({ turnId: 'turn-spans', botId: bot.id });
    await contextWithSpan(turnSpan, async () => {
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/model',
            model,
            messages: [{ role: 'user', content: '开始' }],
            signal: new AbortController().signal,
            tools,
            maxSteps: 5,
        })) {
            // 只消费事件，断言看 span
        }
    });
    turnSpan.end();
    const finished = spans.getFinishedSpans();
    return { spans: finished, names: finished.map((s) => s.name) };
}

describe('P2 子 span', () => {
    it('一步说完 ⇒ turn > step > llm.request，三层且父子正确', async () => {
        const { spans: exported, names } = await runTurn([() => textReply()]);
        expect(names).toContain('diy2.turn');
        expect(names).toContain('diy2.step');
        expect(names).toContain('diy2.llm.request');
        // 没有工具调用 ⇒ 不出现 tool span
        expect(names.some((name) => name.startsWith('diy2.tool.'))).toBe(false);

        const turn = exported.find((s) => s.name === 'diy2.turn')!;
        const step = exported.find((s) => s.name === 'diy2.step')!;
        const llm = exported.find((s) => s.name === 'diy2.llm.request')!;
        // 同一条 trace
        expect(step.spanContext().traceId).toBe(turn.spanContext().traceId);
        expect(llm.spanContext().traceId).toBe(turn.spanContext().traceId);
        // 父子：step 的父是 turn；llm 的父是 step
        expect(step.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
        expect(llm.parentSpanContext?.spanId).toBe(step.spanContext().spanId);
        // 属性：step 有步号，llm 有 provider/model 与统计
        expect(step.attributes['diy2.step.number']).toBe(0);
        expect(llm.attributes['diy2.llm.input_tokens']).toBe(10);
        // GenAI 约定（AI 面板的识别契约）：agent 根靠 operation.name + agent.name，
        // 模型调用靠 chat + request.model + usage —— 缺一条就退化成普通 span。
        expect(turn.attributes['gen_ai.operation.name']).toBe('invoke_agent');
        expect(turn.attributes['gen_ai.agent.name']).toBe(bot.id); // 没传 botName 时退回实例 id
        expect(turn.attributes['gen_ai.agent.id']).toBe(bot.id);
        // 会话 id 用房间（跨轮那条线）；这个用例没传 chatId ⇒ 退回 turnId
        expect(turn.attributes['gen_ai.conversation.id']).toBe('turn-spans');
        expect(llm.attributes['gen_ai.operation.name']).toBe('chat');
        expect(llm.attributes['gen_ai.request.model']).toBe('model');
        expect(llm.attributes['gen_ai.usage.input_tokens']).toBe(10);
        expect(llm.attributes['gen_ai.usage.output_tokens']).toBe(usage.outputTokens?.total ?? 0);
    });

    it('调了工具再说完 ⇒ 两步、两条 llm、一条 tool，且 tool 挂在 step 下', async () => {
        const { spans: exported, names } = await runTurn([() => toolCallReply('c1'), () => textReply()]);
        expect(names.filter((name) => name === 'diy2.step')).toHaveLength(2);
        expect(names.filter((name) => name === 'diy2.llm.request')).toHaveLength(2);
        expect(names.filter((name) => name === 'diy2.tool.echo')).toHaveLength(1);

        const steps = exported.filter((s) => s.name === 'diy2.step').sort(
            (a, b) => Number(a.attributes['diy2.step.number']) - Number(b.attributes['diy2.step.number']),
        );
        const tool = exported.find((s) => s.name === 'diy2.tool.echo')!;
        // 工具在第 0 步里执行
        expect(tool.parentSpanContext?.spanId).toBe(steps[0]!.spanContext().spanId);
        // 第 0 步记到了 1 次工具调用
        expect(steps[0]!.attributes['diy2.step.tool_calls']).toBe(1);
        // GenAI 约定：工具执行带标准名字与 call id
        expect(tool.attributes['gen_ai.operation.name']).toBe('execute_tool');
        expect(tool.attributes['gen_ai.tool.name']).toBe('echo');
        expect(tool.attributes['gen_ai.tool.call.id']).toBe('c1');
    });

    it('工具调用的入参 / 出参进 span（Langfuse 的 TOOL 面板靠它，否则只剩一个名字）', async () => {
        // 正文开关第三级看 `DIY_ENV`（非 test/development 就关）；vitest 里没人帮我们设
        process.env['DIY_ENV'] = 'test';
        const { spans: exported } = await runTurn([() => toolCallReply('c1'), () => textReply()]);
        delete process.env['DIY_ENV'];
        const tool = exported.find((s) => s.name === 'diy2.tool.echo')!;
        // 入参：工具收到的那个值（关掉正文开关时这两个键不该出现，见下一条）
        expect(tool.attributes['langfuse.observation.input']).toBeDefined();
        // 出参：工具返回的值
        expect(tool.attributes['langfuse.observation.output']).toBeDefined();
    });

    it('工具 span 带一句话摘要 diy2.tool.brief（入参 description）—— 本地 trace strip 正文后仍看得出慢的是什么', async () => {
        const { spans: exported } = await runTurn([
            () => toolCallReplyFor('c1', 'briefed', '{"description":"轮询回测房间进展（最多约 8 分钟）"}'),
            () => textReply(),
        ]);
        const tool = exported.find((s) => s.name === 'diy2.tool.briefed')!;
        expect(tool.attributes['diy2.tool.brief']).toBe('轮询回测房间进展（最多约 8 分钟）');
    });

    it('入参没有说明字段的工具不写 diy2.tool.brief（不退 JSON 片段 —— 外送会带出去）', async () => {
        const { spans: exported } = await runTurn([() => toolCallReply('c1'), () => textReply()]);
        const tool = exported.find((s) => s.name === 'diy2.tool.echo')!;
        expect(tool.attributes['diy2.tool.brief']).toBeUndefined();
    });

    it('入参被 schema 拒掉的调用也留一条 error span（`execute` 没跑，不然统计不到这类失败）', async () => {
        const { spans: exported } = await runTurn([
            () => toolCallReplyFor('c9', 'need', '{}'),
            () => textReply(),
        ]);
        const rejected = exported.find((span) => span.name === 'diy2.tool.need');
        expect(rejected).toBeDefined();
        // 结局是失败（瀑布图上画得出来），并标明「没执行」而不是「执行了但失败」
        expect(rejected!.status.code).toBe(2); // SpanStatusCode.ERROR
        expect(rejected!.attributes['diy2.tool.rejected']).toBe(true);
        expect(rejected!.attributes['gen_ai.tool.name']).toBe('need');
        expect(rejected!.attributes['gen_ai.tool.call.id']).toBe('c9');
        // 父是第 0 步（与「真执行」的工具同一条树干）
        const step = exported.find((span) => span.name === 'diy2.step')!;
        expect(rejected!.parentSpanContext?.spanId).toBe(step.spanContext().spanId);
    });

    it('执行了但失败的工具只记一条 span（别被当成「入参被拒」再记一条）', async () => {
        const { spans: exported } = await runTurn([() => toolCallReplyFor('c7', 'boom', '{}'), () => textReply()]);
        const spansOfBoom = exported.filter((span) => span.name === 'diy2.tool.boom');
        expect(spansOfBoom).toHaveLength(1);
        // 它是「跑了但失败」，不是「没跑」
        expect(spansOfBoom[0]!.attributes['diy2.tool.rejected']).toBeUndefined();
        expect(spansOfBoom[0]!.status.code).toBe(2); // 仍然是 ERROR
    });

    it('所有 span 都 ended（没有漏 end 的悬空 span）', async () => {
        const { spans: exported } = await runTurn([() => toolCallReply('c1'), () => textReply()]);
        for (const span of exported) expect(span.ended).toBe(true);
    });
});
