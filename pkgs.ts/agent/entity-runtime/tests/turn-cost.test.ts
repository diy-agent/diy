// turn-cost.test.ts —— 每轮花费的落账与读回（`turn_settlements.cost`）
//
// 锁两件事：
//   ① 金额**存下来**（不是每次渲染拿今天的价目重算 —— 改价会让历史账自己变）；
//   ② 没有金额的轮**存 NULL**（不是 0）—— 读回来是「缺席」，界面上是「—」而不是「免费」。

import { describe, expect, it } from 'vitest';

import { openTestStore } from './test-store';

const CHAT = 'task-cost';

describe('turn_settlements.cost', () => {
    it('saveSettlement 落金额，turnSettlements 原样读回', async () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(CHAT, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            startedAt: 1_700_000_000_000,
            endedAt: 1_700_000_003_000,
            usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 },
            cost: 0.0042,
        });
        const [fact] = store.turnSettlements(CHAT);
        expect(fact?.cost).toBeCloseTo(0.0042, 12);
        expect(fact?.usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 });
    });

    it('计价快照一起落：模型 / 价目 / 峰谷倍率都能读回来（解释旧账的依据）', async () => {
        const store = openTestStore(':memory:');
        const pricing = {
            providerId: 'deepseek',
            modelId: 'deepseek-v4-flash',
            factor: 2,
            label: 'peak',
            rates: { input: 0.15, output: 0.6, cacheRead: 0.003 },
            cost: 0.0042,
        };
        store.saveSettlement(CHAT, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            endedAt: 1_700_000_003_000,
            cost: 0.0042,
            pricing,
        });
        expect(store.turnSettlements(CHAT)[0]?.pricing).toEqual(pricing);
    });

    it('没金额（模型无价目）⇒ 读回来是缺席，不是 0', async () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(CHAT, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            endedAt: 1_700_000_003_000,
            usage: { inputTokens: 10, outputTokens: 1 },
        });
        const [fact] = store.turnSettlements(CHAT);
        expect(fact?.cost).toBeUndefined();
    });

    it('同一轮重收（续跑后再收一次）后写的金额覆盖前一次', async () => {
        const store = openTestStore(':memory:');
        const base = { botId: 'bot-1', turnId: 'turn-1', turn: 1, endedAt: 1 };
        store.saveSettlement(CHAT, { ...base, cost: 0.1 });
        store.saveSettlement(CHAT, { ...base, cost: 0.2 });
        expect(store.turnSettlements(CHAT)[0]?.cost).toBeCloseTo(0.2, 12);
    });
});

describe('turn_settlements.model_key —— 每轮实际用的模型（2026-12-05 用户要求）', () => {
    // 病根：模型名以前只跟在 `pricing` 里，而 `pricing` 要求「拿到 usage + 模型有价目」。
    // 报错 / 被中断的轮次两样都没有 → 模型名跟着丢。实测一次工作流 98 个请求，
    // `usage/cost/pricing` 全 NULL，一个模型名都查不到，只能去 grep 进程日志 ——
    // 而用户刚踩过「换模型没生效」，正是最需要对账的时候。
    it('没有 usage（报错轮）也照样记下模型名', async () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(CHAT, {
            botId: 'bot-1',
            turnId: 'turn-err',
            turn: 2,
            endedAt: 1_700_000_003_000,
            modelKey: 'gh@commandcode/meta/muse-spark-1.3-contributor',
            // 故意不给 usage / cost / pricing —— 就是报错轮的样子
            reason: { type: 'error' },
        });
        const [fact] = store.turnSettlements(CHAT);
        expect(fact?.modelKey).toBe('gh@commandcode/meta/muse-spark-1.3-contributor');
        expect(fact?.usage).toBeUndefined();
        expect(fact?.pricing).toBeUndefined();
    });

    it('老数据没有模型名 → 读回来是 undefined（不是空串，也不拿默认模型顶替）', async () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(CHAT, {
            botId: 'bot-1',
            turnId: 'turn-old',
            turn: 1,
            endedAt: 1_700_000_003_000,
        });
        const [fact] = store.turnSettlements(CHAT);
        // 空串会被界面上当成「有个名字但显示不出来」；undefined 才是「那时候没记」
        expect(fact?.modelKey).toBeUndefined();
    });

    it('同一轮被收尾两次：后一次没带模型名，不能把已知值抹掉', async () => {
        const store = openTestStore(':memory:');
        const base = { botId: 'bot-1', turnId: 'turn-x', turn: 3, endedAt: 1_700_000_003_000 };
        store.saveSettlement(CHAT, { ...base, modelKey: 'gh@commandcode/deepseek/deepseek-v4.1-flash' });
        // 续跑后的第二次收尾：老调用方不带 modelKey
        store.saveSettlement(CHAT, { ...base, endedAt: 1_700_000_009_000 });
        const [fact] = store.turnSettlements(CHAT);
        expect(fact?.modelKey).toBe('gh@commandcode/deepseek/deepseek-v4.1-flash');
        expect(fact?.endedAt).toBe(1_700_000_009_000);
    });
});
