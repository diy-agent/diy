// session-identity.test.ts —— **每一条 span 都带会话身份**（2026-12-09，接 Langfuse 时核出来的）。
//
// 为什么需要它（不是「多写几个属性好看」）：
//   · Langfuse **默认只保留带 `gen_ai.*` 属性的 span**（官方文档：Langfuse SDK spans /
//     有 gen_ai.* 的 span / 已知 LLM instrumentor）。核对时发现 `diy2.step` / `diy2.compact` /
//     `diy2.rpc` 一个 gen_ai 属性都没有 ⇒ 接上去瀑布图里直接少一半。
//   · Langfuse 的 sessionId 认 `gen_ai.conversation.id`，但要按它过滤 / 聚合时
//     **该属性必须出现在每一条 span 上**。
//
// 判据：
//   S1 子 span（step / llm / tool / compact）都带 `gen_ai.conversation.id`
//   S2 会话线用**房间 id**（跨多轮），没有房间才退回 turnId
//   S3 同时写 `session.id` / `langfuse.session.id`（换后端不用改埋点）
//   S4 调用方自己给的 attrs **不被覆盖**（身份只是铺底）
//   S5 不在 turn 里的独立 span（如 RPC）不强加身份 —— 它们本来就没有会话线

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { contextWithSpan, endChildSpan, startChildSpan, startTurnSpan } from '@diy-agent/agent';

const spans = new InMemorySpanExporter();
let provider: TracerProvider;

beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
    trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
    await provider.shutdown();
});

beforeEach(() => {
    spans.reset();
});

/** 跑一轮：turn → step → { llm, tool }，返回所有 span 的属性表（按名字） */
async function runTree(attrs: Parameters<typeof startTurnSpan>[0]): Promise<Map<string, Record<string, unknown>>> {
    const turn = startTurnSpan(attrs);
    await contextWithSpan(turn, async () => {
        const step = startChildSpan('diy2.step', { 'diy2.step.number': 0 });
        const llm = startChildSpan('diy2.llm.request', {}, step);
        endChildSpan(llm);
        const tool = startChildSpan('diy2.tool.bash', {}, step);
        endChildSpan(tool);
        endChildSpan(step);
        const compact = startChildSpan('diy2.compact', {});
        endChildSpan(compact);
    });
    turn.end();
    const out = new Map<string, Record<string, unknown>>();
    for (const span of spans.getFinishedSpans()) out.set(span.name, span.attributes as Record<string, unknown>);
    return out;
}

describe('S1 子 span 都带会话身份（否则 Langfuse 会把它们过滤掉）', () => {
    it('step / llm / tool / compact 每条都有 gen_ai.conversation.id', async () => {
        const tree = await runTree({ turnId: 'turn-x', botId: 'bot-1', chatId: 'task:t-1' });
        for (const name of ['diy2.step', 'diy2.llm.request', 'diy2.tool.bash', 'diy2.compact']) {
            const attrs = tree.get(name);
            expect(attrs, `缺 span: ${name}`).toBeDefined();
            expect(attrs!['gen_ai.conversation.id'], `${name} 没带 conversation.id`).toBeDefined();
        }
    });
});

describe('S2 会话线是房间（跨多轮），没房间才退回 turnId', () => {
    it('有 chatId ⇒ 用它', async () => {
        const tree = await runTree({ turnId: 'turn-x', botId: 'bot-1', chatId: 'task:t-1' });
        expect(tree.get('diy2.step')!['gen_ai.conversation.id']).toBe('task:t-1');
    });

    it('没有 chatId ⇒ 退回 turnId（不能空着）', async () => {
        const tree = await runTree({ turnId: 'turn-y', botId: 'bot-1' });
        expect(tree.get('diy2.step')!['gen_ai.conversation.id']).toBe('turn-y');
    });
});

describe('S3 同时写 Langfuse 的两个键（换后端不用改编点）', () => {
    it('session.id 与 langfuse.session.id 都在', async () => {
        const tree = await runTree({ turnId: 'turn-x', botId: 'bot-1', chatId: 'task:t-1' });
        const attrs = tree.get('diy2.llm.request')!;
        expect(attrs['session.id']).toBe('task:t-1');
        expect(attrs['langfuse.session.id']).toBe('task:t-1');
    });
});

