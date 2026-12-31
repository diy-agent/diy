// self-value.ts —— 上下文变量 `self`（**自量**）的值：窗口占比 / 缓存命中率 / 本轮花费。
//
// ── 为什么要它（用户 2026-12-09：「self、chain/skills 应该进 vars，符合一般性 agent 形态」）──
//   模型在被告诉「上下文快满了」「缓存掉了」之前只能靠猜 —— 于是「该收尾了」永远靠人喊。
//   这里只放**能改变决定**的数（2026-12-31 Work #328 u1 复核后保留三个）：
//
//     ⓐ `window.ratio`  —— 本步请求的 token 占窗口的百分比。>60% 就该收尾 / 少堆长输出。
//     ⓑ `last.cacheHit` —— 上一步的缓存命中率。从 90%+ 掉到 <50% ⇒ **前缀缓存被打断**，
//        最直接的自证就是「刚才不该动 system 段」。
//     ⓒ `turn.cost`     —— 本轮的累计花费（汇报时给数，替代「感觉不便宜」）。
//
// ── Work #328 u1（2026-12-31）删掉的「每步遥测」──
//   实测（25 个活跃会话 234 条 user 增量）：95% 的增量只有 self，平均 446B/条 ——
//   其中大部分是每步必变的遥测同伴，看到却无法据此改变任何决定，只是占字节 + 稀释注意力：
//     · `window.used` / `window.limit` —— used 由 ratio 派生（同一事实说两遍），limit 是常量；
//     · `last.output` —— 上一步输出 token 数（遥测）；
//     · `last.cost`   —— 上一步金额，与 `turn.cost` 重复（汇报只看累计）；
//     · `turn.steps`  —— 每步 +1 的计数器（不改变决定；步数自己看历史就知道）。
//   删后每步增量从 7 字段 ≈455B 降到 ≤3 字段 ≈190B（-58%）。
//
// ── 两条硬约束（都是踩过的坑）──
//   · **每步都会变** ⇒ 它不许进变更历史（`PLACE_CANDIDATES` 里 `changelog: false`），
//     但**必须进投递**（增量）。把它当噪声一起过滤掉，模型就永远看不到窗口占用。
//   · **给不出的数就不给**（缺席而不是 0 / "—"）：`0%` 与「没量到」是两件事，
//     编一个数会被当成事实（这正是 facts `/ 预算` 那一族的老病）。
//
// 约定：本文件只放纯函数 —— 取数（session 里的 `stepUsages` / `windowTokens`）归 `session.ts`。

/** 窗口占用：`ratio` 取**上一步请求**的总 token 占窗口上限的百分数 */
export interface SelfWindow {
    /** `used / limit` 的百分数（0~100，保留 1 位）—— 便于直接比大小 */
    ratio: number;
}

/** 上一步的实际消耗（只留命中率：骤然下跌 = 前缀缓存被打断） */
export interface SelfLast {
    /** 缓存命中率（%）；上游不报缓存桶则缺席（不是 0） */
    cacheHit?: number;
}

/** 本轮累计（进程重启不影响：来自本轮现场） */
export interface SelfTurn {
    /** 本轮累计金额（USD）；一步都没价目则缺席 */
    cost?: number;
    /** 无价目的步数（>0 ⇒ `cost` 只是部分和） */
    unpriced?: number;
}

export interface SelfValue {
    window?: SelfWindow;
    last?: SelfLast;
    turn?: SelfTurn;
}

/** 一步的用量（与 `compaction.ts::TokenUsage` 同形；`inputTokens` **已含** cacheRead） */
export interface SelfUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
}

export interface SelfInput {
    /** 上一步的用量；没有（新进程第一步）则 null */
    last?: SelfUsage | null;
    /** 模型窗口上限；未知则 undefined / null */
    contextLimit?: number | null;
    /** 本轮已走步数 */
    turnSteps: number;
    /** 本轮累计金额；一步都没价目则 null */
    turnCost?: number | null;
    /** 本轮无价目的步数 */
    turnUnpriced?: number;
}

const pct = (r: number): number => Math.round(r * 1000) / 10;
/** 金额保留到 6 位小数：小额四舍五入成 0 就白给了（与结算行同口径） */
const money = (n: number): number => Math.round(n * 1e6) / 1e6;

/**
 * 组装 `self` 的值。
 *
 * 返回 `undefined` = **一条数都给不出** ⇒ 整节缺席（与未接入前逐字不变）。
 * 只要有一项可算就返回对象（缺的子项缺席，**绝不补 0**）。
 */
export function buildSelfValue(input: SelfInput): SelfValue | undefined {
    const out: SelfValue = {};
    const last = input.last ?? null;
    if (last !== null) {
        const used = last.inputTokens + last.outputTokens;
        const limit = input.contextLimit ?? 0;
        if (limit > 0) out.window = { ratio: pct(used / limit) };
        // 命中率的分母是**总输入**（含命中与写入）；输入为 0（纯输出请求）时没意义 ⇒ 缺席
        if (last.cacheReadTokens !== undefined && last.inputTokens > 0) {
            out.last = { cacheHit: pct(last.cacheReadTokens / last.inputTokens) };
        }
    }
    if (input.turnSteps > 0) {
        const turn: SelfTurn = {};
        if (input.turnCost != null) turn.cost = money(input.turnCost);
        if (input.turnUnpriced !== undefined && input.turnUnpriced > 0) turn.unpriced = input.turnUnpriced;
        // 没有 cost 也没有 unpriced（一步都没价目）⇒ turn 缺席（不编 0）
        if (Object.keys(turn).length > 0) out.turn = turn;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
