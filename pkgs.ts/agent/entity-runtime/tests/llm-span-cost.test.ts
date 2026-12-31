// llm-span-cost.test.ts —— #303：`diy.llm.request` 的 `gen_ai.usage.cost` 必须计入 cache 折扣
//
// 为什么要有：成本数字散在两处 —— DB 请求账（`agent_turn_requests.cost` / `turn_settlements.cost` /
// `usage.summary`）走 `TurnEngine.turnCostOf`（把完整 TokenUsage 交给 `ModelPricing.costOf`），
// 而 OTel span 的 `gen_ai.usage.cost` 在 agent.ts 里自己算。2026-12-31 前 span 只传
// `{ inputTokens, outputTokens }` 给 `costOf`，缓存读（含在 `inputTokens` 里）按全价算 ⇒
// 「执行」view 花费虚高一个量级。
//
// 这条测试用真 provider（InMemorySpanExporter）+ MockLanguageModelV3 跑一轮**带缓存命中**的请求，
// 把 span 上的金额与 `costOf` 同口径重算（= 请求账 / usage 看板那一跳）对账。

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { MockLanguageModelV3 } from 'ai/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runAgent } from '@diy-agent/agent';
import { contextWithSpan, startTurnSpan } from '@diy-agent/agent';
import type { Bot } from '@diy-agent/agent';
import { modelRatesOf } from '@diy-agent/model-runtime';
import { testPricing, testProviderStrategies } from './support/inject';

const MODEL_KEY = 'main@acme/small-1';
const BOT: Bot = {
    id: 'bot-span-cost',
    name: 'bot',
    color: '#000000',
    persona: '',
    homeChatId: 'chat-1',
    modelKey: MODEL_KEY,
};

// 价目：input $0.1 / output $0.4 / cacheRead $0.02 / cacheWrite $0.2（每 1M tokens）
// 与 session-cost.test.ts 同一份（请求账的口径真源是它）。
const MODEL_YAML = `stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-TEST
    filter:
      include: [small-1]
`;
const SNAPSHOT = {
    acme: {
        id: 'acme',
        name: 'Acme',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://acme.example/v1',
        models: {
            'small-1': {
                name: 'Small 1',
                limit: { context: 128000 },
                cost: { input: 0.1, output: 0.4, cache_read: 0.02, cache_write: 0.2 },
            },
        },
    },
};

const tmpDirs: string[] = [];
let previousModelConfig: string | undefined;

function writePricedHome(): void {
    const root = mkdtempSync(join(tmpdir(), 'span-cost-'));
    tmpDirs.push(root);
    const home = join(root, 'model');
    mkdirSync(join(home, 'sources'), { recursive: true });
    writeFileSync(join(home, 'config.yaml'), MODEL_YAML, 'utf-8');
    writeFileSync(join(home, 'sources', 'models.dev.json'), JSON.stringify(SNAPSHOT), 'utf-8');
    process.env['DIY_MODEL_CONFIG'] = join(home, 'config.yaml');
}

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
    previousModelConfig = process.env['DIY_MODEL_CONFIG'];
    writePricedHome();
});

afterEach(() => {
    if (previousModelConfig === undefined) delete process.env['DIY_MODEL_CONFIG'];
    else process.env['DIY_MODEL_CONFIG'] = previousModelConfig;
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function replyWith(usage: LanguageModelV3Usage): () => LanguageModelV3StreamResult {
    return () => {
        const parts: LanguageModelV3StreamPart[] = [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: '好' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
        ];
        return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
                start(controller) {
                    for (const part of parts) controller.enqueue(part);
                    controller.close();
                },
            }),
        };
    };
}

