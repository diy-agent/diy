// turn-cost.test.ts —— 每轮花费的落账与读回（`turn_settlements.cost`）
//
// 锁两件事：
//   ① 金额**存下来**（不是每次渲染拿今天的价目重算 —— 改价会让历史账自己变）；
//   ② 没有金额的轮**存 NULL**（不是 0）—— 读回来是「缺席」，界面上是「—」而不是「免费」。

import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';

const ROOM = 'task-cost';

describe('turn_settlements.cost', () => {
    it('saveSettlement 落金额，turnSettlements 原样读回', () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(ROOM, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            startedAt: 1_700_000_000_000,
            endedAt: 1_700_000_003_000,
            usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 },
            cost: 0.0042,
        });
        const [fact] = store.turnSettlements(ROOM);
        expect(fact?.cost).toBeCloseTo(0.0042, 12);
        expect(fact?.usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 });
    });

    it('计价快照一起落：模型 / 价目 / 峰谷倍率都能读回来（解释旧账的依据）', () => {
        const store = openTestStore(':memory:');
        const pricing = {
            providerId: 'deepseek',
            modelId: 'deepseek-v4-flash',
            factor: 2,
            label: 'peak',
            rates: { input: 0.15, output: 0.6, cacheRead: 0.003 },
            cost: 0.0042,
        };
        store.saveSettlement(ROOM, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            endedAt: 1_700_000_003_000,
            cost: 0.0042,
            pricing,
        });
        expect(store.turnSettlements(ROOM)[0]?.pricing).toEqual(pricing);
    });

    it('没金额（模型无价目）⇒ 读回来是缺席，不是 0', () => {
        const store = openTestStore(':memory:');
        store.saveSettlement(ROOM, {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            endedAt: 1_700_000_003_000,
            usage: { inputTokens: 10, outputTokens: 1 },
        });
        const [fact] = store.turnSettlements(ROOM);
        expect(fact?.cost).toBeUndefined();
    });

    it('同一轮重收（续跑后再收一次）后写的金额覆盖前一次', () => {
        const store = openTestStore(':memory:');
        const base = { botId: 'bot-1', turnId: 'turn-1', turn: 1, endedAt: 1 };
        store.saveSettlement(ROOM, { ...base, cost: 0.1 });
        store.saveSettlement(ROOM, { ...base, cost: 0.2 });
        expect(store.turnSettlements(ROOM)[0]?.cost).toBeCloseTo(0.2, 12);
    });
});
