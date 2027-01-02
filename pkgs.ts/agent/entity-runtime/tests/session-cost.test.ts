// session-cost.test.ts —— 一轮跑完，session 自己算出这轮花了多少钱
//
// 为什么要有（不只是测 costOf）：单价 × 用量算得对不代表接上了。这条锁的是**接线**：
//   模型键 → 目录里的价目（model.yaml + models.dev 快照）→ 四桶拆分 → 金额 → TurnResult.cost。
// 中间任何一跳断了，单测 costOf 都不会红，而界面上的钱会悄悄变少 / 消失。
//
// 价目走真实文件（临时 home + DIY_MODEL_CONFIG），不用 mock —— mock 掉的正是最容易接错的那段。

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BASE_BACKOFF_MS, DEFAULT_MAX_STEPS, MAX_RETRIES, TurnEngine } from '@diy-agent/agent';
import type { AgentEvent } from '@diy-agent/agent';
import type { RunOptions } from '@diy-agent/agent';
import type { Turn } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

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
            // 价目：$0.1 / $0.4 / $0.02 读 / $0.2 写（每 1M tokens）
            'small-1': {
                name: 'Small 1',
                limit: { context: 128000 },
                cost: { input: 0.1, output: 0.4, cache_read: 0.02, cache_write: 0.2 },
            },
        },
    },
};

/** 临时 home：model.yaml + models.dev 快照，返回 DIY_MODEL_CONFIG 该指的文件 */
function writeHome(options: { priced?: boolean } = {}): string {
    const root = mkdtempSync(join(tmpdir(), 'session-cost-'));
    const home = join(root, 'model');
    mkdirSync(join(home, 'sources'), { recursive: true });
    writeFileSync(join(home, 'config.yaml'), MODEL_YAML, 'utf-8');
    const snapshot =
        options.priced === false
            ? {
                  acme: {
                      ...SNAPSHOT.acme,
                      models: { 'small-1': { name: 'Small 1', limit: { context: 128000 } } },
                  },
              }
            : SNAPSHOT;
    writeFileSync(join(home, 'sources', 'models.dev.json'), JSON.stringify(snapshot), 'utf-8');
    return join(home, 'config.yaml');
}

