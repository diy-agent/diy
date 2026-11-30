// tests/cost.test.ts —— 会话累计花费（底栏 chip 与上下文面板共用这一份）
//
// 三件事必须钉住：
//   ① 只累加有金额的轮（模型没价目 / 老数据不计入，也不当 0）；
//   ② 有轮次但一个价目都没有 ⇒ `unknown`（界面说「未定价」，不是 `$0`）；
//   ③ 没跑完的轮（没有 endedAt）不算。

import { describe, expect, it } from 'vitest';

import { sessionCostOf } from '../src/cost';
import type { TurnSettlement } from '../src/timeline';

const turn = (fields: Partial<TurnSettlement>): TurnSettlement => ({ endedAt: 1_700_000_000_000, ...fields });

describe('sessionCostOf', () => {
    it('累加有金额的轮；无价目的轮不计入也不当 0', () => {
        const turns: Record<string, TurnSettlement> = {
            a: turn({ cost: 0.0053 }),
            b: turn({ cost: undefined }), // 模型没价目
            c: turn({ cost: 0.0046 }),
        };
        const cost = sessionCostOf(turns);
        // 浮点相加别用严格等（0.0053 + 0.0046 = 0.009899999…）；界面展示走 moneyText 的四舍五入
        expect(cost.total).toBeCloseTo(0.0099, 10);
        expect(cost.pricedTurns).toBe(2);
        expect(cost.unknown).toBe(false);
    });

    it('有轮次但一条价目都没有 ⇒ unknown（界面写「未定价」而不是 $0）', () => {
        const turns: Record<string, TurnSettlement> = { a: turn({}), b: turn({}) };
        expect(sessionCostOf(turns)).toEqual({ total: 0, pricedTurns: 0, unknown: true });
    });

    it('一轮都没跑完 ⇒ 0 且不是 unknown（还没花钱，不是算不出来）', () => {
        const turns: Record<string, TurnSettlement> = { a: { startedAt: 1 } };
        expect(sessionCostOf(turns)).toEqual({ total: 0, pricedTurns: 0, unknown: false });
    });
});