/** 跑一轮，返回 `diy.llm.request` span 的属性 */
async function runOnce(usage: LanguageModelV3Usage): Promise<Record<string, unknown>> {
    spans.reset();
    const model = new MockLanguageModelV3({
        provider: 'acme',
        modelId: 'small-1',
        doStream: () => Promise.resolve(replyWith(usage)()),
    });
    const turnSpan = startTurnSpan({ turnId: 'turn-span-cost', botId: BOT.id });
    await contextWithSpan(turnSpan, async () => {
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: BOT,
            modelKey: MODEL_KEY,
            model,
            messages: [{ role: 'user', content: '你好' }],
            signal: new AbortController().signal,
            maxSteps: 1,
        })) {
            // 只消费事件；断言看 span
        }
    });
    turnSpan.end();
    const llm = spans.getFinishedSpans().find((span) => span.name === 'diy.llm.request');
    if (llm === undefined) throw new Error('没有 diy.llm.request span');
    return llm.attributes as Record<string, unknown>;
}

describe('OTel span 的 gen_ai.usage.cost（#303：与请求账 / usage 看板同口径）', () => {
    it('缓存命中 / 写入按各自价算（inputTokens 含缓存桶，先扣出来再计价）', async () => {
        // 1M 输入里：200k 非缓存 + 700k 缓存读 + 100k 缓存写；输出 10k
        //   200k×0.1 + 700k×0.02 + 100k×0.2 + 10k×0.4 = 0.02 + 0.014 + 0.02 + 0.004 = 0.058
        // 旧 bug（只给 inputTokens/outputTokens）：1M×0.1 + 10k×0.4 = 0.104（虚高 ~1.8×）
        const attrs = await runOnce({
            inputTokens: { total: 1_000_000, noCache: 200_000, cacheRead: 700_000, cacheWrite: 100_000 },
            outputTokens: { total: 10_000, text: 10_000, reasoning: 0 },
        });

        const rates = modelRatesOf(MODEL_KEY);
        expect(rates?.cost).toBeDefined();
        // 请求账 / usage.summary 同一跳：同一价目、同一 costOf、完整 usage（含缓存桶）
        const ledgerCost = testPricing.costOf(
            rates!.cost,
            {
                inputTokens: 1_000_000,
                outputTokens: 10_000,
                cacheReadTokens: 700_000,
                cacheWriteTokens: 100_000,
            },
            { providerId: rates!.providerId, modelId: rates!.modelId },
        );
        expect(ledgerCost).toBeCloseTo(0.058, 9);

        const spanCost = attrs['gen_ai.usage.cost'];
        expect(typeof spanCost).toBe('number');
        expect(spanCost).toBeCloseTo(0.058, 9);
        // 对账：span 与请求账 / usage 看板同一个数（不是旧口径的 0.104）
        expect(spanCost).toBeCloseTo(ledgerCost!, 12);
        expect(spanCost).not.toBeCloseTo(0.104, 3);

        // 分项之和 = 总额（input 分项同样带缓存桶，不能只算非缓存部分）
        const details = JSON.parse(String(attrs['langfuse.observation.cost_details'])) as {
            input: number;
            output: number;
            total: number;
        };
        expect(details.input).toBeCloseTo(0.054, 9);
        expect(details.output).toBeCloseTo(0.004, 9);
        expect(details.input + details.output).toBeCloseTo(details.total, 12);
        expect(details.total).toBeCloseTo(0.058, 9);

        // 口径标注：新 span 明确「含 cache 折扣」，旧 span 的「不含 cache 折扣」不该再出现
        expect(String(attrs['diy.cost.basis'])).toContain('含 cache 读写折扣');
        expect(String(attrs['diy.cost.basis'])).not.toContain('不含 cache 折扣');
    });

    it('没有缓存命中（cacheRead / cacheWrite = 0）时与全价口径一致', async () => {
        // 1M 全价输入 × $0.1 + 10k 输出 × $0.4 = 0.104
        const attrs = await runOnce({
            inputTokens: { total: 1_000_000, noCache: 1_000_000, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10_000, text: 10_000, reasoning: 0 },
        });
        expect(attrs['gen_ai.usage.cost']).toBeCloseTo(0.104, 9);
    });
});