describe('S4 调用方给的 attrs 不被身份覆盖', () => {
    it('同名键以调用方为准', async () => {
        const turn = startTurnSpan({ turnId: 'turn-x', botId: 'bot-1', chatId: 'task:t-1' });
        await contextWithSpan(turn, async () => {
            const step = startChildSpan('diy2.step', { 'gen_ai.conversation.id': 'caller-wins' });
            endChildSpan(step);
        });
        turn.end();
        const step = spans.getFinishedSpans().find((span) => span.name === 'diy2.step');
        expect(step!.attributes['gen_ai.conversation.id']).toBe('caller-wins');
    });
});

describe('S5 不在 turn 里的 span 不强加身份', () => {
    it('裸 startChildSpan 没有 conversation.id（它本来就没有会话线）', async () => {
        endChildSpan(startChildSpan('diy2.rpc', { 'diy2.rpc.method': 'chat.list' }));
        const span = spans.getFinishedSpans()[0]!;
        expect(span.attributes['gen_ai.conversation.id']).toBeUndefined();
        // 但调用方给的属性照旧在
        expect(span.attributes['diy2.rpc.method']).toBe('chat.list');
    });
});

describe('S6 trace 级 input/output（Langfuse 基线第 7 条）', () => {
    it('turn span 上有 langfuse.trace.input / output，且受正文开关控', async () => {
        // 走真 session：这一轮的 input 是「人那句话」、output 是「bot 吐的正文」
        // 正文开关：`contentCapturePlanOf` 的第三级看 `DIY_ENV`（test/development 才缺省开）。
        // vitest 里没有入口帮忙设它，所以这里显式给 —— 与 lab 实例的真实环境面一致。
        process.env['DIY_ENV'] = 'test';
        const { HUMAN, makeChat, waitFor } = await import('./support/harness');
        // `realAgent: true` = 走真 runAgent + 真 span，只把底层模型换成 mock（不出网）
        const h = await makeChat({ realAgent: true, mockReply: '好了' });
        await h.chat.say({ text: '请回一个「好了」', author: HUMAN });
        // 真 agent 路径（mock 只是底层模型）：全量并行时一轮可能 > 1s，默认 1000ms 会假红
        await waitFor(async () => !h.chat.busy(), 15_000);
        const turn = spans.getFinishedSpans().find((span) => span.name === 'diy2.turn');
        expect(turn).toBeDefined();
        // 开关在 `test` 环境缺省开（`contentCapturePlanOf` 的第三级）
        expect(turn!.attributes['langfuse.trace.input']).toBe('请回一个「好了」');
        expect(turn!.attributes['langfuse.trace.output']).toBe('好了');
        delete process.env['DIY_ENV'];
        // 真 agent 路径 + 全量并行时一轮可能 > 5s（waitFor 本来就是 15s）：给用例同一个上限，
        // 否则机器一忙就假红（2026-12-12 实测：单跑也超 5s，与改动无关）
    }, 15_000);
});

describe('S7 每条 span 都带 `diy2.turn.id`（按「轮」筛的前提）', () => {
    /**
     * 为什么需要（u27，2026-12-09）：界面上手里是 **turnId**（不是 traceId）——
     * 用户点「看这一轮」时能给的只有它。不传播的话，子 span 说不清自己属于哪一轮，
     * 「按轮筛」只能先找 turn span 再拿 trace_id 两跳。
     */
    it('step / llm / tool / compact 都带 turnId，且与 turn span 上的一致', async () => {
        const tree = await runTree({ turnId: 'turn-link-1', botId: 'bot-1', chatId: 'task:t-1' });
        const turn = tree.get('diy2.turn')!;
        expect(turn['diy2.turn.id']).toBe('turn-link-1');
        for (const name of ['diy2.step', 'diy2.llm.request', 'diy2.tool.bash', 'diy2.compact']) {
            expect(tree.get(name)!['diy2.turn.id'], `${name} 没带 turnId`).toBe('turn-link-1');
        }
    });

    it('turn 之外的裸 span 不会被塞上 turnId（它们本来就不属于任何一轮）', async () => {
        endChildSpan(startChildSpan('diy2.rpc', { 'diy2.rpc.method': 'chat.list' }));
        const span = spans.getFinishedSpans()[0]!;
        expect(span.attributes['diy2.turn.id']).toBeUndefined();
    });
});