/** 跑一轮：假 run 只报 usage，其余与真 agent 同形状（不然这一轮会被判 unknown） */
async function runTurn(
    config: string,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
): Promise<number | undefined> {
    const previous = process.env['DIY_MODEL_CONFIG'];
    process.env['DIY_MODEL_CONFIG'] = config;
    try {
        let recorded: number | undefined;
        let turn = 0;
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = 'turn-1';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'msg-1' };
            input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: '好' }] }]);
            input.onUsage?.(usage);
            input.onContextUsage?.({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
            yield { seq: 2, type: 'text.delta', messageId: 'msg-1', delta: '好' };
            yield { seq: 3, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
            yield { seq: 4, type: 'message.completed', messageId: 'msg-1' };
            yield { seq: 5, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;

        const session = new TurnEngine({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot: { id: 'bot-1', name: 'bot', color: '#000', persona: '', homeChatId: 'chat-1' },
            // 三段式：account@provider/model（少一段 = 解析不出，价目永远查不到）
            modelKey: 'main@acme/small-1',
            allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
            maxSteps: DEFAULT_MAX_STEPS,
            maxRetries: MAX_RETRIES,
            stallRetryBackoffMs: BASE_BACKOFF_MS,
            run,
        });
        session.subscribe((event) => {
            if (event.type === 'turn.end') recorded = event.result.cost;
        });
        session.post({ id: 'm1', text: '你好', messageId: 'msg-1' });
        // 等这一轮收尾（pump 是异步的）
        for (let i = 0; i < 200 && recorded === undefined; i += 1) await new Promise((r) => setTimeout(r, 10));
        return recorded;
    } finally {
        if (previous === undefined) delete process.env['DIY_MODEL_CONFIG'];
        else process.env['DIY_MODEL_CONFIG'] = previous;
    }
}

describe('一轮的花费（session 级）', () => {
    it('模型键 → 目录价目 → 金额（input/output 两桶）', async () => {
        // 1M 输入 × $0.1 + 1M 输出 × $0.4 = $0.5（acme 不是 DeepSeek，没有峰谷倍率）
        const cost = await runTurn(writeHome(), { inputTokens: 1_000_000, outputTokens: 1_000_000 });
        expect(cost).toBeCloseTo(0.5, 9);
    });

    it('缓存读写按各自价算，且不重复收普通输入的价', async () => {
        // 1M 输入里 400k 是缓存读、100k 是缓存写：
        //   500k×0.1 + 400k×0.02 + 100k×0.2 + 0 输出 = 0.05 + 0.008 + 0.02 = 0.078
        const cost = await runTurn(writeHome(), {
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 400_000,
            cacheWriteTokens: 100_000,
        });
        expect(cost).toBeCloseTo(0.078, 9);
    });

    it('模型在目录但没配价目 ⇒ 没有金额（不是 0）', async () => {
        const cost = await runTurn(writeHome({ priced: false }), { inputTokens: 100, outputTokens: 10 });
        expect(cost).toBeUndefined();
    });
});

describe('压缩对比预测（compactEstimate）', () => {
    /** 造一个有历史的会话：跑一轮拿到 transcript，然后直接问预估 */
    async function estimateFor(
        config: string,
        options: { keepTurns?: number; strategy?: 'recall' | 'summary' },
    ): Promise<{ estimate: ReturnType<TurnEngine['compactEstimate']> }> {
        const previous = process.env['DIY_MODEL_CONFIG'];
        process.env['DIY_MODEL_CONFIG'] = config;
        try {
            let turn = 0;
            const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
                const turnId = `turn-${turn + 1}`;
                yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${turnId}` };
                input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: '好'.repeat(4000) }] }]);
                input.onUsage?.({ inputTokens: 1000, outputTokens: 100 });
                input.onContextUsage?.({ inputTokens: 1000, outputTokens: 100 });
                yield { seq: 2, type: 'text.delta', messageId: `msg-${turnId}`, delta: '好' };
                yield { seq: 3, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
                yield { seq: 4, type: 'message.completed', messageId: `msg-${turnId}` };
                yield { seq: 5, type: 'run.completed', turnId };
            } as (input: RunOptions) => AsyncIterable<AgentEvent>;

            const session = new TurnEngine({
                pricing: testPricing,
                providerStrategies: testProviderStrategies,
                bot: { id: 'bot-1', name: 'bot', color: '#000', persona: '', homeChatId: 'chat-1' },
                modelKey: 'main@acme/small-1',
                allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
                maxSteps: DEFAULT_MAX_STEPS,
                maxRetries: MAX_RETRIES,
                stallRetryBackoffMs: BASE_BACKOFF_MS,
                run,
            });
            let done = false;
            session.subscribe((event) => {
                if (event.type === 'turn.end') done = true;
            });
            session.post({ messageId: 'm1', text: '你好'.repeat(2000) });
            for (let i = 0; i < 200 && !done; i += 1) await new Promise((r) => setTimeout(r, 10));
            return { estimate: session.compactEstimate(options) };
        } finally {
            if (previous === undefined) delete process.env['DIY_MODEL_CONFIG'];
            else process.env['DIY_MODEL_CONFIG'] = previous;
        }
    }

    it('不压缩 = 固定开销 + 全部上下文；找回记忆压缩成本 = 保留轮次 + 自查多步预估值；压缩后成本 = 下一请求两档', async () => {
        const { estimate } = await estimateFor(writeHome(), { keepTurns: 0 });

        expect(estimate.fixedTokens).toBeGreaterThan(0);
        // 不压缩：下一请求 = 固定开销 + 当前全部上下文
        expect(estimate.noCompress.tokens).toBe(estimate.fixedTokens + estimate.tokens);
        expect(estimate.noCompress.cached).toBeCloseTo((estimate.noCompress.tokens * 0.02) / 1_000_000, 12);
        expect(estimate.noCompress.uncached).toBeCloseTo((estimate.noCompress.tokens * 0.1) / 1_000_000, 12);
        // 找回记忆（不摘要）：压缩成本 = 保留轮次（0）+ 自查多步预估值（样例 6 步 ≈ 196,481 输入 tok）
        expect(estimate.retainedTokens).toBe(0);
        expect(estimate.compress.tokens).toBe(196_481);
        // 有缓存档按案例真实构成：cacheRead 168,704 + 非缓存 27,777 + 输出 1,963
        expect(estimate.compress.cached).toBeCloseTo(
            (168_704 * 0.02) / 1_000_000 + (27_777 * 0.1) / 1_000_000 + (1_963 * 0.4) / 1_000_000,
            12,
        );
        // 无缓存档：全部输入全价 + 输出
        expect(estimate.compress.uncached).toBeCloseTo(
            (estimate.compress.tokens * 0.1) / 1_000_000 + (1_963 * 0.4) / 1_000_000,
            12,
        );
        // 压缩后成本 = 压缩后下一请求（= nextTokens 的两档）
        expect(estimate.after.tokens).toBe(estimate.nextTokens);
        expect(estimate.after.cached).toBeCloseTo((estimate.nextTokens * 0.02) / 1_000_000, 12);
        expect(estimate.after.uncached).toBeCloseTo((estimate.nextTokens * 0.1) / 1_000_000, 12);
    });

    it('保留轮数影响 retained / fold；摘要 = 被折掉那段 + 提示词 900 + 摘要草稿 1500', async () => {
        const { estimate } = await estimateFor(writeHome(), { keepTurns: 2 });

        expect(estimate.retainedTokens).toBeGreaterThan(0);
        expect(estimate.retainedTokens).toBeLessThanOrEqual(estimate.tokens);
        expect(estimate.foldTokens).toBe(Math.max(0, estimate.tokens - estimate.retainedTokens));
        expect(estimate.nextTokens).toBeGreaterThan(estimate.fixedTokens + estimate.retainedTokens);
        // 找回记忆：压缩成本 = 保留轮次 + 样例自查多步查询
        expect(estimate.compress.tokens).toBe(estimate.retainedTokens + 196_481);
        expect(estimate.compress.uncached).toBeCloseTo(
            (estimate.compress.tokens * 0.1) / 1_000_000 + (1_963 * 0.4) / 1_000_000,
            12,
        );
        // 压缩后成本 = 压缩后下一请求（= nextTokens 两档）
        expect(estimate.after.tokens).toBe(estimate.nextTokens);

        const summary = (await estimateFor(writeHome(), { keepTurns: 2, strategy: 'summary' })).estimate;
        // 不压缩预测与选项无关
        expect(summary.noCompress.tokens).toBe(summary.fixedTokens + summary.tokens);
        // 摘要（strategy=summary，Work #350）：一次摘要调用 = 被折掉那段 + 摘要提示词 900 + 摘要草稿 1500
        expect(summary.compress.tokens).toBe(summary.foldTokens + 2400);
        expect(summary.compress.uncached).toBeCloseTo((summary.compress.tokens * 0.1) / 1_000_000, 12);
    });
});
