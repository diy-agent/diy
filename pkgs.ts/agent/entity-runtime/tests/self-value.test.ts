// self-value.test.ts —— 自量（`vars.self`）的取值口径。
//
// 这个单元的特点：**每步都变**，所以它的判据都不是「值对不对」，而是：
//   ① 只留能改变决定的数（窗口占比 / 命中率 / 本轮花费）—— Work #328 u1（2026-12-31）：
//      每步遥测（output / last.cost / turn.steps / window.used / limit）实测占每步增量
//      95%（7 字段 ≈455B/步），不改变任何决定 → 删掉；
//   ② 给不出的数**不许补 0**（量不到 ≠ 0，编一个会被当成事实）；
//   ③ 一条数都给不出时**整节缺席**（与未接入前逐字不变）。

import { describe, expect, it } from 'vitest';

import { buildSelfValue } from '@diy-agent/agent';

describe('buildSelfValue：只给能改变决定的数', () => {
    it('一条数都给不出（新进程首步）⇒ 整节缺席', async () => {
        expect(buildSelfValue({ turnSteps: 0 })).toBeUndefined();
    });

    it('窗口占用只给 ratio 百分数（used / limit 是从它派生的逐值重复，不进模型）', async () => {
        const v = buildSelfValue({
            last: { inputTokens: 52000, outputTokens: 3000, cacheReadTokens: 48000 },
            contextLimit: 200000,
            turnSteps: 0,
        });
        expect(v?.window).toEqual({ ratio: 27.5 });
        expect(v?.last).toEqual({ cacheHit: 92.3 });
        expect(JSON.stringify(v)).not.toContain('"used"');
        expect(JSON.stringify(v)).not.toContain('"limit"');
    });

    it('窗口上限未知 ⇒ window 缺席（不是 0）', async () => {
        const v = buildSelfValue({ last: { inputTokens: 1000, outputTokens: 20 }, turnSteps: 1 });
        expect(v?.window).toBeUndefined();
    });

    it('上游不报缓存桶 ⇒ cacheHit 缺席（不是 0）；last 没有可给的数时整项缺席', async () => {
        const v = buildSelfValue({ last: { inputTokens: 1000, outputTokens: 20 }, turnSteps: 1 });
        expect(v?.last).toBeUndefined();
    });

    it('缓存命中率 = cacheRead / 总输入（总输入为 0 时缺席）', async () => {
        const v = buildSelfValue({
            last: { inputTokens: 1000, outputTokens: 20, cacheReadTokens: 900 },
            turnSteps: 1,
        });
        expect(v?.last).toEqual({ cacheHit: 90 });
        // 纯输出请求（输入 0）：分母为 0，命中率没有意义
        const z = buildSelfValue({ last: { inputTokens: 0, outputTokens: 20, cacheReadTokens: 5 }, turnSteps: 1 });
        expect(z?.last).toBeUndefined();
    });

    it('上一步的 output 不进 self（遥测：每步都变，不改变决定）', async () => {
        const v = buildSelfValue({
            last: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 1 },
            turnSteps: 1,
        });
        expect(v?.last).toEqual({ cacheHit: 100 });
        expect(JSON.stringify(v)).not.toContain('output');
    });

    it('本轮：只给 cost（有价目时）与 unpriced（>0 说明 cost 是部分和）；不给 steps', async () => {
        const turnCost = buildSelfValue({ turnSteps: 2, turnCost: 0.03 });
        expect(turnCost?.turn).toEqual({ cost: 0.03 });
        expect(JSON.stringify(turnCost)).not.toContain('steps');

        const partial = buildSelfValue({ turnSteps: 3, turnCost: 0.03, turnUnpriced: 1 });
        expect(partial?.turn).toEqual({ cost: 0.03, unpriced: 1 });
    });

    it('一步都没价目 ⇒ turn 缺席（不是 0）；turn.steps = 0 ⇒ turn 缺席', async () => {
        const noPrice = buildSelfValue({ last: { inputTokens: 1, outputTokens: 1 }, turnSteps: 2 });
        expect(noPrice?.turn).toBeUndefined();
        const zeroSteps = buildSelfValue({ last: { inputTokens: 10, outputTokens: 1 }, turnSteps: 0 });
        expect(zeroSteps?.turn).toBeUndefined();
    });
});
