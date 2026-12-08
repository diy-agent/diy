// cost.ts —— 本会话的累计花费（纯函数，无 IO）
//
// 为什么放在 chat-core：输入框底栏的 chip 与上下文面板的「累计花费」必须**同一份数**。
// 各算各的就会出现「底栏写 $0.01、面板写 $0.0099」这种看着像 bug 的差 —— 差的是四舍五入，
// 坏的是信任。
//
// 口径：只累加**有金额**的轮。模型没价目 / 老数据（cost 列上线前）的轮不计入，也不当 0 ——
// 把不知道的当 0 会让总额静默少算，而少算的钱没人会来纠正。
//
// 进行中的轮也计入（2026-12-08）：它已经花掉的钱是真花了 —— 服务端每步推 `turn.usage`，
// 这一轮的 `cost` 是到目前为止的**实际值**。只算已收尾的轮会让底栏「花了多少」在长轮次里落后几十分钟。

import type { TurnSettlement } from './timeline';

export interface SessionCost {
    /** 累计金额（USD）；一轮有价的都没有 = 0 */
    readonly total: number;
    /** 计入的轮数（**有价目**的那些轮） */
    readonly pricedTurns: number;
    /** 有轮次但一个都没价目 = 确定「算不出来」；连轮次都没有 = 还没花过钱 */
    readonly unknown: boolean;
}

/**
 * 从会话的轮次事实里汇总花费。
 *
 * `unknown` 是为界面准备的：`pricedTurns === 0` 且确实跑过轮次时，底栏该说「未定价」而不是 `$0`
 * —— 后者会被读成「这些对话不要钱」。
 */
export function sessionCostOf(turns: Record<string, TurnSettlement>): SessionCost {
    let total = 0;
    let pricedTurns = 0;
    let allTurns = 0;
    for (const turn of Object.values(turns)) {
        // 进行中的轮：有实时金额就算（没金额 = 还没拿到价目 / 还没跑完一步，当它不存在）
        if (turn.endedAt === undefined && turn.cost === undefined) continue;
        allTurns += 1;
        if (turn.cost === undefined) continue;
        total += turn.cost;
        pricedTurns += 1;
    }
    return { total, pricedTurns, unknown: allTurns > 0 && pricedTurns === 0 };
}
