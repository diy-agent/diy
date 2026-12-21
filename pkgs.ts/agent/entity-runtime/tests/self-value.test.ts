// self-value.test.ts —— 自量（`vars.self`）的取值口径。
//
// 这个单元的特点：**每步都变**，所以它的两条判据都不是「值对不对」，而是：
//   ① 给不出的数**不许补 0**（量不到 ≠ 0，编一个会被当成事实）；
//   ② 一条数都给不出时**整节缺席**（与未接入前逐字不变）。

import { describe, expect, it } from 'vitest';

import { buildSelfValue } from '@diy-agent/agent';

describe('buildSelfValue：只给能改变决定的三个数', () => {
    it('一条数都给不出（新进程首步）⇒ 整节缺席', async () => {
        expect(buildSelfValue({ turnSteps: 0 })).toBeUndefined();
    });

    it('窗口占用：used = 输入 + 输出，ratio 是百分数（1 位小数）', async () => {
        const v = buildSelfValue({
            last: { inputTokens: 52000, outputTokens: 3000, cacheReadTokens: 48000 },
            contextLimit: 200000,
            turnSteps: 0,
        });
        expect(v?.window).toEqual({ used: 55000, limit: 200000, ratio: 27.5 });
    });

    it('窗口上限未知 ⇒ window 缺席（不是 0），但 last 照给', async () => {
        const v = buildSelfValue({ last: { inputTokens: 1000, outputTokens: 20 }, turnSteps: 1 });
        expect(v?.window).toBeUndefined();
        expect(v?.last).toEqual({ output: 20 });
    });

    it('上游不报缓存桶 ⇒ cacheHit 缺席（不是 0）', async () => {
        const v = buildSelfValue({ last: { inputTokens: 1000, outputTokens: 20 }, turnSteps: 1 });
        expect(v?.last?.cacheHit).toBeUndefined();
    });

    it('缓存命中率 = cacheRead / 总输入（总输入为 0 时缺席）', async () => {
        const v = buildSelfValue({
            last: { inputTokens: 1000, outputTokens: 20, cacheReadTokens: 900 },
            turnSteps: 1,
        });
        expect(v?.last?.cacheHit).toBe(90);
        // 纯输出请求（输入 0）：分母为 0，命中率没有意义
        const z = buildSelfValue({ last: { inputTokens: 0, outputTokens: 20, cacheReadTokens: 5 }, turnSteps: 1 });
        expect(z?.last?.cacheHit).toBeUndefined();
    });

    it('无价目 ⇒ last.cost 缺席（不是 0）；金额保留 6 位小数', async () => {
        const none = buildSelfValue({ last: { inputTokens: 1, outputTokens: 2 }, turnSteps: 1 });
        expect(none?.last?.cost).toBeUndefined();

        const money = buildSelfValue({ last: { inputTokens: 1, outputTokens: 2 }, lastCost: 0.0123456, turnSteps: 1 });
        expect(money?.last?.cost).toBe(0.012346);
    });

    it('本轮：steps 一定给；cost 要有价目；unpriced > 0 才出现（说明 cost 只是部分和）', async () => {
        const bare = buildSelfValue({ turnSteps: 2 });
        expect(bare?.turn).toEqual({ steps: 2 });

        const partial = buildSelfValue({ turnSteps: 3, turnCost: 0.03, turnUnpriced: 1 });
        expect(partial?.turn).toEqual({ steps: 3, cost: 0.03, unpriced: 1 });
    });

    it('turn.steps = 0 ⇒ turn 缺席（一步都没走，报 0 步没有意义）', async () => {
        const v = buildSelfValue({ last: { inputTokens: 10, outputTokens: 1 }, turnSteps: 0 });
        expect(v?.turn).toBeUndefined();
        expect(v?.last).toBeDefined();
    });
});
