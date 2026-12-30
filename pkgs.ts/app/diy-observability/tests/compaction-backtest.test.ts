// compaction-backtest.test.ts —— 历史花费回测的「找回代价」口径（整轮，不是首请求单条）。
import { describe, expect, it } from 'vitest';

import { simulateCompactionBacktest, type CostRequest } from '../src/cost-analysis';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';

const pricing = builtinModelPricing();

function req(partial: Partial<CostRequest> & Pick<CostRequest, 'id' | 'turnId' | 'step' | 'at' | 'cost'>): CostRequest {
    const startedAt = partial.startedAt ?? partial.at - 1000;
    return {
        chatId: 'chat-1',
        botId: 'bot-1',
        turn: 0,
        kind: 'main',
        modelKey: 'acct@prov/m',
        account: 'acct',
        provider: 'prov',
        model: 'm',
        inputTokens: 1000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        durationMs: 1000,
        status: 'ok',
        finishReason: '',
        startedAt,
        hitRatio: 0,
        attr: 'hit',
        cmpState: 'append',
        diffText: '',
        gapMin: null,
        sameTurn: false,
        appended: null,
        prevLen: null,
        hitCost: null,
        wasted: null,
        ...partial,
    };
}

describe('simulateCompactionBacktest —— 找回代价按整轮计', () => {
    it('compactionAvgCost = 压缩锚点所在 turn 的全部请求求和（不是首请求单条）', () => {
        const requests: CostRequest[] = [
            // 第 1 次压缩的找回轮：3 步，$0.5 + 0.25 + 0.25 = $1.0，3000 tok，4s
            req({ id: 1, turnId: 't-1', step: 0, at: 10_000, startedAt: 9_000, cost: 0.5, durationMs: 1000, inputTokens: 1000, attr: 'known-reset', knownResetKind: 'compact', knownReset: 'compact · manual dropped=10' }),
            req({ id: 2, turnId: 't-1', step: 1, at: 11_000, startedAt: 10_000, cost: 0.25, durationMs: 1000, inputTokens: 1000 }),
            req({ id: 3, turnId: 't-1', step: 2, at: 12_000, startedAt: 11_000, cost: 0.25, durationMs: 1000, inputTokens: 1000 }),
            // 第 2 次压缩的找回轮：2 步，$1.0 + 1.0 = $2.0，2000 tok，3s
            req({ id: 4, turnId: 't-2', step: 0, at: 21_000, startedAt: 20_000, cost: 1.0, durationMs: 1000, inputTokens: 1000, attr: 'known-reset', knownResetKind: 'compact', knownReset: 'compact · auto dropped=5' }),
            req({ id: 5, turnId: 't-2', step: 1, at: 22_000, startedAt: 21_000, cost: 1.0, durationMs: 1000, inputTokens: 1000 }),
        ];
        const bt = simulateCompactionBacktest(requests, { pricing, ratesOf: () => undefined });
        expect(bt.actualCompactions).toBe(2);
        expect(bt.compactionAvgCost).toBeCloseTo(1.5, 10); // (1.0 + 2.0) / 2，而不是 (0.5 + 1.0) / 2
        expect(bt.recallAvgSteps).toBe(2.5);
        expect(bt.recallAvgTokens).toBe(2500);
        expect(bt.recallAvgDurationMs).toBe(3500); // 4s 与 3s 的均值
        expect(bt.postCompactTokens).toBe(1000); // 基线仍取首请求 input
    });

    it('虚拟压缩触发的代价按整轮均值，不是首请求均值', () => {
        // 单次压缩找回轮两步：$0.6 + $0.4 = $1.0；前两步虚拟 token 均 100k（未到 300k 线）
        const requests: CostRequest[] = [
            req({ id: 1, turnId: 't-1', step: 0, at: 10_000, startedAt: 9_000, cost: 0.6, durationMs: 1000, inputTokens: 100_000, attr: 'known-reset', knownResetKind: 'compact', knownReset: 'compact · manual dropped=10' }),
            req({ id: 2, turnId: 't-1', step: 1, at: 11_000, startedAt: 10_000, cost: 0.4, durationMs: 1000, inputTokens: 100_000 }),
            // 再来一个很大的未压缩请求：token-300k 策略在此触发唯一一次虚拟压缩
            req({ id: 3, turnId: 't-2', step: 0, at: 50_000, startedAt: 49_000, cost: 3.0, durationMs: 1000, inputTokens: 400_000 }),
        ];
        const bt = simulateCompactionBacktest(requests, { pricing, ratesOf: () => undefined });
        const p = bt.policies.find((x) => x.id === 'token-300k');
        expect(p).toBeDefined();
        expect(p!.compactions).toBe(1);
        expect(p!.compactionCost).toBeCloseTo(1.0, 10); // = 1 次 × 整轮均值 $1.0（不是首请求 $0.6）
        // 虚拟总花费 = 前两步原价（$0.6 + $0.4）+ 触发那次记整轮找回代价 $1.0
        expect(p!.virtualCost).toBeCloseTo(0.6 + 0.4 + 1.0, 10);
    });
});

describe('filterBacktestRequests —— 回测也按筛选条件过滤（时段/供应商/模型/版本）', () => {
    it('按 from/to/provider/model/version 过滤', async () => {
        const { filterBacktestRequests } = await import('../src/cost-analysis');
        const list: CostRequest[] = [
            req({ id: 1, turnId: 't1', step: 0, at: 10_000, cost: 1, provider: 'p1', modelKey: 'a@p1/m1', appVersion: 'v1' }),
            req({ id: 2, turnId: 't2', step: 0, at: 20_000, cost: 1, provider: 'p2', modelKey: 'a@p2/m2', appVersion: 'v2' }),
            req({ id: 3, turnId: 't3', step: 0, at: 30_000, cost: 1, provider: 'p1', modelKey: 'a@p1/m1', appVersion: 'v2' }),
            req({ id: 4, turnId: 't4', step: 0, at: 40_000, cost: 1, provider: 'p1', modelKey: 'a@p1/m1' }),
        ];
        expect(filterBacktestRequests(list, { from: 15_000, to: 35_000 }).map((r) => r.id)).toEqual([2, 3]);
        expect(filterBacktestRequests(list, { provider: 'p1' }).map((r) => r.id)).toEqual([1, 3, 4]);
        expect(filterBacktestRequests(list, { model: 'a@p2/m2' }).map((r) => r.id)).toEqual([2]);
        expect(filterBacktestRequests(list, { version: 'v2' }).map((r) => r.id)).toEqual([2, 3]);
        expect(filterBacktestRequests(list, { version: '__none' }).map((r) => r.id)).toEqual([4]);
        expect(filterBacktestRequests(list, {}).map((r) => r.id)).toEqual([1, 2, 3, 4]);
    });
});
